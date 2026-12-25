/**
 * An exclusive lockfile, product-neutral (Node.js built-ins only). Waiting and the rules for a stale holder stay
 * with the caller. Local filesystems only.
 *
 * A path cannot be removed on the condition that it still is the file one has read: a breaker, or a holder that
 * releases, can move a lock that another process took in between. So nobody removes the lock itself:
 * - It is renamed aside first and judged there. A live one stays aside and is as valid as in its place: it never
 *   goes back, so it cannot appear behind the back of its holder.
 * - Whoever created the lock looks for live ones aside before it counts as the holder. A lock can only be created
 *   after the earlier one left its place, so the later of two processes always finds the earlier one.
 * - A holder releases by moving its lock aside and deleting it there, or where a breaker has put it. When that
 *   fails, it voids the content through its open file, which works wherever the file is.
 * A lock without a token was taken by an earlier version, which releases by path only: it is not kept aside.
 *
 * @module agent-pool/isolation/lock-file
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { isDefunct } from '../operations/process-identity.js';

const LINK_REFUSED = new Set([
  'ENOTSUP',
  'EOPNOTSUPP',
  'EPERM',
]);
// A holder that blocks this long is looked up in the process table, then after twice the time, at most every 0.5 s:
// a waiter that gives up after 5 s still notices a holder that was killed late in its wait.
const LOOKUP_AFTER_MS = 200;
const LOOKUP_MAX_MS = 500;

/**
 * The live-looking holders found by earlier attempts, by lock path and holder.
 * @type {Map<string, Map<string, {since: number, lookupAt: number, ended: boolean}>>}
 */
let blockers = new Map();

// Names no holder, which makes the lock stale at once for every version. Only for a file that cannot be deleted:
// earlier versions remove a stale lock by its path, and with it the one that has just taken its place.
const RELEASED = '{}';

/**
 * @callback IsStaleLock
 * @param {any} holder undefined when the content is unreadable
 * @param {number} ageMs age of the file
 * @returns {boolean}
 */

function privatePath(lockPath, purpose) {
  return `${lockPath}.${purpose}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
}

/** The files `privatePath` named for this lock, by any process. */
function privateFiles(lockPath) {
  let dir = path.dirname(lockPath);
  let prefixes = ['new', 'broken'].map(purpose => `${path.basename(lockPath)}.${purpose}.`);
  return fs.readdirSync(dir).filter(name => prefixes.some(prefix => name.startsWith(prefix))).map(name => ({
    file: path.join(dir, name),
    aside: name.startsWith(prefixes[1]),
  }));
}

function removeFile(file) {
  try {
    fs.rmSync(file, {
      force: true,
    });
  } catch {
    // It names no live holder, so it is only a left-over file.
  }
}

/** Holder and age come from one open file, so they never mix two locks. */
function readLock(file) {
  let fd;
  try {
    fd = fs.openSync(file, 'r');
  } catch (error) {
    if (error.code === 'ENOENT') return null;
    throw error;
  }
  try {
    let ageMs = Date.now() - fs.fstatSync(fd).mtimeMs;
    let content = fs.readFileSync(fd, 'utf8');
    let holder;
    try {
      holder = JSON.parse(content);
    } catch {
      // Left empty or cut off by a writer that did not finish.
    }
    return {
      holder,
      ageMs,
    };
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Judge a lock that is aside and remove it unless its holder is live.
 * @returns {Record<string, any> | null} the live holder
 */
function settleAside(file, isStale) {
  let found;
  try {
    found = readLock(file);
  } catch {
    return {}; // Cannot be judged now: somebody unknown may hold it.
  }
  if (!found) return null;
  if (found.holder?.token && !isStale(found.holder, found.ageMs)) return found.holder;
  removeFile(file);
  return null;
}

/** Remove what ended processes left of this lock. @returns {Record<string, any>[]} the live holders aside */
function settleAll(lockPath, isStale) {
  let holders = [];
  for (let { file, aside } of privateFiles(lockPath)) {
    if (aside) {
      let holder = settleAside(file, isStale);
      if (holder) holders.push(holder);
    } else {
      removeUnfinished(file, isStale);
    }
  }
  return holders;
}

function removeUnfinished(file, isStale) {
  try {
    let found = readLock(file);
    if (found && isStale(found.holder, found.ageMs)) removeFile(file);
  } catch {
    // Not a lock yet, so it keeps nobody out.
  }
}

/** @returns {boolean} whether the place of the lock was cleared */
function removeStaleLock(lockPath, isStale) {
  let aside = privatePath(lockPath, 'broken');
  try {
    let found = readLock(lockPath);
    if (!found || !isStale(found.holder, found.ageMs)) return false;
    fs.renameSync(lockPath, aside);
  } catch {
    return false; // Another process was first, or the file is not accessible now.
  }
  settleAside(aside, isStale);
  return true;
}

function writeNewFile(file, content) {
  let fd = fs.openSync(file, 'wx', 0o600);
  try {
    fs.writeFileSync(fd, content);
    return fd;
  } catch (error) {
    fs.closeSync(fd);
    throw error;
  }
}

/** @returns {number | null} the open lock, or null when the path is taken */
function placeLock(lockPath, content) {
  if (fs.existsSync(lockPath)) return null;
  let own = privatePath(lockPath, 'new');
  let fd;
  try {
    fd = writeNewFile(own, content);
    // A link shows the lock only with its content.
    fs.linkSync(own, lockPath);
    return fd;
  } catch (error) {
    if (fd === undefined) throw error;
    fs.closeSync(fd);
    // ENOENT: the own file was taken for a left-over one.
    if (error.code === 'EEXIST' || error.code === 'ENOENT') return null;
    if (!LINK_REFUSED.has(error.code)) throw error;
  } finally {
    removeFile(own);
  }
  // Without links the lock is visible before its content: a late breaker can remove it in that moment.
  try {
    return writeNewFile(lockPath, content);
  } catch (error) {
    if (error.code === 'EEXIST') return null;
    throw error;
  }
}

/** @returns {boolean} whether the lock with this token was found and deleted */
function deleteOwnLock(lockPath, token) {
  let deleteOwn = (file) => {
    if (readLock(file)?.holder?.token !== token) return false;
    fs.rmSync(file);
    return true;
  };
  if (readLock(lockPath)?.holder?.token === token) {
    let moved = privatePath(lockPath, 'broken');
    try {
      fs.renameSync(lockPath, moved);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
    if (deleteOwn(moved)) return true;
    // A breaker moved it first. What was moved here instead is the lock of a successor, valid where it is now.
  }
  return privateFiles(lockPath).some(({ file, aside }) => aside && deleteOwn(file));
}

function releaseLock(lockPath, fd, token, size) {
  let deleted = false;
  try {
    deleted = deleteOwnLock(lockPath, token);
  } catch {
    // Released by its content below.
  }
  try {
    // One write of the same length: a reader sees the holder or none, never a part.
    if (!deleted) fs.writeSync(fd, RELEASED.padEnd(size), 0);
  } catch {
    // Nothing is left to try: the lock ends with this process or its age.
  }
  try {
    fs.closeSync(fd);
  } catch {
    // The descriptor is gone either way.
  }
}

/**
 * `isStale`, and also true for a holder that was killed but not collected by its parent: its PID still exists, and
 * the parent may itself be waiting for this lock.
 * @param {string} lockPath
 * @param {IsStaleLock} isStale
 * @returns {{isStale: IsStaleLock, finish: () => void}} `finish` keeps the holders found by this attempt for the next one
 */
function withEndedHolders(lockPath, isStale) {
  let earlier = blockers.get(lockPath);
  let found = new Map();

  function hasEnded(holder) {
    if (!holder?.pid || holder.pid === process.pid || (holder.host && holder.host !== os.hostname())) return false;
    let id = `${holder.pid} ${holder.token ?? holder.acquiredAt ?? holder.at}`;
    let now = performance.now();
    let blocker = found.get(id) ?? earlier?.get(id) ?? {
      since: now,
      lookupAt: now + LOOKUP_AFTER_MS,
      ended: false,
    };
    found.set(id, blocker);
    if (now >= blocker.lookupAt) {
      blocker.ended = isDefunct(holder.pid);
      let done = performance.now();
      blocker.lookupAt = done + Math.min(done - blocker.since, LOOKUP_MAX_MS);
    }
    return blocker.ended;
  }

  return {
    isStale: (holder, ageMs) => isStale(holder, ageMs) || hasEnded(holder),
    finish: () => {
      if (found.size) blockers.set(lockPath, found);
      else blockers.delete(lockPath);
    },
  };
}

/**
 * Take the lock without waiting; a stale one is broken first. An exception never leaves the lock taken.
 * @param {string} lockPath
 * @param {{pid: number} & Record<string, any>} holder recorded in the lock, with a `token` of its own
 * @param {IsStaleLock} isStale must hold for a holder without `pid`; a holder killed but not yet collected by its
 *   parent is found here
 * @returns {(() => void) | null} release function, or null when another holder has the lock
 */
export function takeLockFile(lockPath, holder, isStale) {
  let judge = withEndedHolders(lockPath, isStale);
  try {
    return tryLock(lockPath, holder, judge.isStale);
  } finally {
    judge.finish();
  }
}

function tryLock(lockPath, holder, isStale) {
  let token = crypto.randomBytes(8).toString('hex');
  let content = JSON.stringify({
    ...holder,
    token,
  });
  let fd = placeLock(lockPath, content);
  if (fd === null) {
    if (removeStaleLock(lockPath, isStale)) fd = placeLock(lockPath, content);
    if (fd === null) return null;
  }
  let held = true;
  function release() {
    if (!held) return;
    held = false;
    releaseLock(lockPath, fd, token, Buffer.byteLength(content));
  }
  try {
    if (settleAll(lockPath, isStale).every(other => other.token === token)) return release;
  } catch (error) {
    release();
    throw error;
  }
  release();
  return null;
}

/**
 * The holder records of a lock: the one in its place, then those moved aside while they were held.
 * @param {string} lockPath
 * @returns {Record<string, any>[]}
 */
export function readLockHolders(lockPath) {
  try {
    return [
      lockPath,
      ...privateFiles(lockPath).filter(({ aside }) => aside).map(({ file }) => file),
    ].map(file => readLock(file)?.holder).filter(holder => holder?.pid);
  } catch {
    return [];
  }
}

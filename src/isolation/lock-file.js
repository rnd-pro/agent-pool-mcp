/**
 * The two steps of an exclusive lockfile, product-neutral (Node.js built-ins only): create it, and break one
 * its holder left behind. Waiting and the rules for a stale holder stay with the caller. Local filesystems only.
 *
 * @module agent-pool/isolation/lock-file
 */
import crypto from 'node:crypto';
import fs from 'node:fs';

function privatePath(lockPath, purpose) {
  return `${lockPath}.${purpose}.${process.pid}.${crypto.randomBytes(4).toString('hex')}`;
}

/** Holder and age come from one open file, so they never mix two locks. */
function readLock(lockPath) {
  let fd;
  try {
    fd = fs.openSync(lockPath, 'r');
  } catch {
    return null;
  }
  try {
    let ageMs = Date.now() - fs.fstatSync(fd).mtimeMs;
    let holder;
    try {
      holder = JSON.parse(fs.readFileSync(fd, 'utf8'));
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
 * Create the lock without waiting. It is linked into place with its content, so a process killed at any point
 * never leaves a lock that names no holder.
 * @param {string} lockPath
 * @param {object} holder
 * @returns {boolean} false when the lock exists
 */
export function createLockFile(lockPath, holder) {
  if (fs.existsSync(lockPath)) return false;
  let own = privatePath(lockPath, 'new');
  try {
    fs.writeFileSync(own, JSON.stringify(holder), {
      mode: 0o600,
    });
    fs.linkSync(own, lockPath);
    return true;
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    return false;
  } finally {
    fs.rmSync(own, {
      force: true,
    });
  }
}

/**
 * Remove the lock when `isStale` says so.
 * @param {string} lockPath
 * @param {(holder: any, ageMs: number) => boolean} isStale `holder` is undefined when the content is unreadable;
 *   `ageMs` is the age of the file
 * @returns {void}
 */
export function breakStaleLockFile(lockPath, isStale) {
  let found = readLock(lockPath);
  if (!found || !isStale(found.holder, found.ageMs)) return;
  let aside = privatePath(lockPath, 'broken');
  try {
    fs.renameSync(lockPath, aside);
  } catch {
    return; // Another process broke or released it first.
  }
  // Since it was read, the stale lock can have been replaced: a live one goes back.
  let moved = readLock(aside);
  try {
    if (moved && !isStale(moved.holder, moved.ageMs)) fs.linkSync(aside, lockPath);
  } catch {
    // A third process took the lock in between.
  }
  fs.rmSync(aside, {
    force: true,
  });
}

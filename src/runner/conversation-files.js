/**
 * The saved conversations of the claude CLI on disk: `<project folder>/<session>.jsonl` with the side folder `<session>/`
 * (sub-agents), the lock per session, and the hidden folders a packer or a restore works in beside them.
 *
 * @module agent-pool/runner/conversation-files
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { createReadStream, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import { takeLockFile } from '../isolation/lock-file.js';
import { processExists, readProcessIdentity, START_TOLERANCE_MS } from '../operations/process-identity.js';
import { getPortalStatePath } from '../runtime/paths.js';
import { profileEnv } from './installation-profile.js';

export const SESSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const LEFTOVER = /^\.([0-9a-f-]{36})\.(restore|aside)$/i;
const PARTIAL = /^([0-9a-f-]{36})(?:\.\d+)?\.(?:tar\.zst|json)\.part$/i;
const UNREADABLE_LOCK_MS = 10_000;
// For a holder whose start time is not known. No session is held nearly as long.
const UNPROVEN_LOCK_MS = 60 * 60_000;
const IDENTITY_CACHE_MS = 1_000;
const RESERVE_BYTES = 512 * 1024 * 1024;
const PIECE_BYTES = 1024 * 1024;
const START_BYTES = 4096;
const LINK_REFUSED = new Set(['ENOTSUP', 'EOPNOTSUPP', 'EPERM']);

/**
 * @typedef {object} Folders
 * @property {string} projects where the CLI saves the conversations, one folder per project
 * @property {string} archive
 */

/**
 * @typedef {object} Conversation
 * @property {string} sessionId
 * @property {string} project the name of the project folder
 * @property {number} mtimeMs
 * @property {number} size of the conversation file
 */

/**
 * @typedef {object} SavedFile
 * @property {string} name
 * @property {number} size
 * @property {number} mtimeMs
 * @property {number} mode
 * @property {string} content changes when the file was written or replaced
 * @property {string} state changes also when it was renamed, or its mode or time was set
 */

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Folders}
 */
export function conversationFolders(env = process.env) {
  let home = env.CLAUDE_CONFIG_DIR || profileEnv(env.AGENT_POOL_PROFILE_DIR).CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude');
  return {
    projects: path.join(home, 'projects'),
    archive: getPortalStatePath('conversation-archive'),
  };
}

export function ignoreMissing(error) {
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
  throw error;
}

async function entriesOf(dir) {
  return await fs.readdir(dir, { withFileTypes: true }).catch(ignoreMissing) ?? [];
}

async function projectNames(projects) {
  return (await entriesOf(projects)).filter(entry => entry.isDirectory()).map(entry => entry.name);
}

/**
 * The saved conversations, without links. One that lies in more than one project folder is left out.
 *
 * @param {string} projects
 * @returns {Promise<Conversation[]>}
 */
export async function listConversations(projects) {
  let found = new Map();
  for (let project of await projectNames(projects)) {
    for (let entry of await entriesOf(path.join(projects, project))) {
      let sessionId = path.basename(entry.name, '.jsonl');
      if (!entry.isFile() || !entry.name.endsWith('.jsonl') || !SESSION_ID.test(sessionId)) continue;
      let stat = await fs.lstat(path.join(projects, project, entry.name)).catch(ignoreMissing);
      if (stat) found.set(sessionId, found.has(sessionId) ? null : {
        sessionId,
        project,
        mtimeMs: stat.mtimeMs,
        size: stat.size,
      });
    }
  }
  return [...found.values()].filter(Boolean);
}

/**
 * What a killed packer or restore left behind, or one that is at work now.
 *
 * @param {Folders} folders
 * @returns {Promise<{sessionId: string, kind: 'restore'|'aside'|'part', dir: string, name: string}[]>}
 */
export async function listLeftovers(folders) {
  let found = [];
  for (let project of await projectNames(folders.projects)) {
    let dir = path.join(folders.projects, project);
    for (let { name } of await entriesOf(dir)) {
      let [, sessionId, kind] = LEFTOVER.exec(name) ?? [];
      if (sessionId) found.push({
        sessionId,
        kind,
        dir,
        name,
      });
    }
  }
  for (let { name } of await entriesOf(folders.archive)) {
    let [, sessionId] = PARTIAL.exec(name) ?? [];
    if (sessionId) found.push({
      sessionId,
      kind: 'part',
      dir: folders.archive,
      name,
    });
  }
  return found;
}

/** @returns {Promise<string|null>} the project folder of a session */
export async function findConversation(projects, sessionId) {
  for (let project of await projectNames(projects)) {
    let folder = path.join(projects, project);
    if (await fs.stat(path.join(folder, `${sessionId}.jsonl`)).catch(ignoreMissing)) return folder;
  }
  return null;
}

let ownIdentity;
/** @type {Map<number, {at: number, startedAt: number|null}>} */
let judged = new Map();

function startOfProcess(pid) {
  let known = judged.get(pid);
  if (!known || performance.now() - known.at > IDENTITY_CACHE_MS) {
    let startedAt = readProcessIdentity(pid)?.startedAt ?? null;
    judged.clear();
    known = {
      at: performance.now(),
      startedAt,
    };
    judged.set(pid, known);
  }
  return known.startedAt;
}

// The PID of an ended process can belong to another one by now: only the start time tells. A holder that could not read
// its own is older than its lock.
function isReused({ pid, startedAt, acquiredAt }, ageMs) {
  let now = startOfProcess(pid);
  if (Number.isFinite(startedAt)) return now !== null && Math.abs(now - startedAt) > START_TOLERANCE_MS;
  return ageMs > UNPROVEN_LOCK_MS || (now !== null && now - acquiredAt > START_TOLERANCE_MS);
}

function isStaleLock(holder, ageMs) {
  if (holder === undefined) return ageMs > UNREADABLE_LOCK_MS;
  if (!Number.isInteger(holder?.pid)) return true;
  if (holder.host !== os.hostname()) return false;
  return !processExists(holder.pid) || isReused(holder, ageMs);
}

/**
 * @param {Folders} folders
 * @param {string} name a session, or `packer` for the one packing process
 * @returns {(() => void)|null} release function, or null while another process holds it
 */
export function takeLock(folders, name) {
  ownIdentity ??= readProcessIdentity(process.pid);
  return takeLockFile(path.join(folders.archive, `${name}.lock`), {
    pid: process.pid,
    host: os.hostname(),
    startedAt: ownIdentity?.startedAt ?? null,
    acquiredAt: Date.now(),
  }, isStaleLock);
}

/**
 * Whether the archive can restore a file of this name.
 *
 * @param {string} name
 * @param {string} sessionId
 * @returns {boolean}
 */
export function isOwnName(name, sessionId) {
  return name === `${sessionId}.jsonl`
    || (name.startsWith(`${sessionId}/`) && path.posix.normalize(name) === name && !name.includes('\\'));
}

async function listNames(folder, sessionId) {
  let names = [`${sessionId}.jsonl`];
  let visit = async (dir) => {
    for (let entry of (await entriesOf(path.join(folder, dir))).sort((a, b) => (a.name < b.name ? -1 : 1))) {
      let name = `${dir}/${entry.name}`;
      if (!isOwnName(name, sessionId)) throw new Error(`"${name}" is a name the archive cannot restore`);
      if (entry.isDirectory()) await visit(name);
      else if (entry.isFile()) names.push(name);
      else throw new Error(`"${name}" is not a plain file`);
    }
  };
  let side = await fs.lstat(path.join(folder, sessionId)).catch(ignoreMissing);
  if (side && !side.isDirectory()) throw new Error(`"${sessionId}" is not a folder`);
  if (side) await visit(sessionId);
  return names;
}

/**
 * The files of a session, the conversation file first.
 *
 * @param {string} folder
 * @param {string} sessionId
 * @returns {Promise<SavedFile[]>} rejects when one of them is not a plain file or cannot be archived
 */
export async function readFiles(folder, sessionId) {
  let files = [];
  for (let name of await listNames(folder, sessionId)) {
    let stat = await fs.lstat(path.join(folder, name), { bigint: true });
    if (!stat.isFile()) throw new Error(`"${name}" is not a plain file`);
    let content = [stat.dev, stat.ino, stat.size, stat.mtimeNs].join(' ');
    files.push({
      name,
      size: Number(stat.size),
      mtimeMs: Number(stat.mtimeMs),
      mode: Number(stat.mode) & 0o777,
      content,
      state: `${content} ${stat.ctimeNs}`,
    });
  }
  return files;
}

/**
 * @param {string} folder
 * @param {string} sessionId
 * @param {SavedFile[]} before
 * @param {'content'|'state'} property
 * @returns {Promise<boolean>} whether the files are still those that were read before
 */
export async function areUnchanged(folder, sessionId, before, property) {
  let now = await readFiles(folder, sessionId).catch(ignoreMissing);
  return now?.length === before.length
    && now.every((file, index) => file.name === before[index].name && file[property] === before[index][property]);
}

/**
 * @param {string} folder
 * @param {string} sessionId
 * @returns {string}
 */
export function asideFolder(folder, sessionId) {
  return path.join(folder, `.${sessionId}.aside`);
}

/**
 * Takes a session out of its place, the conversation file first. A folder aside without a conversation file therefore
 * always means that its removal had begun.
 *
 * @param {string} folder
 * @param {string} sessionId
 * @returns {Promise<string>} the folder it is in now
 */
export async function moveAside(folder, sessionId) {
  let aside = asideFolder(folder, sessionId);
  await fs.mkdir(aside, { mode: 0o700 });
  await fs.rename(path.join(folder, `${sessionId}.jsonl`), path.join(aside, `${sessionId}.jsonl`));
  await fs.rename(path.join(folder, sessionId), path.join(aside, sessionId)).catch(ignoreMissing);
  return aside;
}

/**
 * @param {string} folder
 * @param {string} sessionId
 */
export async function removeAside(folder, sessionId) {
  let aside = asideFolder(folder, sessionId);
  await fs.rm(path.join(aside, `${sessionId}.jsonl`), { force: true });
  await fs.rm(aside, {
    recursive: true,
    force: true,
  });
}

/**
 * Moves files of a session into a new folder `<session>.kept-<time>` beside it. Nothing removes that folder.
 *
 * @param {string} folder
 * @param {string} sessionId
 * @param {string[]} names files or folders
 * @returns {Promise<string>} the name of the new folder
 */
export async function keepBeside(folder, sessionId, names) {
  let time = Date.now();
  while (existsSync(path.join(folder, `${sessionId}.kept-${time}`))) time += 1;
  let kept = `${sessionId}.kept-${time}`;
  for (let name of names) {
    await fs.mkdir(path.dirname(path.join(folder, kept, name)), {
      recursive: true,
      mode: 0o700,
    });
    await fs.rename(path.join(folder, name), path.join(folder, kept, name)).catch(ignoreMissing);
  }
  return kept;
}

/**
 * Moves a file to a place that must be free. A plain rename would replace what appeared there a moment ago.
 *
 * @param {string} source
 * @param {string} target
 * @returns {Promise<boolean>} false when something is in that place
 */
export async function placeFile(source, target) {
  try {
    await fs.link(source, target);
  } catch (error) {
    if (error.code === 'EEXIST') return false;
    if (!LINK_REFUSED.has(error.code)) throw error;
    if (existsSync(target)) return false;
    await fs.rename(source, target);
    return true;
  }
  await fs.unlink(source);
  return true;
}

/**
 * Brings a session that is aside back to its place. Something new can be there by now: a writer that opens the file by
 * its path leaves only its last lines. Such a fragment makes way; a whole conversation stays, and the older files make
 * way. What makes way is kept beside it.
 *
 * @param {string} folder
 * @param {string} sessionId
 * @returns {Promise<string|null>} the name of the folder with what had to make way
 */
export async function putBack(folder, sessionId) {
  let aside = asideFolder(folder, sessionId);
  let main = `${sessionId}.jsonl`;
  let old = await fs.lstat(path.join(aside, main)).catch(ignoreMissing);
  let present = await fs.lstat(path.join(folder, main)).catch(ignoreMissing);
  // Without its conversation file the removal had begun, or it had just come back.
  if (!old || (present && present.ino === old.ino && present.dev === old.dev)) {
    await removeAside(folder, sessionId);
    return null;
  }
  if (present && await beginsWith(path.join(folder, main), await startOf(path.join(aside, main), old.size))) {
    let kept = await keepBeside(folder, sessionId, []);
    await fs.rename(aside, path.join(folder, kept));
    return kept;
  }
  let hasSide = existsSync(path.join(aside, sessionId));
  let inTheWay = [];
  if (present) inTheWay.push(main);
  if (hasSide && existsSync(path.join(folder, sessionId))) inTheWay.push(sessionId);
  let kept = inTheWay.length ? await keepBeside(folder, sessionId, inTheWay) : null;
  if (hasSide) await fs.rename(path.join(aside, sessionId), path.join(folder, sessionId));
  if (!await placeFile(path.join(aside, main), path.join(folder, main))) {
    return [kept, await putBack(folder, sessionId)].filter(Boolean).join(', ') || null;
  }
  await fs.rmdir(aside);
  return kept;
}

/**
 * The first bytes of a file, not further than the size that was read: another process may still be writing.
 *
 * @param {string} file
 * @param {number} size
 * @returns {AsyncIterable<Buffer>}
 */
export function readStart(file, size) {
  return size ? createReadStream(file, {
    end: size - 1,
    highWaterMark: PIECE_BYTES,
  }) : Readable.from([]);
}

async function hashStart(file, size) {
  let hash = crypto.createHash('sha256');
  for await (let piece of readStart(file, size)) hash.update(piece);
  return hash.digest('hex');
}

/**
 * What tells a conversation from a fragment of it: a fragment does not begin like the whole.
 *
 * @param {string} file
 * @param {number} fileSize
 * @returns {Promise<{size: number, sha256: string}>}
 */
export async function startOf(file, fileSize) {
  let size = Math.min(fileSize, START_BYTES);
  return {
    size,
    sha256: await hashStart(file, size),
  };
}

/**
 * @param {string} file
 * @param {{size: number, sha256: string}} start
 * @returns {Promise<boolean>} whether the file begins with these bytes
 */
export async function beginsWith(file, { size, sha256 }) {
  let stat = await fs.stat(file).catch(ignoreMissing);
  return Boolean(stat) && stat.size >= size && await hashStart(file, size) === sha256;
}

/**
 * @param {string} dir
 * @param {number} bytes
 * @param {(dir: string) => Promise<number>} [freeBytes]
 * @returns {Promise<boolean>} whether that much can be written there and a reserve stays free
 */
export async function hasRoomFor(dir, bytes, freeBytes = async (target) => {
  let { bavail, bsize } = await fs.statfs(target);
  return bavail * bsize;
}) {
  return await freeBytes(dir) >= bytes + RESERVE_BYTES;
}

/**
 * @param {string} file
 * @param {string} [flags]
 */
export async function syncFile(file, flags = 'r+') {
  let handle = await fs.open(file, flags);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

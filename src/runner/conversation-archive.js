/**
 * Saved conversations of the claude CLI, packed one by one: `<session>.tar.zst` with the conversation file and its
 * side folder (sub-agents), and `<session>.json` with the project folder, the sizes and the checksums. The host packs
 * them, and the pool unpacks one before it resumes it. A lock per session keeps the two apart.
 *
 * @module agent-pool/runner/conversation-archive
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import zlib from 'node:zlib';

import { takeLockFile } from '../isolation/lock-file.js';
import { processExists } from '../operations/process-identity.js';
import { getPortalStatePath } from '../runtime/paths.js';
import { profileEnv } from './installation-profile.js';
import { readTar, writeTar } from './tar-stream.js';

const SESSION_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const ARCHIVE = '.tar.zst';
const MANIFEST = '.json';
const PIECE_BYTES = 1024 * 1024;
const COMPRESSION_LEVEL = 6;
// Screenshots are repeated within a conversation, often many megabytes apart. 27 is the most a decoder accepts by default.
const WINDOW_LOG = 27;
const LOCK_WAIT_MS = 5 * 60_000;
const LOCK_POLL_MS = 100;
const UNREADABLE_LOCK_MS = 10_000;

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
 */

/**
 * @typedef {object} Manifest
 * @property {string} sessionId
 * @property {string} project
 * @property {number} packedAt
 * @property {number} bytes
 * @property {number} packedBytes
 * @property {{name: string, size: number, mtimeMs: number, sha256: string}[]} files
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

/** @returns {boolean} whether this Node.js version has the compression */
export function canPackConversations() {
  return typeof zlib.createZstdCompress === 'function';
}

function ignoreMissing(error) {
  if (error.code === 'ENOENT' || error.code === 'ENOTDIR') return null;
  throw error;
}

/**
 * The saved conversations, without links. One that lies in more than one project folder is left out.
 *
 * @param {string} projects
 * @returns {Promise<Conversation[]>}
 */
export async function listConversations(projects) {
  let found = new Map();
  let entries = await fs.readdir(projects, { withFileTypes: true }).catch(ignoreMissing) ?? [];
  for (let { name: project } of entries.filter(entry => entry.isDirectory())) {
    for (let entry of await fs.readdir(path.join(projects, project), { withFileTypes: true }).catch(ignoreMissing) ?? []) {
      let sessionId = path.basename(entry.name, '.jsonl');
      if (!entry.isFile() || !entry.name.endsWith('.jsonl') || !SESSION_ID.test(sessionId)) continue;
      let stat = await fs.lstat(path.join(projects, project, entry.name)).catch(ignoreMissing);
      if (stat) found.set(sessionId, found.has(sessionId) ? null : {
        sessionId,
        project,
        mtimeMs: stat.mtimeMs,
      });
    }
  }
  return [...found.values()].filter(Boolean);
}

function isStaleLock(holder, ageMs) {
  if (holder === undefined) return ageMs > UNREADABLE_LOCK_MS;
  if (!Number.isInteger(holder?.pid)) return true;
  return holder.host === os.hostname() && !processExists(holder.pid);
}

/**
 * @param {Folders} folders
 * @param {string} sessionId
 * @returns {(() => void)|null}
 */
function takeLock(folders, sessionId) {
  return takeLockFile(path.join(folders.archive, `${sessionId}.lock`), {
    pid: process.pid,
    host: os.hostname(),
    acquiredAt: Date.now(),
  }, isStaleLock);
}

// The conversation file first: it decides whether the session is there.
async function listFiles(folder, sessionId) {
  let names = [`${sessionId}.jsonl`];
  let visit = async (dir) => {
    let entries = await fs.readdir(path.join(folder, dir), { withFileTypes: true }).catch(ignoreMissing) ?? [];
    for (let entry of entries.sort((a, b) => (a.name < b.name ? -1 : 1))) {
      let name = `${dir}/${entry.name}`;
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

/** @returns {Promise<{name: string, size: number, mtimeMs: number, state: string}[]>} */
async function readFiles(folder, sessionId) {
  let files = [];
  for (let name of await listFiles(folder, sessionId)) {
    let stat = await fs.lstat(path.join(folder, name), { bigint: true });
    if (!stat.isFile()) throw new Error(`"${name}" is not a plain file`);
    files.push({
      name,
      size: Number(stat.size),
      mtimeMs: Number(stat.mtimeMs),
      state: [stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(' '),
    });
  }
  return files;
}

async function readThrough(content) {
  let pieces = content[Symbol.asyncIterator]();
  while (!(await pieces.next()).done);
}

async function* hashed(source, hash) {
  for await (let piece of source) {
    hash.update(piece);
    yield piece;
  }
}

async function readArchive(archive, onFile) {
  let decoder = zlib.createZstdDecompress();
  let feeding = pipeline(createReadStream(archive, { highWaterMark: PIECE_BYTES }), decoder);
  feeding.catch(() => {});
  try {
    // An iterator that destroys the decoder at the end can do it before the decoder is finished, which counts as an error.
    await readTar(decoder.iterator({ destroyOnReturn: false }), onFile);
    await feeding;
  } finally {
    decoder.destroy();
  }
}

async function syncFile(file, flags = 'r+') {
  let handle = await fs.open(file, flags);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function writeArchive(folder, files, target) {
  let { constants } = zlib;
  let manifest = [];
  let read = async function* ({ name, size, mtimeMs }) {
    let hash = crypto.createHash('sha256');
    // Not further than the size in the header: another process may still be writing.
    if (size) {
      yield* hashed(createReadStream(path.join(folder, name), {
        end: size - 1,
        highWaterMark: PIECE_BYTES,
      }), hash);
    }
    manifest.push({
      name,
      size,
      mtimeMs,
      sha256: hash.digest('hex'),
    });
  };
  await pipeline(Readable.from(writeTar(files, read)), zlib.createZstdCompress({
    params: {
      [constants.ZSTD_c_compressionLevel]: COMPRESSION_LEVEL,
      [constants.ZSTD_c_enableLongDistanceMatching]: 1,
      [constants.ZSTD_c_windowLog]: WINDOW_LOG,
      [constants.ZSTD_c_checksumFlag]: 1,
    },
  }), createWriteStream(target, {
    flags: 'wx',
    mode: 0o600,
  }));
  await syncFile(target);
  return manifest;
}

/**
 * Reads an archive to its end and compares each file with the manifest.
 *
 * @param {string} archive
 * @param {Manifest['files']} files
 * @param {(name: string, content: AsyncIterable<Buffer>) => Promise<void>} [store]
 */
async function checkArchive(archive, files, store = (_name, content) => readThrough(content)) {
  let expected = new Map(files.map(file => [file.name, file]));
  await readArchive(archive, async ({ name, size }, content) => {
    let file = expected.get(name);
    if (!file || file.size !== size) throw new Error(`The archive does not match its record at "${name}"`);
    expected.delete(name);
    let hash = crypto.createHash('sha256');
    await store(name, hashed(content, hash));
    if (hash.digest('hex') !== file.sha256) throw new Error(`The checksum of "${name}" does not match`);
  });
  if (expected.size) throw new Error(`The archive has no "${[...expected.keys()][0]}"`);
}

function isOwnName(name, sessionId) {
  return name === `${sessionId}.jsonl`
    || (name.startsWith(`${sessionId}/`) && path.posix.normalize(name) === name && !name.includes('\\'));
}

/** @returns {Promise<Manifest|null>} */
async function readManifest(folders, sessionId) {
  let content = await fs.readFile(path.join(folders.archive, sessionId + MANIFEST), 'utf8').catch(ignoreMissing);
  if (content === null) return null;
  let manifest = JSON.parse(content);
  if (manifest?.sessionId !== sessionId || path.basename(manifest.project) !== manifest.project || /^\.*$/.test(manifest.project)
    || !Array.isArray(manifest.files) || !manifest.files.every(file => isOwnName(file.name, sessionId))) {
    throw new Error('The record of the archive is not valid');
  }
  return manifest;
}

async function removeOriginal(folder, sessionId, files) {
  for (let { name } of files) await fs.rm(path.join(folder, name));
  let removeEmpty = async (dir) => {
    for (let entry of await fs.readdir(dir, { withFileTypes: true }).catch(ignoreMissing) ?? []) {
      if (entry.isDirectory()) await removeEmpty(path.join(dir, entry.name));
    }
    // A file that came in the meantime keeps its folder.
    await fs.rmdir(dir).catch(() => {});
  };
  await removeEmpty(path.join(folder, sessionId));
}

/**
 * Packs one conversation and removes the original. The original goes only after the archive was unpacked and
 * compared, and only when it is still the one that was read. A repeated pack replaces the earlier archive.
 *
 * @param {Folders} folders
 * @param {Conversation} conversation as `listConversations` gave it
 * @param {() => boolean} [mayRemove] asked directly before the original is removed
 * @returns {Promise<{packed: boolean, reason?: 'in_use'|'changed'|'incomplete', bytes?: number, packedBytes?: number}>}
 */
export async function packConversation(folders, { sessionId, project, mtimeMs }, mayRemove = () => true) {
  await fs.mkdir(folders.archive, {
    recursive: true,
    mode: 0o700,
  });
  await fs.chmod(folders.archive, 0o700);
  let release = takeLock(folders, sessionId);
  if (!release) return {
    packed: false,
    reason: 'in_use',
  };
  let folder = path.join(folders.projects, project);
  let archive = path.join(folders.archive, sessionId + ARCHIVE);
  let partial = `${archive}.part`;
  let record = path.join(folders.archive, sessionId + MANIFEST);
  try {
    let before = await readFiles(folder, sessionId);
    if (before[0].mtimeMs > mtimeMs + 1) return {
      packed: false,
      reason: 'changed',
    };
    // Never replace an archive by one that holds less.
    let earlier = existsSync(archive) ? await readManifest(folders, sessionId) : null;
    if (earlier?.files.some(old => !before.some(file => file.name === old.name && file.size >= old.size))) return {
      packed: false,
      reason: 'incomplete',
    };
    await fs.rm(partial, { force: true });
    let files = await writeArchive(folder, before, partial);
    await checkArchive(partial, files);
    let isUnchanged = async () => {
      let now = await readFiles(folder, sessionId).catch(ignoreMissing);
      return now?.length === before.length && now.every((file, index) => file.name === before[index].name && file.state === before[index].state);
    };
    if (!await isUnchanged()) return {
      packed: false,
      reason: 'changed',
    };
    let manifest = {
      sessionId,
      project,
      packedAt: Date.now(),
      bytes: before.reduce((sum, file) => sum + file.size, 0),
      packedBytes: (await fs.stat(partial)).size,
      files,
    };
    await fs.rename(partial, archive);
    await fs.writeFile(`${record}.part`, JSON.stringify(manifest), { mode: 0o600 });
    await syncFile(`${record}.part`);
    await fs.rename(`${record}.part`, record);
    // Both names are on the disk before the original goes. Not every system can sync a folder.
    await syncFile(folders.archive, 'r').catch(() => {});
    if (!await isUnchanged() || !mayRemove()) return {
      packed: false,
      reason: 'changed',
    };
    await removeOriginal(folder, sessionId, before);
    return {
      packed: true,
      bytes: manifest.bytes,
      packedBytes: manifest.packedBytes,
    };
  } finally {
    await fs.rm(partial, { force: true }).catch(() => {});
    release();
  }
}

async function findConversation(projects, sessionId) {
  for (let entry of await fs.readdir(projects, { withFileTypes: true }).catch(ignoreMissing) ?? []) {
    let file = path.join(projects, entry.name, `${sessionId}.jsonl`);
    if (await fs.stat(file).catch(ignoreMissing)) return file;
  }
  return null;
}

async function waitForLock(folders, sessionId, waitMs) {
  let deadline = Date.now() + waitMs;
  for (;;) {
    let release = takeLock(folders, sessionId);
    if (release) return release;
    if (Date.now() >= deadline) throw new Error('its archive is still in use by another process');
    await delay(LOCK_POLL_MS);
  }
}

// A name appears only with its whole content, the conversation file last: until then the session counts as missing.
async function unpackConversation(folders, manifest) {
  let { sessionId, project, files } = manifest;
  let folder = path.join(folders.projects, project);
  let temporary = path.join(folder, `.${sessionId}.restore`);
  await fs.rm(temporary, {
    recursive: true,
    force: true,
  });
  try {
    await checkArchive(path.join(folders.archive, sessionId + ARCHIVE), files, async (name, content) => {
      let target = path.join(temporary, name);
      await fs.mkdir(path.dirname(target), {
        recursive: true,
        mode: 0o700,
      });
      await pipeline(content, createWriteStream(target, {
        flags: 'wx',
        mode: 0o600,
      }));
      await syncFile(target);
    });
    let main = `${sessionId}.jsonl`;
    for (let name of [...files.map(file => file.name).filter(name => name !== main), main]) {
      let target = path.join(folder, name);
      await fs.mkdir(path.dirname(target), {
        recursive: true,
        mode: 0o700,
      });
      // One that is there was left by an interrupted removal and is the same.
      if (!existsSync(target)) await fs.rename(path.join(temporary, name), target);
    }
  } finally {
    await fs.rm(temporary, {
      recursive: true,
      force: true,
    }).catch(() => {});
  }
}

/**
 * Makes sure that a packed conversation can be resumed. One that is in its place gets a new time, which makes a
 * packer that is just working on it keep it. The archive always stays.
 *
 * @param {Folders} folders
 * @param {string} sessionId
 * @param {number} [waitMs]
 * @returns {Promise<'present'|'absent'|'restored'>} rejects when there is an archive and it cannot be used
 */
export async function restoreConversation(folders, sessionId, waitMs = LOCK_WAIT_MS) {
  if (!SESSION_ID.test(sessionId) || !existsSync(folders.archive)) return 'absent';
  let touch = async () => {
    let file = await findConversation(folders.projects, sessionId);
    let now = new Date();
    if (file) await fs.utimes(file, now, now).catch(ignoreMissing);
    return Boolean(file);
  };
  await touch();
  let release = await waitForLock(folders, sessionId, waitMs);
  try {
    if (await touch()) return 'present';
    if (!existsSync(path.join(folders.archive, sessionId + ARCHIVE))) return 'absent';
    if (!canPackConversations()) throw new Error('this Node.js version cannot open the archive');
    let manifest = await readManifest(folders, sessionId);
    if (!manifest) throw new Error('the archive has no record');
    await unpackConversation(folders, manifest);
    return 'restored';
  } finally {
    release();
  }
}

/** @type {Map<string, {mtimeMs: number, totals: {count: number, bytes: number, packedBytes: number}}>} */
let knownTotals = new Map();

/**
 * How many conversations are packed, and their size before and after. Read again only when the archive changed.
 *
 * @param {string} archive
 * @returns {Promise<{count: number, bytes: number, packedBytes: number}>}
 */
export async function conversationTotals(archive) {
  let mtimeMs = (await fs.stat(archive).catch(ignoreMissing))?.mtimeMs ?? null;
  let known = knownTotals.get(archive);
  if (known && known.mtimeMs === mtimeMs) return known.totals;
  let totals = {
    count: 0,
    bytes: 0,
    packedBytes: 0,
  };
  for (let name of mtimeMs === null ? [] : await fs.readdir(archive)) {
    let sessionId = path.basename(name, MANIFEST);
    if (!name.endsWith(MANIFEST) || !SESSION_ID.test(sessionId)) continue;
    let manifest = await readManifest({
      projects: '',
      archive,
    }, sessionId).catch(() => null);
    if (!manifest) continue;
    totals.count += 1;
    totals.bytes += manifest.bytes;
    totals.packedBytes += manifest.packedBytes;
  }
  knownTotals.set(archive, {
    mtimeMs,
    totals,
  });
  return totals;
}

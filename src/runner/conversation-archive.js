/**
 * Saved conversations of the claude CLI, packed one by one: `<session>.tar.zst` with the conversation file and its
 * side folder, and `<session>.json` with the project folder, the sizes and the checksums. The host packs them, and the
 * pool unpacks one before it resumes it. An archive is replaced only by one that continues it; otherwise it stays as
 * `<session>.<time packed>.tar.zst`.
 *
 * @module agent-pool/runner/conversation-archive
 */
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import { createReadStream, createWriteStream, existsSync } from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import zlib from 'node:zlib';

import {
  areUnchanged, findConversation, hasRoomFor, ignoreMissing, isOwnName, listLeftovers, moveAside, putBack, readFiles,
  removeAside, SESSION_ID, syncFile, takeLock,
} from './conversation-files.js';
import { readTar, writeTar } from './tar-stream.js';

export { conversationFolders, hasRoomFor, listConversations, listLeftovers } from './conversation-files.js';

const ARCHIVE = '.tar.zst';
const MANIFEST = '.json';
const MANIFEST_NAME = /^([0-9a-f-]{36})(?:\.\d+)?\.json$/i;
const PIECE_BYTES = 1024 * 1024;
const COMPRESSION_LEVEL = 6;
// Screenshots are repeated within a conversation, often many megabytes apart. 27 is the most a decoder accepts by
// default; it reserves the whole window, so a small archive gets a small one.
const MAX_WINDOW_LOG = 27;
const MIN_WINDOW_LOG = 17;
const TAR_BYTES_PER_FILE = 2048;
const LOCK_WAIT_MS = 5 * 60_000;
const LOCK_POLL_MS = 100;

/** @typedef {import('./conversation-files.js').Folders} Folders */
/** @typedef {import('./conversation-files.js').Conversation} Conversation */
/** @typedef {import('./conversation-files.js').SavedFile} SavedFile */

/**
 * @typedef {object} Manifest
 * @property {string} sessionId
 * @property {string} project
 * @property {number} packedAt
 * @property {number} bytes
 * @property {number} packedBytes
 * @property {{name: string, size: number, mtimeMs: number, mode?: number, sha256: string}[]} files
 */

/** @returns {boolean} whether this Node.js version has the compression */
export function canPackConversations() {
  return typeof zlib.createZstdCompress === 'function';
}

function archivePath(folders, sessionId, stamp = '') {
  return path.join(folders.archive, `${sessionId}${stamp}${ARCHIVE}`);
}

function manifestPath(folders, sessionId, stamp = '') {
  return path.join(folders.archive, `${sessionId}${stamp}${MANIFEST}`);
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

/** Hashes the first bytes of what passes. */
class StartHash {
  constructor(bytes) {
    this.left = bytes;
    this.hash = crypto.createHash('sha256');
  }

  update(piece) {
    if (this.left > 0) this.hash.update(piece.subarray(0, this.left));
    this.left -= piece.length;
  }

  /** @param {string} sha256 */
  matches(sha256) {
    return this.left <= 0 && this.hash.digest('hex') === sha256;
  }
}

// Not further than the size that was read: another process may still be writing.
function readStart(file, size) {
  return size ? createReadStream(file, {
    end: size - 1,
    highWaterMark: PIECE_BYTES,
  }) : Readable.from([]);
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

/**
 * @param {string} folder
 * @param {SavedFile[]} files
 * @param {string} target
 * @param {Manifest|null} earlier the archive that is there already
 * @returns {Promise<{files: Manifest['files'], continues: boolean}>} `continues`: each file of the earlier archive is
 *   the beginning of the one of its name
 */
async function writeArchive(folder, files, target, earlier) {
  let { constants } = zlib;
  let packed = [];
  let missing = new Map(earlier?.files.map(file => [file.name, file]));
  let read = async function* (file) {
    let { name, size, mtimeMs, mode } = file;
    let hash = crypto.createHash('sha256');
    let old = missing.get(name);
    let start = old ? new StartHash(old.size) : null;
    for await (let piece of hashed(readStart(path.join(folder, name), size), hash)) {
      start?.update(piece);
      yield piece;
    }
    if (start?.matches(old.sha256)) missing.delete(name);
    packed.push({
      name,
      size,
      mtimeMs,
      mode,
      sha256: hash.digest('hex'),
    });
  };
  let bytes = files.reduce((sum, file) => sum + file.size + TAR_BYTES_PER_FILE, 0);
  await pipeline(Readable.from(writeTar(files, read)), zlib.createZstdCompress({
    params: {
      [constants.ZSTD_c_compressionLevel]: COMPRESSION_LEVEL,
      [constants.ZSTD_c_enableLongDistanceMatching]: 1,
      [constants.ZSTD_c_windowLog]: Math.min(MAX_WINDOW_LOG, Math.max(MIN_WINDOW_LOG, Math.ceil(Math.log2(bytes)))),
      [constants.ZSTD_c_checksumFlag]: 1,
    },
  }), createWriteStream(target, {
    flags: 'wx',
    mode: 0o600,
  }));
  await syncFile(target);
  return {
    files: packed,
    continues: missing.size === 0,
  };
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

/** @returns {Promise<Manifest|null>} */
async function readManifest(file, sessionId) {
  let content = await fs.readFile(file, 'utf8').catch(ignoreMissing);
  if (content === null) return null;
  let manifest = JSON.parse(content);
  if (manifest?.sessionId !== sessionId || path.basename(manifest.project) !== manifest.project || /^\.*$/.test(manifest.project)
    || !Array.isArray(manifest.files) || !manifest.files.every(file => isOwnName(file.name, sessionId))) {
    throw new Error('The record of the archive is not valid');
  }
  return manifest;
}

// The record gets its second name first: after an interruption here the archive in its place still has one.
async function keepEarlier(folders, sessionId, earlier) {
  let stamp = `.${earlier?.packedAt ?? Date.now()}`;
  if (earlier) await fs.link(manifestPath(folders, sessionId), manifestPath(folders, sessionId, stamp)).catch((error) => {
    if (error.code !== 'EEXIST') throw error;
  });
  await fs.rename(archivePath(folders, sessionId), archivePath(folders, sessionId, stamp));
}

async function writeManifest(folders, manifest) {
  let record = manifestPath(folders, manifest.sessionId);
  await fs.rm(`${record}.part`, { force: true });
  await fs.writeFile(`${record}.part`, JSON.stringify(manifest), { mode: 0o600 });
  await syncFile(`${record}.part`);
  await fs.rename(`${record}.part`, record);
  // The names are on the disk before the original goes. Not every system can sync a folder.
  await syncFile(folders.archive, 'r').catch(() => {});
}

/**
 * @typedef {object} PackResult
 * @property {boolean} packed
 * @property {'in_use'|'changed'|'refused'|'no_space'} [reason]
 * @property {number} [bytes]
 * @property {number} [packedBytes]
 */

/**
 * Packs one conversation and removes the original. The original goes only after the archive was unpacked and compared,
 * the caller agreed, and the files, already out of their place, are still those that were read.
 *
 * @param {Folders} folders
 * @param {Conversation} conversation as `listConversations` gave it
 * @param {() => boolean|Promise<boolean>} [mayRemove] asked before the original is moved
 * @param {{freeBytes?: (dir: string) => Promise<number>}} [options]
 * @returns {Promise<PackResult>}
 */
export async function packConversation(folders, { sessionId, project, mtimeMs }, mayRemove = () => true, { freeBytes } = {}) {
  await fs.mkdir(folders.archive, {
    recursive: true,
    mode: 0o700,
  });
  await fs.chmod(folders.archive, 0o700);
  let release = takeLock(folders, sessionId);
  let kept = reason => ({
    packed: false,
    reason,
  });
  if (!release) return kept('in_use');
  let folder = path.join(folders.projects, project);
  let archive = archivePath(folders, sessionId);
  let partial = `${archive}.part`;
  try {
    await putBack(folder, sessionId);
    await fs.rm(partial, { force: true });
    let before = await readFiles(folder, sessionId);
    if (before[0].mtimeMs > mtimeMs + 1) return kept('changed');
    let bytes = before.reduce((sum, file) => sum + file.size, 0);
    if (!await hasRoomFor(folders.archive, bytes, freeBytes)) return kept('no_space');
    let earlier = existsSync(archive) ? await readManifest(manifestPath(folders, sessionId), sessionId) : null;
    let { files, continues } = await writeArchive(folder, before, partial, earlier);
    await checkArchive(partial, files);
    if (!await areUnchanged(folder, sessionId, before, 'state')) return kept('changed');
    let packedBytes = (await fs.stat(partial)).size;
    if (existsSync(archive) && !(earlier && continues)) await keepEarlier(folders, sessionId, earlier);
    await fs.rename(partial, archive);
    await writeManifest(folders, {
      sessionId,
      project,
      packedAt: Date.now(),
      bytes,
      packedBytes,
      files,
    });
    if (!await mayRemove()) return kept('refused');
    if (!await areUnchanged(folder, sessionId, before, 'state')) return kept('changed');
    let aside = await moveAside(folder, sessionId);
    if (!await areUnchanged(aside, sessionId, before, 'content')) {
      let beside = await putBack(folder, sessionId);
      if (beside) throw new Error(`it was written again while it was packed; the files before that are in "${beside}" of its project folder`);
      return kept('changed');
    }
    await removeAside(folder, sessionId);
    return {
      packed: true,
      bytes,
      packedBytes,
    };
  } finally {
    await fs.rm(partial, { force: true }).catch(() => {});
    release();
  }
}

/**
 * Clears up after a packer or a restore that was killed: a session that was out of its place comes back, unfinished
 * copies go. What another process holds now is left alone.
 *
 * @param {Folders} folders
 */
export async function clearLeftovers(folders) {
  for (let { sessionId, kind, dir, name } of await listLeftovers(folders)) {
    let release = existsSync(folders.archive) ? takeLock(folders, sessionId) : null;
    if (!release) continue;
    try {
      if (kind === 'aside') await putBack(dir, sessionId);
      else await fs.rm(path.join(dir, name), {
        recursive: true,
        force: true,
      });
    } finally {
      release();
    }
  }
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
  let main = `${sessionId}.jsonl`;
  await fs.rm(temporary, {
    recursive: true,
    force: true,
  });
  try {
    await checkArchive(archivePath(folders, sessionId), files, async (name, content) => {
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
    for (let { name, mode, mtimeMs } of [...files].sort((a, b) => Number(a.name === main) - Number(b.name === main))) {
      let source = path.join(temporary, name);
      let target = path.join(folder, name);
      await fs.chmod(source, (mode ?? 0) | 0o600);
      // The conversation file keeps the time of now: with its old one a packer could take it before the run has begun.
      if (name !== main) await fs.utimes(source, mtimeMs / 1000, mtimeMs / 1000);
      await fs.mkdir(path.dirname(target), {
        recursive: true,
        mode: 0o700,
      });
      // One that is there was left by an interrupted removal and is the same.
      if (!existsSync(target)) await fs.rename(source, target);
    }
  } finally {
    await fs.rm(temporary, {
      recursive: true,
      force: true,
    }).catch(() => {});
  }
}

async function continuesArchive(folder, { files }) {
  for (let { name, size, sha256 } of files) {
    let start = new StartHash(size);
    let file = path.join(folder, name);
    let stat = await fs.stat(file).catch(ignoreMissing);
    if (!stat || stat.size < size) return false;
    for await (let piece of readStart(file, size)) start.update(piece);
    if (!start.matches(sha256)) return false;
  }
  return true;
}

/**
 * Makes sure that a packed conversation can be resumed. One that is in its place gets a new time, which makes a
 * packer that is just working on it keep it. The archive always stays.
 *
 * @param {Folders} folders
 * @param {string} sessionId
 * @param {number} [waitMs]
 * @returns {Promise<'present'|'diverged'|'absent'|'restored'>} `diverged`: a conversation is in its place that does not
 *   continue the packed one. Rejects when there was an archive and it cannot be used
 */
export async function restoreConversation(folders, sessionId, waitMs = LOCK_WAIT_MS) {
  if (!SESSION_ID.test(sessionId) || !existsSync(folders.archive)) return 'absent';
  let touch = async () => {
    let folder = await findConversation(folders.projects, sessionId);
    let now = new Date();
    if (folder) await fs.utimes(path.join(folder, `${sessionId}.jsonl`), now, now).catch(ignoreMissing);
    return folder;
  };
  await touch();
  let release = await waitForLock(folders, sessionId, waitMs);
  try {
    for (let { sessionId: left, kind, dir } of await listLeftovers(folders)) {
      if (left === sessionId && kind === 'aside') await putBack(dir, sessionId);
    }
    let folder = await touch();
    let hasArchive = existsSync(archivePath(folders, sessionId));
    if (folder && !hasArchive) return 'present';
    let manifest = await readManifest(manifestPath(folders, sessionId), sessionId);
    if (folder) return !manifest || await continuesArchive(folder, manifest) ? 'present' : 'diverged';
    if (!hasArchive && !manifest) return 'absent';
    if (!hasArchive) throw new Error('its archive file is missing, only the record of it is left');
    if (!manifest) throw new Error('its archive has no record');
    if (!canPackConversations()) throw new Error('this Node.js version cannot open the archive');
    await unpackConversation(folders, manifest);
    return 'restored';
  } finally {
    release();
  }
}

/**
 * @param {Folders} folders
 * @param {string} sessionId
 * @returns {Promise<string[]>} the archives of the session that the last one does not continue
 */
export async function earlierArchives(folders, sessionId) {
  return (await fs.readdir(folders.archive).catch(ignoreMissing) ?? [])
    .filter(name => name.startsWith(`${sessionId}.`) && name.endsWith(ARCHIVE) && name !== sessionId + ARCHIVE);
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
    let [, sessionId] = MANIFEST_NAME.exec(name) ?? [];
    let manifest = sessionId ? await readManifest(path.join(archive, name), sessionId).catch(() => null) : null;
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

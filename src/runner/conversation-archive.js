/**
 * Saved conversations of the claude CLI, packed one by one with their side folder. The host packs them, and the pool
 * unpacks one before it resumes it. An archive goes only when a later one continues every file of it.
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
  areUnchanged, beginsWith, findConversation, hasRoomFor, ignoreMissing, keepBeside, listLeftovers, moveAside, placeFile,
  putBack, readFiles, readStart, removeAside, SESSION_ID, startOf, syncFile, takeLock,
} from './conversation-files.js';
import { currentArchive, dropArchive, listArchives, newestArchive, publishArchive } from './conversation-records.js';
import { readTar, writeTar } from './tar-stream.js';

export { conversationFolders, hasRoomFor, listConversations, listLeftovers } from './conversation-files.js';
export { conversationTotals } from './conversation-records.js';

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

/** @typedef {import('./conversation-records.js').Manifest} Manifest */
/** @typedef {import('./conversation-records.js').Archive} Archive */

/** @returns {boolean} whether this Node.js version has the compression */
export function canPackConversations() {
  return typeof zlib.createZstdCompress === 'function';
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
 * @param {Archive[]} earlier
 * @returns {Promise<{files: Manifest['files'], lost: Map<Archive, Set<string>>}>} `lost`: the files of each earlier
 *   archive that are not the beginning of the one of their name
 */
async function writeArchive(folder, files, target, earlier) {
  let { constants } = zlib;
  let packed = [];
  let lost = new Map(earlier.map(archive => [archive, new Set(archive.manifest.files.map(file => file.name))]));
  let read = async function* (file) {
    let { name, size, mtimeMs, mode } = file;
    let hash = crypto.createHash('sha256');
    let starts = earlier.flatMap((archive) => {
      let old = archive.manifest.files.find(item => item.name === name);
      return old ? [{
        archive,
        sha256: old.sha256,
        start: new StartHash(old.size),
      }] : [];
    });
    for await (let piece of hashed(readStart(path.join(folder, name), size), hash)) {
      for (let { start } of starts) start.update(piece);
      yield piece;
    }
    for (let { archive, sha256, start } of starts) if (start.matches(sha256)) lost.get(archive).delete(name);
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
    lost,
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

/**
 * @typedef {object} PackResult
 * @property {boolean} packed
 * @property {'in_use'|'changed'|'refused'|'no_space'|'unproven'} [reason] `unproven`: the last archive cannot be used, and
 *   the conversation in its place can lack turns of it
 * @property {number} [bytes]
 * @property {number} [packedBytes]
 */

function replaced(kept) {
  return `it was written again while it was out of its place; the other files are in "${kept}" of its project folder`;
}

/**
 * Whether a conversation file holds every turn that was packed, also when lines were added since. Only a readable record
 * can prove it; the archive itself is not needed.
 *
 * @param {string} main
 * @param {Archive} archive
 */
async function holdsAll(main, { sessionId, manifest }) {
  return Boolean(manifest) && beginsWith(main, manifest.files.find(file => file.name === `${sessionId}.jsonl`));
}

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
  let main = `${sessionId}.jsonl`;
  let partial = path.join(folders.archive, `${sessionId}.tar.zst.part`);
  try {
    let left = await putBack(folder, sessionId);
    if (left) throw new Error(replaced(left));
    await fs.rm(partial, { force: true });
    let before = await readFiles(folder, sessionId);
    if (before[0].mtimeMs > mtimeMs + 1) return kept('changed');
    let bytes = before.reduce((sum, file) => sum + file.size, 0);
    if (!await hasRoomFor(folders.archive, bytes, freeBytes)) return kept('no_space');
    let archives = await listArchives(folders.archive, sessionId);
    let current = newestArchive(archives);
    if (current?.problem && !await holdsAll(path.join(folder, main), current)) return kept('unproven');
    // Left by a packer that was stopped before its archive had a name.
    for (let archive of archives) if (!archive.isThere) await dropArchive(archive);
    let usable = archives.filter(({ problem }) => !problem);
    let start = await startOf(path.join(folder, main), before[0].size);
    let isFragment = Boolean(current) && !await beginsWith(path.join(folder, main), current.manifest.start);
    let { files, lost } = await writeArchive(folder, before, partial, usable);
    await checkArchive(partial, files);
    if (!await areUnchanged(folder, sessionId, before, 'state')) return kept('changed');
    let packedBytes = (await fs.stat(partial)).size;
    await publishArchive(folders.archive, partial, {
      sessionId,
      project,
      packedAt: Date.now(),
      bytes,
      packedBytes,
      start,
      isFragment,
      isDiverged: archives.some(archive => archive.isThere
        && (archive.problem || (!archive.manifest.isFragment && lost.get(archive).has(main)))),
      files,
    }, archives);
    for (let archive of usable) if (!lost.get(archive).size) await dropArchive(archive);
    if (!await mayRemove()) return kept('refused');
    if (!await areUnchanged(folder, sessionId, before, 'state')) return kept('changed');
    let aside = await moveAside(folder, sessionId);
    let isWrittenAgain = [main, sessionId].some(name => existsSync(path.join(folder, name)));
    if (isWrittenAgain || !await areUnchanged(aside, sessionId, before, 'content')) {
      let beside = await putBack(folder, sessionId);
      if (beside) throw new Error(replaced(beside));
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
 * @returns {Promise<{sessionId: string, error: string}[]>} the sessions of which files had to make way
 */
export async function clearLeftovers(folders) {
  let conflicts = [];
  for (let { sessionId, kind, dir, name } of await listLeftovers(folders)) {
    let release = existsSync(folders.archive) ? takeLock(folders, sessionId) : null;
    if (!release) continue;
    try {
      let kept = kind === 'aside' ? await putBack(dir, sessionId) : null;
      if (kept) conflicts.push({
        sessionId,
        error: replaced(kept),
      });
      if (kind !== 'aside') await fs.rm(path.join(dir, name), {
        recursive: true,
        force: true,
      });
    } finally {
      release();
    }
  }
  return conflicts;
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

/**
 * A name appears only with its whole content, the conversation file last: until then the session counts as missing.
 *
 * @param {Folders} folders
 * @param {Archive} archive
 * @param {string|null} fragmentIn the project folder with a fragment that has to make way
 * @returns {Promise<string[]>} the folders with what had to make way
 */
async function unpackConversation(folders, { file: archive, manifest }, fragmentIn) {
  let { sessionId, project, files } = manifest;
  let folder = path.join(folders.projects, project);
  let temporary = path.join(folder, `.${sessionId}.restore`);
  let main = `${sessionId}.jsonl`;
  let kept = [];
  await fs.rm(temporary, {
    recursive: true,
    force: true,
  });
  try {
    await checkArchive(archive, files, async (name, content) => {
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
    for (let file of [...files].sort((a, b) => Number(a.name === main) - Number(b.name === main))) {
      let { name, mode, mtimeMs } = file;
      let source = path.join(temporary, name);
      let target = path.join(folder, name);
      await fs.chmod(source, (mode ?? 0) | 0o600);
      // The conversation file keeps the time of now: with its old one a packer could take it before the run has begun.
      if (name !== main) await fs.utimes(source, mtimeMs / 1000, mtimeMs / 1000);
      else if (fragmentIn) kept.push(await keepBeside(fragmentIn, sessionId, [main]));
      await fs.mkdir(path.dirname(target), {
        recursive: true,
        mode: 0o700,
      });
      while (!await placeFile(source, target)) {
        // From an interrupted restore, or written on since.
        if (await beginsWith(target, file)) break;
        kept.push(await keepBeside(folder, sessionId, [name]));
      }
    }
    return kept;
  } finally {
    await fs.rm(temporary, {
      recursive: true,
      force: true,
    }).catch(() => {});
  }
}

/**
 * Makes sure that a packed conversation can be resumed. One that is in its place gets a new time, which makes a
 * packer that is just working on it keep it. A fragment in its place, written after it was packed, makes way for the
 * packed one. The archive always stays. When the last archive cannot be used, only a conversation in its place that holds
 * every packed turn goes on.
 *
 * @param {Folders} folders
 * @param {string} sessionId
 * @param {number} [waitMs]
 * @param {(notice: string) => void} [say] told what the run may lack
 * @returns {Promise<'present'|'diverged'|'absent'|'restored'>} `diverged`: a conversation is in its place that lacks
 *   turns of the packed one. Rejects when a run would lack turns of the packed one; `isArchiveThere` of the error tells
 *   whether its archive file is
 */
export async function restoreConversation(folders, sessionId, waitMs = LOCK_WAIT_MS, say = () => {}) {
  if (!SESSION_ID.test(sessionId) || !existsSync(folders.archive)) return 'absent';
  let touch = async () => {
    let folder = await findConversation(folders.projects, sessionId);
    let now = new Date();
    if (folder) await fs.utimes(path.join(folder, `${sessionId}.jsonl`), now, now).catch(ignoreMissing);
    return folder;
  };
  await touch();
  let release = await waitForLock(folders, sessionId, waitMs);
  let current;
  try {
    for (let { sessionId: left, kind, dir } of await listLeftovers(folders)) {
      let kept = left === sessionId && kind === 'aside' ? await putBack(dir, sessionId) : null;
      if (kept) say(replaced(kept));
    }
    let folder = await touch();
    current = newestArchive(await listArchives(folders.archive, sessionId));
    if (!current) return folder ? 'present' : 'absent';
    let main = folder && path.join(folder, `${sessionId}.jsonl`);
    if (main && await holdsAll(main, current)) return 'present';
    if (current.problem) {
      throw new Error(`${current.problem}${main ? '; the one in its place may lack turns' : ''}`);
    }
    if (main && await beginsWith(main, current.manifest.start)) return 'diverged';
    if (!canPackConversations()) throw new Error('this Node.js version cannot open the archive');
    let kept = await unpackConversation(folders, current, folder);
    if (kept.length) say(`what was written after it was packed is not part of this run; it is in "${kept.join('", "')}" of its project folder`);
    return 'restored';
  } catch (error) {
    error.isArchiveThere = Boolean(current?.isThere);
    throw error;
  } finally {
    release();
  }
}

/**
 * @param {Folders} folders
 * @param {string} sessionId
 * @returns {Promise<string[]>} the archives with turns that the one a run goes on with lacks
 */
export async function earlierArchives(folders, sessionId) {
  let archives = await listArchives(folders.archive, sessionId);
  let current = currentArchive(archives);
  return archives.filter(archive => archive !== current && archive.isThere
    && (current?.manifest.isDiverged || archive.manifest?.isFragment)).map(({ file }) => path.basename(file));
}

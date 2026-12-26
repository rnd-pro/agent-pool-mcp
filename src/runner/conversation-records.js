/**
 * The archive folder: `<session>.<stamp>.tar.zst` and the record `<session>.<stamp>.json` for each packed conversation.
 * Both have one name that is never used again, so nothing is written over an archive and a record cannot belong to
 * another one. The record is written first; the archive appears with its whole content and completes the pair.
 *
 * @module agent-pool/runner/conversation-records
 */
import fs from 'node:fs/promises';
import path from 'node:path';

import { ignoreMissing, isOwnName, syncFile } from './conversation-files.js';

const ARCHIVE = '.tar.zst';
const NAME = /^([0-9a-f-]{36})\.(\d+)\.(tar\.zst|json)$/i;

/**
 * @typedef {object} Manifest
 * @property {string} sessionId
 * @property {string} project
 * @property {number} packedAt
 * @property {number} bytes
 * @property {number} packedBytes
 * @property {{size: number, sha256: string}} start the first bytes of the conversation file
 * @property {boolean} isFragment the conversation did not begin like the packed one: lines written after that was packed
 * @property {boolean} isDiverged another archive has turns that this one lacks
 * @property {{name: string, size: number, mtimeMs: number, mode?: number, sha256: string}[]} files
 */

/**
 * @typedef {object} Archive
 * @property {string} sessionId
 * @property {number} stamp
 * @property {string} file
 * @property {string} record
 * @property {boolean} isThere false when only the record is there
 * @property {Manifest|null} manifest
 * @property {string|null} problem why the archive cannot be used
 */

function pathsOf(dir, sessionId, stamp) {
  let base = path.join(dir, `${sessionId}.${stamp}`);
  return {
    file: `${base}${ARCHIVE}`,
    record: `${base}.json`,
  };
}

function isChecksum(value) {
  return Number.isInteger(value?.size) && typeof value.sha256 === 'string';
}

function parseManifest(content, sessionId) {
  let manifest = null;
  try {
    manifest = JSON.parse(content);
  } catch {
    return null;
  }
  let isValid = manifest?.sessionId === sessionId
    && typeof manifest.project === 'string' && path.basename(manifest.project) === manifest.project && !/^\.*$/.test(manifest.project)
    && isChecksum(manifest.start) && Array.isArray(manifest.files)
    && manifest.files.every(file => isChecksum(file) && typeof file.name === 'string' && isOwnName(file.name, sessionId))
    && manifest.files.some(file => file.name === `${sessionId}.jsonl`);
  return isValid ? manifest : null;
}

async function readPair(dir, sessionId, stamp) {
  let { file, record } = pathsOf(dir, sessionId, stamp);
  let content = await fs.readFile(record, 'utf8').catch(ignoreMissing);
  let stat = await fs.stat(file).catch(ignoreMissing);
  let manifest = content === null ? null : parseManifest(content, sessionId);
  let problem = null;
  if (!stat) problem = 'its archive file is missing, only the record of it is left';
  else if (content === null) problem = 'its archive has no record';
  else if (!manifest) problem = 'the record of the archive is not valid';
  else if (stat.size !== manifest.packedBytes) problem = 'the archive has not the size in its record';
  return {
    sessionId,
    stamp,
    file,
    record,
    isThere: Boolean(stat),
    manifest,
    problem,
  };
}

/**
 * @param {string} dir the archive folder
 * @param {string} [sessionId] all sessions without it
 * @returns {Promise<Archive[]>} the oldest first
 */
export async function listArchives(dir, sessionId) {
  let found = new Map();
  for (let name of await fs.readdir(dir).catch(ignoreMissing) ?? []) {
    let [, id, stamp] = NAME.exec(name) ?? [];
    if (id && (!sessionId || id === sessionId)) found.set(`${id}.${stamp}`, [id, Number(stamp)]);
  }
  let archives = [];
  for (let [id, stamp] of found.values()) archives.push(await readPair(dir, id, stamp));
  return archives.sort((a, b) => a.stamp - b.stamp);
}

/**
 * @param {Archive[]} archives of one session
 * @returns {Archive|undefined} the one a resumed run goes on with
 */
export function currentArchive(archives) {
  return archives.findLast(({ problem, manifest }) => !problem && !manifest.isFragment);
}

/**
 * An older archive never takes the place of this one: when it cannot be used, turns are missing.
 *
 * @param {Archive[]} archives of one session
 * @returns {Archive|undefined} the last one that is not known to hold a fragment
 */
export function newestArchive(archives) {
  return archives.findLast(({ manifest }) => !manifest?.isFragment);
}

/**
 * Gives a finished archive its name, beside those that are there.
 *
 * @param {string} dir
 * @param {string} partial
 * @param {Manifest} manifest
 * @param {Archive[]} archives of the session, read under its lock
 */
export async function publishArchive(dir, partial, manifest, archives) {
  let stamp = Math.max(manifest.packedAt, (archives.at(-1)?.stamp ?? 0) + 1);
  let { file, record } = pathsOf(dir, manifest.sessionId, stamp);
  await fs.rm(`${record}.part`, { force: true });
  await fs.writeFile(`${record}.part`, JSON.stringify(manifest), { mode: 0o600 });
  await syncFile(`${record}.part`);
  await fs.rename(`${record}.part`, record);
  await fs.rename(partial, file);
  // The names are on the disk before anything is removed. Not every system can sync a folder.
  await syncFile(dir, 'r').catch(() => {});
}

/**
 * The archive goes first: a record alone never counts as one.
 *
 * @param {Archive} archive
 */
export async function dropArchive({ file, record }) {
  await fs.rm(file, { force: true });
  await fs.rm(record, { force: true });
}

/** @type {Map<string, {mtimeMs: number, totals: {count: number, bytes: number, packedBytes: number}}>} */
let knownTotals = new Map();

/**
 * How many conversations are packed, and their size before and after. Read again only when the archive changed.
 *
 * @param {string} dir
 * @returns {Promise<{count: number, bytes: number, packedBytes: number}>}
 */
export async function conversationTotals(dir) {
  let mtimeMs = (await fs.stat(dir).catch(ignoreMissing))?.mtimeMs ?? null;
  let known = knownTotals.get(dir);
  if (known && known.mtimeMs === mtimeMs) return known.totals;
  let totals = {
    count: 0,
    bytes: 0,
    packedBytes: 0,
  };
  for (let { problem, manifest } of await listArchives(dir)) {
    if (problem) continue;
    totals.count += 1;
    totals.bytes += manifest.bytes;
    totals.packedBytes += manifest.packedBytes;
  }
  knownTotals.set(dir, {
    mtimeMs,
    totals,
  });
  return totals;
}

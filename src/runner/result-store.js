// Durable task results: a finished task's result is written beside the slot ledger before anyone is
// notified, so a caller that learns of the end (or asks after an Agent Pool restart) can always read it.
// Results older than the retention are removed when a new one is written.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { getSlotLedger } from './slot-ledger.js';

export const RESULT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

function resultPath(dir, taskId) {
  return path.join(dir, 'results', `${encodeURIComponent(taskId)}.json`);
}

function prune(dir, now) {
  let folder = path.join(dir, 'results');
  for (let name of fs.readdirSync(folder)) {
    let file = path.join(folder, name);
    try {
      if (now - fs.statSync(file).mtimeMs > RESULT_RETENTION_MS) fs.rmSync(file, { force: true });
    } catch {
      // Another process removed it.
    }
  }
}

// Keep the index alongside the result so it expires under the same retention policy.
function admissionPath(dir, admissionId) {
  let key = createHash('sha256').update(admissionId).digest('hex');
  return path.join(dir, 'results', `${key}.admission`);
}

function writeRecord(dir, record, file = resultPath(dir, record.taskId)) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(record), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}

/**
 * Write a finished task's record (atomic rename, owner-only). A slot release recorded
 * earlier for the same task is kept, so the two writes cannot erase each other.
 * @param {{taskId: string, admissionId?: string, status: string, result?: object|null, error?: string|null, completedAt: number, slotReleasedAt?: number}} record
 * @param {{dir?: string, now?: number}} [options]
 */
export function persistTaskResult(record, { dir = getSlotLedger().dir, now = Date.now() } = {}) {
  let previous = readTaskResult(record.taskId, { dir });
  let merged = previous?.slotReleasedAt && record.slotReleasedAt === undefined
    ? { ...record, slotReleasedAt: previous.slotReleasedAt }
    : record;
  // Publish the pointer first. Readers ignore it until the matching result exists.
  if (merged.admissionId && merged.admissionId !== merged.taskId) {
    try {
      writeRecord(dir, { taskId: merged.taskId }, admissionPath(dir, merged.admissionId));
    } catch (error) {
      console.error(`[agent-pool] Cannot index task result: ${error.code ?? 'write failed'}`);
    }
  }
  writeRecord(dir, merged);
  prune(dir, now);
}

/**
 * Add the observed slot release time to a record already written for the task. A record that
 * does not exist (removed from memory, or never written) is not recreated.
 * @param {string} taskId
 * @param {number} releasedAt epoch ms observed by the slot ledger
 * @param {{dir?: string}} [options]
 * @returns {boolean} true when the record was updated
 */
export function recordSlotRelease(taskId, releasedAt, { dir = getSlotLedger().dir } = {}) {
  let record = readTaskResult(taskId, { dir });
  if (!record) return false;
  writeRecord(dir, { ...record, slotReleasedAt: releasedAt });
  return true;
}

/**
 * A proof that found no process says nothing about processes seen before: it only adds why an end is not confirmed.
 * @param {{ended: boolean, reason: string|null, processes: object[]}|undefined} known
 * @param {{ended: boolean, reason: string|null, processes: object[]}} proof
 * @returns {{ended: boolean, reason: string|null, processes: object[]}}
 */
export function latestStop(known, proof) {
  if (!known || proof.processes.length) return proof;
  return known.reason === 'not_confirmed' && !proof.ended ? proof : known;
}

/**
 * Add what is known about the processes of a stopped task to its record. A removed record is not recreated.
 * @param {string} taskId
 * @param {{ended: boolean, reason: string|null, processes: object[]}} stop
 * @param {{dir?: string}} [options]
 */
export function recordStopProof(taskId, stop, { dir = getSlotLedger().dir } = {}) {
  let record = readTaskResult(taskId, { dir });
  if (record?.status !== 'cancelled') return;
  writeRecord(dir, { ...record, result: { ...record.result, stop: latestStop(record.result?.stop, stop) } });
}

/**
 * @param {string} taskId
 * @param {{dir?: string}} [options]
 * @returns {object|null} the persisted record, or null
 */
export function readTaskResult(taskId, { dir = getSlotLedger().dir } = {}) {
  try {
    let record = JSON.parse(fs.readFileSync(resultPath(dir, taskId), 'utf8'));
    return record?.taskId === taskId ? record : null;
  } catch {
    return null;
  }
}

/**
 * Forget a persisted result (the caller asked to remove the task from memory).
 * @param {string} taskId
 * @param {{dir?: string}} [options]
 */
export function removeTaskResult(taskId, { dir = getSlotLedger().dir } = {}) {
  let admissionId = readTaskResult(taskId, { dir })?.admissionId;
  if (admissionId && resultForAdmission(admissionId, { dir })?.taskId === taskId) {
    fs.rmSync(admissionPath(dir, admissionId), { force: true });
  }
  fs.rmSync(resultPath(dir, taskId), { force: true });
}

/**
 * Recover only the task that names this admission in its own durable result.
 * @param {string} admissionId
 * @param {{dir?: string}} [options]
 * @returns {object|null}
 */
export function resultForAdmission(admissionId, { dir = getSlotLedger().dir } = {}) {
  if (!admissionId) return null;
  let index;
  try {
    index = JSON.parse(fs.readFileSync(admissionPath(dir, admissionId), 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') console.error(`[agent-pool] Cannot read admission index: ${error.code ?? 'invalid record'}`);
    return null;
  }
  if (typeof index?.taskId !== 'string' || !index.taskId) return null;
  let record = readTaskResult(index.taskId, { dir });
  return record?.admissionId === admissionId ? record : null;
}

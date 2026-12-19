// Durable task results: a finished task's result is written beside the slot ledger before anyone is
// notified, so a caller that learns of the end (or asks after an Agent Pool restart) can always read it.
// Results older than the retention are removed when a new one is written.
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

/**
 * Write a finished task's record (atomic rename, owner-only).
 * @param {{taskId: string, status: string, result?: object|null, error?: string|null, completedAt: number}} record
 * @param {{dir?: string, now?: number}} [options]
 */
export function persistTaskResult(record, { dir = getSlotLedger().dir, now = Date.now() } = {}) {
  let file = resultPath(dir, record.taskId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(record), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
  prune(dir, now);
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
  fs.rmSync(resultPath(dir, taskId), { force: true });
}

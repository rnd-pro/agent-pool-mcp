/**
 * Invocation records beside the slot ledger (`<ledger dir>/capability-invocations/`): one JSON file per
 * invocation with its route and sources, the lease, the separate queue and execution clocks, input hashes,
 * output artifact references, the credential reference name and the outcome. A record never holds a
 * credential value, a prompt, a command line or an environment value. `by-key/<key hash>` maps an
 * idempotency key to the invocation that owns it; it is created exclusively, so two processes with the
 * same request cannot both dispatch.
 *
 * @module agent-pool/capabilities/records
 */
import fs from 'node:fs';
import path from 'node:path';

import { getSlotLedger } from '../runner/slot-ledger.js';

export const RECORDS_DIR = 'capability-invocations';
const ID_RE = /^inv-[a-z0-9-]{4,64}$/;

/**
 * @param {string} [ledgerDir]
 * @returns {string}
 */
export function recordsDir(ledgerDir = getSlotLedger().dir) {
  return path.join(ledgerDir, RECORDS_DIR);
}

export function writeAtomic(file, value) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  let temporary = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(temporary, `${JSON.stringify(value, null, 2)}\n`);
  fs.renameSync(temporary, file);
}

/**
 * @param {string} dir
 * @param {object} record
 */
export function writeRecord(dir, record) {
  if (!ID_RE.test(record.invocation)) throw new Error(`Invalid invocation id ${record.invocation}`);
  writeAtomic(path.join(dir, `${record.invocation}.json`), record);
}

/**
 * @param {string} dir
 * @param {string} id
 * @returns {object|null}
 */
export function readRecord(dir, id) {
  if (!ID_RE.test(String(id))) return null;
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), 'utf8'));
  } catch {
    return null;
  }
}

/**
 * Change a stored record (one writer per invocation: its holder process).
 * @param {string} dir
 * @param {string} id
 * @param {(record: object) => void} mutate
 * @returns {object|null}
 */
export function updateRecord(dir, id, mutate) {
  let record = readRecord(dir, id);
  if (!record) return null;
  mutate(record);
  writeRecord(dir, record);
  return record;
}

/**
 * Claim an idempotency key for an invocation.
 * @param {string} dir
 * @param {string} keyHash
 * @param {string} id
 * @returns {{claimed: boolean, owner?: string|null}}
 */
export function claimKey(dir, keyHash, id) {
  let file = path.join(dir, 'by-key', keyHash);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    fs.writeFileSync(file, id, { flag: 'wx' });
    return {
      claimed: true,
    };
  } catch (error) {
    if (error.code !== 'EEXIST') throw error;
    let owner = null;
    try {
      owner = fs.readFileSync(file, 'utf8').trim();
    } catch {
      owner = null;
    }
    return {
      claimed: false,
      owner,
    };
  }
}

/**
 * Hand a key to a new invocation (the previous one failed, was cancelled, or its holder is gone).
 * @param {string} dir
 * @param {string} keyHash
 * @param {string} id
 */
export function reassignKey(dir, keyHash, id) {
  let file = path.join(dir, 'by-key', keyHash);
  let temporary = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(temporary, id);
  fs.renameSync(temporary, file);
}

/**
 * Newest first.
 * @param {string} dir
 * @param {{limit?: number, taskId?: string|null, capability?: string|null}} [filter]
 * @returns {object[]}
 */
export function listRecords(dir, { limit = 100, taskId = null, capability = null } = {}) {
  let files = [];
  try {
    files = fs.readdirSync(dir).filter(name => ID_RE.test(name.replace(/\.json$/, '')) && name.endsWith('.json'));
  } catch {
    return [];
  }
  return files
    .map(name => readRecord(dir, name.replace(/\.json$/, '')))
    .filter(record => record && (!taskId || record.taskId === taskId) && (!capability || record.capability === capability))
    .sort((a, b) => (b.timing?.requestedAt ?? 0) - (a.timing?.requestedAt ?? 0))
    .slice(0, limit);
}

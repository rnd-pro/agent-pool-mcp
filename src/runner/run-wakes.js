/**
 * Live wakes of a running task. Agent Pool writes one wake file per request next to the task's control file;
 * the run guard hook of the task's main agent adds the pending messages to the context of its next allowed
 * tool call and marks them delivered. A sub-agent call never takes a wake. A wake that reaches no tool call
 * (the run ends first) is cleared with the run and stays with the Portal, which keeps its return queued.
 *
 * @module agent-pool/runner/run-wakes
 */

import fs from 'node:fs';
import path from 'node:path';

const WAKE_INFIX = '.wake-';

/**
 * @param {string} controlFile the task's control file (`<task>.json`)
 * @returns {string} the directory-relative prefix every wake file of that task starts with
 */
function wakePrefix(controlFile) {
  return `${path.basename(controlFile, '.json')}${WAKE_INFIX}`;
}

/**
 * @param {string} controlFile
 * @param {string} wakeId
 * @returns {string}
 */
function wakeFile(controlFile, wakeId) {
  let safeId = String(wakeId).replace(/[^a-zA-Z0-9._-]+/g, '_');
  return path.join(path.dirname(controlFile), `${wakePrefix(controlFile)}${safeId}.json`);
}

/**
 * @param {string} file
 * @returns {{wakeId: string, message: string, requestedAt: number, deliveredAt: number|null}|null}
 */
function readWake(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

/**
 * @param {{message: string, requestedAt: number, deliveredAt: number|null}} wake
 * @param {number} now
 * @returns {boolean}
 */
function confirmed(wake, now) {
  return typeof wake.message === 'string' && wake.message.trim().length > 0
    && Number.isSafeInteger(wake.requestedAt) && wake.requestedAt > 0
    && Number.isSafeInteger(wake.deliveredAt) && wake.deliveredAt >= wake.requestedAt && wake.deliveredAt <= now;
}

/**
 * Ask a running task to take a message at its next tool call. Repeating a wake id never sends it twice: the
 * request reports whether the message was already delivered.
 *
 * @param {string} controlFile
 * @param {{wakeId: string, message: string, now?: number}} wake
 * @returns {{delivered: boolean}}
 */
export function requestWake(controlFile, { wakeId, message, now = Date.now() }) {
  let file = wakeFile(controlFile, wakeId);
  let existing = readWake(file);
  if (existing) return { delivered: existing.wakeId === wakeId && existing.message === message && confirmed(existing, now) };
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({ wakeId, message, requestedAt: now, deliveredAt: null }));
  return { delivered: false };
}

/**
 * The pending messages of a task, each marked delivered. Called by the hook only for the main agent's
 * allowed tool call, so a message is never marked delivered while its call is refused.
 *
 * @param {string|null} controlFile
 * @param {number} [now]
 * @returns {string[]}
 */
export function takeWakes(controlFile, now = Date.now()) {
  if (!controlFile) return [];
  let dir = path.dirname(controlFile);
  if (!fs.existsSync(dir)) return [];
  let prefix = wakePrefix(controlFile);
  let pending = fs.readdirSync(dir)
    .filter(name => name.startsWith(prefix) && name.endsWith('.json'))
    .map(name => path.join(dir, name))
    .map(file => ({ file, wake: readWake(file) }))
    .filter(({ file, wake }) => wake?.deliveredAt === null && typeof wake.message === 'string' && wake.message.trim()
      && typeof wake.wakeId === 'string' && file === wakeFile(controlFile, wake.wakeId))
    .sort((a, b) => a.wake.requestedAt - b.wake.requestedAt);
  for (let { file, wake } of pending) {
    fs.writeFileSync(file, JSON.stringify({ ...wake, deliveredAt: now }));
  }
  return pending.map(({ wake }) => wake.message);
}

/**
 * Remove all wake files at the end of a task. Only the Portal's opaque event keys
 * and their delivery times belong in the durable result.
 *
 * @param {string|null} controlFile
 * @returns {{wakeId: string, deliveredAt: number}[]}
 */
export function clearWakes(controlFile) {
  if (!controlFile) return [];
  let dir = path.dirname(controlFile);
  if (!fs.existsSync(dir)) return [];
  let prefix = wakePrefix(controlFile);
  let receipts = [];
  for (let name of fs.readdirSync(dir)) {
    if (!name.startsWith(prefix) || !name.endsWith('.json')) continue;
    let file = path.join(dir, name);
    let wake = readWake(file);
    if (typeof wake?.wakeId === 'string' && /^wake-[0-9a-f]{64}$/.test(wake.wakeId)
      && file === wakeFile(controlFile, wake.wakeId) && confirmed(wake, Date.now())) {
      receipts.push({ wakeId: wake.wakeId, deliveredAt: wake.deliveredAt });
    }
    fs.rmSync(file, { force: true });
  }
  return receipts;
}

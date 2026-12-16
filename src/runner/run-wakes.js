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
  if (existing) return { delivered: existing.deliveredAt !== null };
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
    .filter(({ wake }) => wake && wake.deliveredAt === null)
    .sort((a, b) => a.wake.requestedAt - b.wake.requestedAt);
  for (let { file, wake } of pending) {
    fs.writeFileSync(file, JSON.stringify({ ...wake, deliveredAt: now }));
  }
  return pending.map(({ wake }) => wake.message);
}

/**
 * Remove the wake files of a task whose run ended.
 *
 * @param {string|null} controlFile
 */
export function clearWakes(controlFile) {
  if (!controlFile) return;
  let dir = path.dirname(controlFile);
  if (!fs.existsSync(dir)) return;
  let prefix = wakePrefix(controlFile);
  for (let name of fs.readdirSync(dir)) {
    if (name.startsWith(prefix) && name.endsWith('.json')) fs.rmSync(path.join(dir, name), { force: true });
  }
}

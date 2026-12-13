/**
 * Suspension of a running task at its next safe checkpoint (an owner pause). Agent Pool writes the task's
 * control file; the run guard hook of a Claude Code run reads it before every tool call, refuses the next
 * call before it starts and ends the turn, so no tool is cut off and the session stays resumable
 * (claude-run-guard.js `suspendOutput`). A run that ends its turn without another tool call has finished
 * its work: its result stands. Releasing the request before the checkpoint lets the run go on.
 *
 * @module agent-pool/runner/run-controls
 */

import fs from 'node:fs';
import path from 'node:path';
import { getPortalStatePath } from '../runtime/paths.js';
import { SUSPEND_REACHED_SUFFIX } from './claude-run-guard.js';

function controlsDir() {
  return getPortalStatePath('run-controls');
}

/**
 * @param {string} taskId
 * @returns {string}
 */
export function runControlFile(taskId) {
  return path.join(controlsDir(), `${String(taskId).replace(/[^a-zA-Z0-9._-]+/g, '_')}.json`);
}

/**
 * Ask a task to stop at its next safe checkpoint.
 *
 * @param {string} taskId
 * @param {string|null} [reason]
 * @param {number} [now]
 */
export function requestSuspend(taskId, reason = null, now = Date.now()) {
  let file = runControlFile(taskId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify({
    action: 'suspend',
    reason,
    requestedAt: now,
  }));
}

/**
 * Withdraw a suspension request the run has not reached yet.
 *
 * @param {string} taskId
 * @returns {boolean} whether a request was withdrawn
 */
export function releaseSuspend(taskId) {
  let file = runControlFile(taskId);
  let existed = fs.existsSync(file);
  fs.rmSync(file, { force: true });
  return existed;
}

/**
 * The suspension a run reached, read once when the run ends; both files are removed. Null when the run
 * ended without reaching the checkpoint (it finished, failed or was stopped otherwise).
 *
 * @param {string} controlFile
 * @returns {{at: number, reason: string|null}|null}
 */
export function takeSuspension(controlFile) {
  if (!controlFile) return null;
  let reached = null;
  try {
    reached = JSON.parse(fs.readFileSync(`${controlFile}${SUSPEND_REACHED_SUFFIX}`, 'utf8'));
  } catch {
    reached = null;
  }
  fs.rmSync(controlFile, { force: true });
  fs.rmSync(`${controlFile}${SUSPEND_REACHED_SUFFIX}`, { force: true });
  return reached;
}

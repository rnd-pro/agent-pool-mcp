/**
 * The cumulative usage of each Claude Code session after its latest run, so a resumed run can count its
 * own share (claude-usage.js). One small JSON file per session id in the pool's state home; a session
 * without a file (started before this store, or its file lost) leaves a resumed run's split unknown.
 *
 * @module agent-pool/runner/claude-session-usage
 */

import fs from 'node:fs';
import path from 'node:path';
import { getPortalStatePath } from '../runtime/paths.js';

/** @typedef {import('./claude-usage.js').SessionTotals} SessionTotals */

const SESSION_ID = /^[A-Za-z0-9][A-Za-z0-9-]{7,127}$/;

/**
 * @param {NodeJS.ProcessEnv} env
 * @returns {string}
 */
function storeDir(env) {
  return env.AGENT_POOL_SESSION_USAGE_DIR || getPortalStatePath('claude-session-usage');
}

/**
 * @param {string} sessionId
 * @param {NodeJS.ProcessEnv} env
 * @returns {string|null}
 */
function sessionFile(sessionId, env) {
  return SESSION_ID.test(String(sessionId ?? '')) ? path.join(storeDir(env), `${sessionId}.json`) : null;
}

/**
 * @param {string|null|undefined} sessionId
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {SessionTotals|null}
 */
export function readSessionTotals(sessionId, env = process.env) {
  let file = sessionFile(sessionId, env);
  if (!file) return null;
  try {
    let record = JSON.parse(fs.readFileSync(file, 'utf8'));
    return record?.models && typeof record.models === 'object' ? record : null;
  } catch {
    return null;
  }
}

/**
 * Best effort: a failed write only leaves the next resumed run's split unknown.
 *
 * @param {string|null|undefined} sessionId
 * @param {SessionTotals|null|undefined} totals
 * @param {NodeJS.ProcessEnv} [env]
 */
export function writeSessionTotals(sessionId, totals, env = process.env) {
  let file = sessionFile(sessionId, env);
  if (!file || !totals) return;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({
      ...totals,
      updatedAt: Date.now(),
    }));
    fs.renameSync(tmp, file);
  } catch {
    // The usage of the next resumed run stays unknown, which the stats report as null.
  }
}

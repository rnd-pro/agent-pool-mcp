/**
 * The reasoning effort a Codex run really used. `codex exec --json` does not report it, but Codex records it
 * in the session file of the thread (`sessions/YYYY/MM/DD/rollout-<time>-<threadId>.jsonl`, record type
 * `turn_context`, field `effort`). The reader is best effort: a missing, unreadable or malformed file is
 * "not reported" (null), never a guess.
 *
 * @module agent-pool/runner/codex-effective-effort
 */

import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const THREAD_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * @param {string} dir
 * @returns {string[]}
 */
function listDir(dir) {
  try {
    return readdirSync(dir).sort().reverse();
  } catch {
    return [];
  }
}

/**
 * The session file of a thread: the newest day directories first, since a run's thread is recent.
 *
 * @param {string} threadId
 * @param {string} codexHome
 * @returns {string|null}
 */
export function findCodexSessionFile(threadId, codexHome) {
  let root = join(codexHome, 'sessions');
  let suffix = `-${threadId}.jsonl`;
  for (let year of listDir(root)) {
    for (let month of listDir(join(root, year))) {
      for (let day of listDir(join(root, year, month))) {
        let dir = join(root, year, month, day);
        let name = listDir(dir).find(file => file.startsWith('rollout-') && file.endsWith(suffix));
        if (name) return join(dir, name);
      }
    }
  }
  return null;
}

/**
 * @param {string|null|undefined} threadId the `thread.started` thread id of the run
 * @param {{codexHome?: string}} [options]
 * @returns {string|null} the effort of the thread's last turn context, or null when it is not reported
 */
export function readCodexEffectiveEffort(threadId, { codexHome = process.env.CODEX_HOME || join(homedir(), '.codex') } = {}) {
  if (typeof threadId !== 'string' || !THREAD_ID.test(threadId)) return null;
  try {
    let file = findCodexSessionFile(threadId, codexHome);
    if (!file || !existsSync(file)) return null;
    let effort = null;
    for (let line of readFileSync(file, 'utf8').split('\n')) {
      if (!line.includes('"turn_context"')) continue;
      try {
        let record = JSON.parse(line);
        let value = record?.type === 'turn_context' ? record.payload?.effort : null;
        if (typeof value === 'string' && value.trim()) effort = value.trim();
      } catch { /* a torn line is skipped */ }
    }
    return effort;
  } catch {
    return null;
  }
}

/**
 * Requested against effective effort of a run. The effective value is never filled from the requested one.
 *
 * @param {string|null|undefined} requested
 * @param {string|null|undefined} effective
 * @returns {{requested: string|null, effective: string|null, mismatch: boolean}}
 */
export function effortCheck(requested, effective) {
  let asked = typeof requested === 'string' && requested ? requested : null;
  let used = typeof effective === 'string' && effective ? effective : null;
  return {
    requested: asked,
    effective: used,
    mismatch: Boolean(asked && used && asked !== used),
  };
}

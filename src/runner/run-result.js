import { describeRunLimit } from './timeout-manager.js';

/**
 * @param {object|null} result
 * @returns {boolean}
 */
export function isFailedRunResult(result) {
  if (!result) return true;
  if (result.softTimeout) return false;
  if (result.resumeFailure || (result.exitCode === null && !result.suspended)) return true;
  if (result.outcome) {
    let { process, turn } = result.outcome;
    if (process.code !== 0 || process.signal || process.timeout || turn.status !== 'completed') return true;
  }
  if (result.exitCode !== undefined && result.exitCode !== null && result.exitCode !== 0) return true;
  return Array.isArray(result.errors) && result.errors.length > 0;
}

/**
 * @param {object|null} result
 * @returns {string}
 */
export function resultFailureReason(result) {
  if (result?.stopped) return describeRunLimit(result.stopped);
  let error = Array.isArray(result?.errors) ? result.errors.find(Boolean) : null;
  if (error) return String(error).split('\n')[0].slice(0, 220);
  if (result?.exitCode !== undefined && result.exitCode !== null && result.exitCode !== 0) {
    return `exit code ${result.exitCode}`;
  }
  return 'provider attempt failed';
}

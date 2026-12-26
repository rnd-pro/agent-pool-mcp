import { describeRunLimit } from './timeout-manager.js';

/**
 * @param {object|null} result
 * @returns {boolean}
 */
export function isFailedRunResult(result) {
  if (!result) return true;
  if (result.softTimeout) return false;
  if (result.resumeFailure) return true;
  if (Array.isArray(result.errors) && result.errors.length > 0) return true;
  if (result.answeredBeforeStop && result.response) return false;
  // A CLI can handle the stop at a limit and still exit with code 0.
  if (result.stopped && !result.answeredBeforeStop && !result.suspended) return true;
  if ((result.signal || result.exitCode === null) && !result.suspended) return true;
  if (result.outcome) {
    let { process, turn } = result.outcome;
    if (process.code !== 0 || process.signal || process.timeout || turn.status !== 'completed') return true;
  }
  return result.exitCode !== undefined && result.exitCode !== null && result.exitCode !== 0;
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
  if (result?.signal) return `The run was ended by ${result.signal}.`;
  if (result?.exitCode === null) return 'The run ended without an exit code.';
  return 'provider attempt failed';
}

import { pushTaskEvent } from '../tools/results.js';

/**
 * Decides whether a resumed run whose session has no transcript restarts once in a fresh session, and records
 * the notice on the task when it does. A fresh session never resumes again, so the retry happens at most once.
 *
 * @param {object} input
 * @param {string|null} input.taskId
 * @param {string|null} input.sessionId the resumed session id, null for a fresh run
 * @param {boolean} input.resumeFallbackAttempted true when this run is already the fresh retry
 * @param {boolean} input.missing true when the provider reported that the session has no transcript
 * @param {string} input.notice the system message recorded on the task before the retry
 * @returns {boolean} true when the caller must restart the run without the session id
 */
export function startFreshSessionOnMissing({ taskId, sessionId, resumeFallbackAttempted, missing, notice }) {
  if (!sessionId || resumeFallbackAttempted || !missing) return false;
  if (taskId) pushTaskEvent(taskId, { type: 'message', role: 'system', content: notice });
  return true;
}

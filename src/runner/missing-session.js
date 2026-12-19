import { stripVTControlCharacters } from 'node:util';
import { getTask, pushTaskEvent } from '../tools/results.js';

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

function namesMissingSession(message, sessionId) {
  if (typeof message !== 'string') return false;
  let text = stripVTControlCharacters(message).trim().replace(/^Error:\s*/i, '');
  return text === `Session not found: ${sessionId}` || text === `Session "${sessionId}" not found`;
}

/**
 * @param {string} provider
 * @param {Record<string, any>} options
 * @param {(options: object, publish: Function) => Promise<any>} run
 * @returns {Promise<object>}
 */
export async function runWithSessionRecovery(provider, options, run) {
  let { taskId, sessionId, resumeFallbackAttempted = false } = options;
  let publish = event => {
    if (!taskId || !event) return;
    for (let item of Array.isArray(event) ? event : [event]) pushTaskEvent(taskId, item);
  };
  if (!sessionId || resumeFallbackAttempted) return run(options, publish);

  let pendingError = null;
  let seenEvent = false;
  let result = await run(options, event => {
    if (!seenEvent && event?.type === 'error' && namesMissingSession(event.message, sessionId)) {
      pendingError = event;
    } else {
      if (pendingError) publish(pendingError);
      pendingError = null;
      publish(event);
    }
    seenEvent = true;
  });
  let missing = result.exitCode > 0 && !result.stopped && !result.softTimeout
    && (!taskId || getTask(taskId)?.status === 'running')
    && (!result.sessionId || result.sessionId === sessionId)
    && result.totalEvents === (pendingError ? 1 : 0)
    && result.errors.length > 0
    && result.errors.every(message => namesMissingSession(message, sessionId));
  if (!startFreshSessionOnMissing({
    taskId,
    sessionId,
    resumeFallbackAttempted,
    missing,
    notice: `[RECOVER] ${provider} could not resume the missing session. Starting a fresh session.`,
  })) {
    publish(pendingError);
    return result;
  }
  return run({
    ...options,
    prompt: options.fallbackPrompt ?? options.prompt,
    sessionId: null,
  }, publish);
}

import { stripVTControlCharacters } from 'node:util';
import { getTask, pushTaskEvent } from '../tools/results.js';

/**
 * @param {{taskId?: string, sessionId?: string, resumeFallbackAttempted?: boolean,
 *   missing: boolean, notice: string, result: Record<string, any>}} options
 * @returns {boolean}
 */
export function startFreshSessionOnMissing(options) {
  let { taskId, sessionId, resumeFallbackAttempted, missing, notice, result } = options;
  if (!sessionId || resumeFallbackAttempted || !missing) return false;
  if (taskId && getTask(taskId)?.status !== 'running') return false;
  if (result.sessionId && result.sessionId !== sessionId) return false;
  if (result.stopped || result.softTimeout || result.suspended || result.routeViolation) return false;
  if (result.response || result.toolCalls?.length || result.toolResults?.length) return false;
  if (taskId) pushTaskEvent(taskId, { type: 'message', role: 'system', content: notice });
  return true;
}

/**
 * @param {unknown} message
 * @returns {string}
 */
export function sessionDiagnostic(message) {
  if (typeof message !== 'string') return '';
  return stripVTControlCharacters(message).trim().replace(/^Error:\s*/i, '');
}

function namesMissingSession(message, sessionId) {
  let text = sessionDiagnostic(message);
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
  let missing = result.exitCode > 0
    && result.totalEvents === (pendingError ? 1 : 0)
    && result.errors.length > 0
    && result.errors.every(message => namesMissingSession(message, sessionId));
  if (!startFreshSessionOnMissing({
    taskId,
    sessionId,
    resumeFallbackAttempted,
    result,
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

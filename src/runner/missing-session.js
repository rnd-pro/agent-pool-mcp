import { stripVTControlCharacters } from 'node:util';
import { pushTaskEvent } from '../tools/results.js';

/**
 * Report evidence about the requested conversation. Only its owner can decide
 * whether the provider was correct and what, if anything, to run next.
 * @param {object} result
 * @param {string} provider
 * @param {string|null} sessionId
 * @param {boolean} missing exact provider diagnostic before work
 * @returns {object}
 */
export function reportResumeFailure(result, provider, sessionId, missing = false) {
  if (!sessionId || result.softTimeout || result.suspended || result.routeViolation || result.stopped) return result;
  if (!missing && result.exitCode === 0 && !result.errors?.length) return result;
  let clean = !result.response && !result.toolCalls?.length && !result.toolResults?.length
    && !result.outcome?.tools?.length && !result.mayHaveActed && (!result.sessionId || result.sessionId === sessionId);
  result.resumeFailure = {
    provider: provider.toLowerCase(),
    sessionId,
    evidence: missing && clean ? 'missing_reported' : 'uncertain',
  };
  return result;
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
export async function runSessionAttempt(provider, options, run) {
  let { taskId, sessionId } = options;
  let nonDiagnostic = false;
  let result = await run(options, event => {
    if (event?.type !== 'error' || !namesMissingSession(event.message, sessionId)) nonDiagnostic = true;
    if (!taskId || !event) return;
    for (let item of Array.isArray(event) ? event : [event]) pushTaskEvent(taskId, item);
  });
  let missing = !nonDiagnostic && result.exitCode > 0 && result.totalEvents <= 1
    && result.errors.length > 0
    && result.errors.every(message => namesMissingSession(message, sessionId));
  return reportResumeFailure(result, provider, sessionId, missing);
}

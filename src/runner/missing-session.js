import { stripVTControlCharacters } from 'node:util';
import { pushTaskEvent } from '../tools/results.js';

// These CLIs continue a conversation under its own id: a new one comes only with a fork, which the pool never asks for.
const KEEPS_SESSION_ID = new Set(['claude', 'codex']);

/**
 * Record that a resumed run went on under another session id. Its answer stands; its owner decides what the id means.
 * @param {object} result
 * @param {string} provider
 * @param {string} sessionId the session the run was asked to resume
 * @param {string|null} actualSessionId the session the run reported
 */
function reportSessionChange(result, provider, sessionId, actualSessionId) {
  if (!actualSessionId || actualSessionId === sessionId) return;
  let isKnown = KEEPS_SESSION_ID.has(provider);
  result.sessionChange = {
    provider,
    requestedSessionId: sessionId,
    actualSessionId,
    evidence: isKnown ? 'other_session' : 'uncertain',
  };
  result.warnings = [
    ...(result.warnings ?? []),
    isKnown
      ? 'The run answered in another session than the one it was asked to resume, so it may lack the earlier conversation.'
      : 'The run reported another session id than the one it was asked to resume. Whether it continued that conversation is uncertain.',
  ];
}

/**
 * Report evidence about the requested conversation. Only its owner can decide
 * whether the provider was correct and what, if anything, to run next.
 * @param {object} result
 * @param {string} provider
 * @param {string|null} sessionId
 * @param {boolean} missing exact provider diagnostic before work
 * @param {string|null} [actualSessionId] the session the run reported
 * @returns {object}
 */
export function reportResumeFailure(result, provider, sessionId, missing = false, actualSessionId = result.sessionId) {
  if (!sessionId || result.softTimeout) return result;
  if (result.suspended || result.routeViolation || result.stopped
    || (!missing && result.exitCode === 0 && !result.errors?.length)) {
    reportSessionChange(result, provider.toLowerCase(), sessionId, actualSessionId);
    return result;
  }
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

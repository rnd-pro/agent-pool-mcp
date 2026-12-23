/**
 * Launch preflight and post-run route check of one agent attempt. Every attempt (the first launch, each
 * fallback retry, a resumed session) passes the preflight right before its process starts, so a policy
 * or availability change since the task was accepted applies; after the attempt the models the run
 * reported are compared with its route.
 *
 * @module agent-pool/runner/launch-preflight
 */

import { resolveExecutionRoute } from './execution-route.js';
import { readModelRouting } from './model-routing.js';
import { availabilityRefusal, observedRouteCheck } from './provider-availability.js';

/**
 * @param {object} attempt
 * @param {import('./execution-route.js').ResolvedRoute} attempt.route the route checked at submission
 * @param {string|null} [attempt.approvalMode]
 * @param {object|null} [attempt.authorization]
 * @param {string} [attempt.source]
 * @returns {{ok: true, route: object} | {ok: false, reason: string, message: string}}
 */
export function preflightAttempt({ route, approvalMode = null, authorization = null, source = 'launch' }) {
  let checked = resolveExecutionRoute({
    route,
    approvalMode,
    authorization,
    source,
  });
  if (!checked.ok) {
    return {
      ok: false,
      reason: checked.refusal.reason,
      message: checked.refusal.message,
    };
  }
  let unavailable = availabilityRefusal(checked.provider, { model: checked.model });
  if (unavailable) {
    return {
      ok: false,
      reason: unavailable.reason,
      message: unavailable.message,
    };
  }
  return {
    ok: true,
    route: checked.routing,
  };
}

/**
 * Compare an attempt's reported models with its route and apply the policy's `observedModel` rule. The
 * check is stored on the result's stats (`routeCheck`: requested and actual models, deviations and
 * unauthorized models, the action taken). An unauthorized model stopped the run already (model-watch.js)
 * and fails the attempt without a fallback (`stop`); an allowed deviation takes `onMismatch`. A login
 * violation the runner stopped the run for is an error of the attempt.
 *
 * @param {object|null} result runner result
 * @param {object} route
 * @param {{subagents?: {model?: string}|null}|null} [runGuard]
 * @param {import('./model-routing.js').ModelRoutingPolicy} [policy]
 * @returns {{mismatch: boolean, fail: boolean, stop: boolean, message: string|null}}
 */
export function checkAttemptRoute(result, route, runGuard = null, policy = readModelRouting()) {
  if (!result) {
    return {
      mismatch: false,
      fail: false,
      stop: false,
      message: null,
    };
  }
  let stopped = result.routeViolation ?? null;
  if (stopped) {
    result.errors = [stopped.message, ...(result.errors ?? [])];
  }
  let check = observedRouteCheck(route, result.stats?.observed ?? null, runGuard?.subagents ?? null, policy);
  let unauthorized = check.unauthorized.length > 0 || stopped?.reason === 'model_unauthorized';
  let action = unauthorized ? 'stop' : check.mismatch ? policy.observedModel.onMismatch : null;
  let stoppedModel = stopped?.reason === 'model_unauthorized' ? stopped.model : null;
  let routeCheck = {
    ...check,
    ...(stoppedModel ? {
      checked: true,
      actual: [...new Set([...check.actual, stoppedModel])],
      unexpected: [...new Set([...check.unexpected, stoppedModel])],
      unauthorized: [...new Set([...check.unauthorized, stoppedModel])],
      mismatch: true,
    } : {}),
    action,
  };
  // A run stopped before its result event has no stats; the check stays on the result.
  if (result.stats) result.stats.routeCheck = routeCheck;
  result.routeCheck = routeCheck;
  if (!check.mismatch && !unauthorized) {
    return {
      mismatch: false,
      fail: false,
      stop: false,
      message: null,
    };
  }
  let message = unauthorized
    ? `Unauthorized model: the run used ${routeCheck.unauthorized.join(', ')} where the route requested ${route.model}; it was stopped and is not retried on another profile.`
    : `Route mismatch: the run used ${check.deviations.join(', ')} where the route requested ${route.model}${runGuard?.subagents?.model ? ` (sub-agents ${runGuard.subagents.model})` : ''}; an allowed deviation (${action}).`;
  if (action === 'fail' || (unauthorized && stopped?.reason !== 'model_unauthorized')) result.errors = [message, ...(result.errors ?? [])];
  return {
    mismatch: true,
    fail: action === 'fail' || unauthorized,
    stop: unauthorized,
    message,
  };
}

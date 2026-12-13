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
  let unavailable = availabilityRefusal(checked.provider);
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
 * Compare an attempt's reported models with its route and apply the policy's `observedModel` action.
 * The check is stored on the result's stats (`routeCheck`); a login violation the runner stopped the
 * run for is an error of the attempt.
 *
 * @param {object|null} result runner result
 * @param {object} route
 * @param {{subagents?: {model?: string}|null}|null} [runGuard]
 * @param {import('./model-routing.js').ModelRoutingPolicy} [policy]
 * @returns {{mismatch: boolean, fail: boolean, message: string|null}}
 */
export function checkAttemptRoute(result, route, runGuard = null, policy = readModelRouting()) {
  if (!result) {
    return {
      mismatch: false,
      fail: false,
      message: null,
    };
  }
  if (result.routeViolation) {
    result.errors = [result.routeViolation.message, ...(result.errors ?? [])];
  }
  let check = observedRouteCheck(route, result.stats?.observed ?? null, runGuard?.subagents ?? null);
  let action = check.mismatch ? policy.observedModel.onMismatch : null;
  if (result.stats) {
    result.stats.routeCheck = {
      ...check,
      action,
    };
  }
  if (!check.mismatch) {
    return {
      mismatch: false,
      fail: false,
      message: null,
    };
  }
  let message = `Route mismatch: the run used ${check.unexpected.join(', ')} where the route allows ${route.model}${runGuard?.subagents?.model ? ` (sub-agents ${runGuard.subagents.model})` : ''}.`;
  if (action === 'fail') result.errors = [message, ...(result.errors ?? [])];
  return {
    mismatch: true,
    fail: action === 'fail',
    message,
  };
}

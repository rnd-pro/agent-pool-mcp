/**
 * Execution route: the provider and the exact model one agent run uses, decided by the enabled-provider
 * policy (provider-policy.js) and then the model routing policy (model-routing.js). Every launch path
 * calls `resolveExecutionRoute` before any side effect and records the returned decision on its task,
 * schedule or step.
 *
 * @module agent-pool/runner/execution-route
 */

import { readProviderSettings, resolveProvider } from './provider-policy.js';
import { readModelRouting, routeModel } from './model-routing.js';

/**
 * @typedef {import('./model-routing.js').RouteDecision} RouteDecision
 *
 * @typedef {object} RouteRefusalRecord
 * @property {'provider'|'routing'} kind
 * @property {string} reason
 * @property {string} message
 * @property {string|null} provider
 * @property {string|null} [model]
 * @property {string|null} [tier]
 * @property {string} [stage]
 */

/**
 * @param {object} request
 * @param {string|null} [request.provider] requested provider; empty means the configured default
 * @param {string} [request.source] where the provider came from, for messages
 * @param {string|null} [request.stage]
 * @param {string|null} [request.role]
 * @param {string|null} [request.complexity]
 * @param {string|null} [request.model]
 * @param {object|null} [request.escalation]
 * @param {object|null} [request.authorization]
 * @param {object} [policies]
 * @param {ReturnType<typeof readProviderSettings>} [policies.providerSettings]
 * @param {ReturnType<typeof readModelRouting>} [policies.routing]
 * @returns {{ok: true, provider: string|null, model: string|null, routing: RouteDecision} | {ok: false, refusal: RouteRefusalRecord}}
 */
export function resolveExecutionRoute(request = {}, {
  providerSettings = readProviderSettings(),
  routing = readModelRouting(),
} = {}) {
  let decision = routeModel({
    ...request,
    provider: null,
    model: null,
  }, routing);
  if (decision.ok && decision.deterministic) {
    return {
      ok: true,
      provider: null,
      model: null,
      routing: decision,
    };
  }
  let provider = resolveProvider(request.provider, {
    source: request.source ?? 'provider',
    settings: providerSettings,
  });
  if (!provider.ok) {
    return {
      ok: false,
      refusal: {
        kind: 'provider',
        reason: provider.reason,
        message: provider.message,
        provider: provider.provider,
      },
    };
  }
  decision = routeModel({
    ...request,
    provider: provider.provider,
  }, routing);
  if (!decision.ok) {
    return {
      ok: false,
      refusal: {
        kind: 'routing',
        reason: decision.reason,
        message: decision.message,
        provider: decision.provider,
        model: decision.model,
        tier: decision.tier,
        stage: decision.stage,
      },
    };
  }
  return {
    ok: true,
    provider: provider.provider,
    model: decision.model,
    routing: decision,
  };
}

/**
 * MCP tool result for a refused route: a hard error, never a capacity wait. The structured refusal is
 * in `structuredContent.routing` (`refused: true`).
 *
 * @param {RouteRefusalRecord} refusal
 */
export function routeRefusalResult(refusal) {
  let record = {
    ...refusal,
  };
  delete record.ok;
  return {
    content: [
      {
        type: 'text',
        text: refusal.message,
      },
    ],
    isError: true,
    structuredContent: {
      routing: {
        refused: true,
        ...record,
      },
    },
  };
}

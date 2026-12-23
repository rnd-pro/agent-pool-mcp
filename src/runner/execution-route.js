/**
 * Execution route in Agent Pool: the mechanical check of a route before any side effect, on every
 * launch, retry and resume.
 *
 * The Portal's workflow gates resolve a route from the layered policy (portal
 * src/node/resource-policy/) and pass it as `route`; Agent Pool never re-resolves it. Agent Pool only
 * checks it against the same policy source (model-routing.js, provider-policy.js): enabled provider,
 * exact allowed model and its tier, tier ceiling and authorization, tool ceiling, run limits. A launch
 * that starts in Agent Pool itself (consult_peer, schedules, pipeline steps, a direct delegate, a group
 * profile) gets the global stage entry of the same source (`launchPathRoute`) and the same check.
 * Availability, quota and the login mode are part of host admission (host-admission.js).
 *
 * @module agent-pool/runner/execution-route
 */

import { readProviderSettings, resolveProvider } from './provider-policy.js';
import {
  MODEL_TIERS,
  approvalRank,
  exactModel,
  explicitModel,
  isApprovalMode,
  isModellessProvider,
  isTier,
  modelTierOf,
  readModelRouting,
  tierRank,
} from './model-routing.js';
import { loadConfig } from './config.js';
import { isModelDisabled, roleApproval } from './model-restrictions.js';

/**
 * @typedef {import('./model-routing.js').ModelRoutingPolicy} ModelRoutingPolicy
 * @typedef {import('./model-routing.js').RunLimit} RunLimit
 *
 * @typedef {object} ResolvedRoute
 * @property {boolean} deterministic
 * @property {string|null} provider
 * @property {string|null} model exact model id
 * @property {string|null} tier
 * @property {string} stage
 * @property {string|null} [role]
 * @property {string|null} [approvalRole] the role the Portal's board resolved for its stage run; the only role
 *   a `premiumRoles` approval applies to (`role` may name an agent a caller asked for)
 * @property {string|null} [projectId]
 * @property {string} [complexity]
 * @property {string} source policy | override | escalation | deterministic
 * @property {string} reason
 * @property {{maxTier: string, approvalMode: string}} [ceiling]
 * @property {RunLimit} [limits]
 * @property {{approvedBy: string, reason: string, decision?: string, source?: string}|null} [authorization]
 *   the approval the run used; `source` is card, role:<role> or stage:<stage>
 * @property {Record<string, string>} [sources] the policy layer each value came from
 * @property {'portal'|'agent-pool'} [resolvedBy]
 *
 * @typedef {object} RouteRefusalRecord
 * @property {'provider'|'routing'} kind
 * @property {string} reason
 * @property {string} message
 * @property {string|null} provider
 * @property {string|null} [model]
 * @property {string|null} [tier]
 * @property {string} [stage]
 *
 * @typedef {object} RoutePolicies
 * @property {ReturnType<typeof readProviderSettings>} [providerSettings]
 * @property {ModelRoutingPolicy} [routing]
 * @property {number} [hardLimitMax] the runner's hard cap in seconds
 */

/**
 * @param {RouteRefusalRecord['reason']} reason
 * @param {string} message
 * @param {object} details
 * @returns {{ok: false, refusal: RouteRefusalRecord}}
 */
function refuse(reason, message, { provider = null, model = null, tier = null, stage = null }) {
  return {
    ok: false,
    refusal: {
      kind: 'routing',
      reason,
      message: `❌ ${message} Nothing was started.`,
      provider,
      model,
      tier,
      stage,
    },
  };
}

function authorized(record) {
  return Boolean(String(record?.approvedBy ?? '').trim() && String(record?.reason ?? '').trim());
}

/**
 * The approval of a run above the approved tier: the card's record, else the standing approval of its role,
 * else of its stage. A standing approval on a checked route is read from the policy again, so a retry gets the
 * answer of the current policy.
 *
 * @param {Array<object|null|undefined>} records records given with the run
 * @param {ModelRoutingPolicy} routing
 * @param {{role: string|null, stage: string, model: string}} run
 * @returns {{approvedBy: string, reason: string, decision?: string, source: string}|null}
 */
function approvalOf(records, routing, run) {
  let card = records.find(record => authorized(record) && !/^(role|stage):/.test(String(record.source ?? '')));
  let role = card ? null : roleApproval(routing, run);
  let record = card ?? role ?? routing.premiumStages?.[run.stage];
  if (!authorized(record)) return null;
  let decision = String(record.decision ?? '').trim();
  return {
    approvedBy: String(record.approvedBy),
    reason: String(record.reason),
    ...(decision ? { decision } : {}),
    source: card ? 'card' : role ? `role:${run.role}` : `stage:${run.stage}`,
  };
}

/**
 * @param {ModelRoutingPolicy} routing
 * @param {string} stage
 * @returns {RunLimit}
 */
function stageLimit(routing, stage) {
  return routing.limits.stages[stage] ?? routing.limits.default;
}

/**
 * @param {ModelRoutingPolicy} routing
 * @param {string} stage
 * @returns {string}
 */
function stageToolCeiling(routing, stage) {
  return routing.toolCeilings.stages[stage] ?? routing.toolCeilings.default;
}

/**
 * The permission mode of a read-only audit: the highest its tool ceilings allow, instead of a plan or edit mode a
 * card or resource group asks for. Those modes refuse the builds, tests and browser checks a review runs; the run
 * guard and the Portal's checkout comparison keep the code under review unchanged.
 *
 * @param {Array<string|null|undefined>} routeCeilings tool ceilings of the resolved routes
 * @param {ModelRoutingPolicy} [routing]
 * @returns {import('./model-routing.js').ApprovalMode}
 */
export function auditApprovalMode(routeCeilings, routing = readModelRouting()) {
  let ceilings = [stageToolCeiling(routing, 'audit'), ...routeCeilings].filter(isApprovalMode);
  return ceilings.reduce((lowest, mode) => (approvalRank(mode) < approvalRank(lowest) ? mode : lowest), 'yolo');
}

/**
 * The route of a launch that starts in Agent Pool without a resolved route: the configured default
 * provider (or the named one), the global tier of the stage under maxTier, or the caller's explicit
 * model. No project, role, complexity or escalation layer: those are the Portal's.
 *
 * @param {object} request
 * @param {string|null} [request.provider]
 * @param {string|null} [request.model]
 * @param {string|null} [request.stage]
 * @param {string} [request.source] where the provider came from, for messages
 * @param {RoutePolicies} [policies]
 * @returns {{ok: true, route: ResolvedRoute} | {ok: false, refusal: RouteRefusalRecord}}
 */
export function launchPathRoute(request = {}, {
  providerSettings = readProviderSettings(),
  routing = readModelRouting(),
} = {}) {
  let stage = String(request.stage || 'delegate');
  if (routing.deterministic.includes(stage)) {
    return {
      ok: true,
      route: {
        deterministic: true,
        provider: null,
        model: null,
        tier: null,
        stage,
        source: 'deterministic',
        reason: `${stage} is a deterministic operation: no model runs.`,
        resolvedBy: 'agent-pool',
      },
    };
  }
  if (!routing.stages[stage]) {
    return refuse('unknown_stage', `Stage "${stage}" has no tier in the model routing policy.`, { stage });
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
        stage,
      },
    };
  }
  let explicit = explicitModel(request.model);
  let common = {
    deterministic: false,
    provider: provider.provider,
    stage,
    ceiling: {
      maxTier: routing.maxTier,
      approvalMode: stageToolCeiling(routing, stage),
    },
    limits: stageLimit(routing, stage),
    resolvedBy: /** @type {'agent-pool'} */ ('agent-pool'),
  };
  let providerSource = request.provider ? 'task' : 'global';
  if (isModellessProvider(provider.provider)) {
    return {
      ok: true,
      route: {
        ...common,
        model: explicit || null,
        tier: null,
        source: explicit ? 'override' : 'policy',
        reason: `${provider.provider} runs no model.`,
        sources: {
          provider: providerSource,
        },
      },
    };
  }
  if (explicit) {
    let model = exactModel(provider.provider, explicit, routing);
    let tier = modelTierOf(provider.provider, model, routing) ?? 'unclassified';
    return {
      ok: true,
      route: {
        ...common,
        model,
        tier,
        source: 'override',
        reason: `explicit model ${model}${model !== explicit ? ` (alias ${explicit})` : ''}: ${tier}`,
        sources: {
          provider: providerSource,
          model: 'task',
          tier: 'task',
        },
      },
    };
  }
  let rank = Math.min(tierRank(routing.stages[stage]), tierRank(routing.maxTier));
  let tier = MODEL_TIERS[rank];
  let model = routing.models[provider.provider]?.[tier] ?? null;
  if (!model) {
    return refuse('no_model_for_tier', `The model routing policy names no ${provider.provider} model for tier ${tier}; set modelRouting.models.${provider.provider}.${tier}.`, {
      provider: provider.provider,
      tier,
      stage,
    });
  }
  return {
    ok: true,
    route: {
      ...common,
      model,
      tier,
      source: 'policy',
      reason: `stage ${stage}: ${tier}`,
      sources: {
        provider: providerSource,
        model: 'global',
        tier: 'global',
      },
    },
  };
}

/**
 * Check a route mechanically against the policy source. Never picks another provider or model: a route
 * that does not pass is refused.
 *
 * @param {ResolvedRoute} route
 * @param {RoutePolicies & {approvalMode?: string|null, authorization?: object|null, approvalRole?: string|null, source?: string}} [options]
 * @returns {{ok: true, route: ResolvedRoute} | {ok: false, refusal: RouteRefusalRecord}}
 */
export function enforceRoute(route, {
  providerSettings = readProviderSettings(),
  routing = readModelRouting(),
  hardLimitMax = loadConfig().limits.hardTimeoutMax,
  approvalMode = null,
  authorization = null,
  approvalRole = null,
  source = 'route',
} = {}) {
  let stage = String(route?.stage || 'delegate');
  if (!route || typeof route !== 'object') {
    return refuse('invalid_route', 'The launch carries no route.', { stage });
  }
  // A resolution the Portal refused (escalation without a reason, an unknown stage) is refused here
  // with the Portal's reason, so every launch path reports refusals the same way.
  if (route.refused) {
    return {
      ok: false,
      refusal: {
        kind: 'routing',
        reason: String(route.reason || 'refused'),
        message: String(route.message || '❌ The route was refused. Nothing was started.'),
        provider: route.provider ?? null,
        model: route.model ?? null,
        tier: route.tier ?? null,
        stage,
      },
    };
  }
  if (route.deterministic || routing.deterministic.includes(stage)) {
    return refuse('deterministic_operation', `${stage} is a deterministic operation: run it without an agent.`, { stage });
  }
  if (!routing.stages[stage]) {
    return refuse('unknown_stage', `Stage "${stage}" has no tier in the model routing policy.`, { stage });
  }
  if (!String(route.provider ?? '').trim()) {
    return refuse('invalid_route', 'The route names no provider.', { stage });
  }
  let provider = resolveProvider(route.provider, {
    source,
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
        stage,
      },
    };
  }
  let details = {
    provider: provider.provider,
    model: route.model ?? null,
    tier: route.tier ?? null,
    stage,
  };
  if (stage === 'consult' && !routing.consultations.enabled) {
    return refuse('consultations_disabled', 'Consultations are disabled in the resource policy.', details);
  }

  let ceilingTier = route.ceiling?.maxTier;
  if (ceilingTier && (!isTier(ceilingTier) || tierRank(ceilingTier) > tierRank(routing.maxTier))) {
    return refuse('ceiling_exceeded', `The route's tier ceiling ${ceilingTier} is above the policy ceiling ${routing.maxTier}.`, details);
  }
  let maxTier = ceilingTier || routing.maxTier;
  let toolCeiling = stageToolCeiling(routing, stage);
  let routeTools = route.ceiling?.approvalMode;
  if (routeTools && (!isApprovalMode(routeTools) || approvalRank(routeTools) > approvalRank(toolCeiling))) {
    return refuse('ceiling_exceeded', `The route's tool ceiling ${routeTools} is above the policy ceiling ${toolCeiling} for ${stage}.`, details);
  }
  toolCeiling = routeTools || toolCeiling;
  if (approvalMode && isApprovalMode(approvalMode) && approvalRank(approvalMode) > approvalRank(toolCeiling)) {
    return refuse('tool_ceiling', `Permission mode ${approvalMode} is above the tool ceiling ${toolCeiling} of stage ${stage}.`, details);
  }
  let limits = route.limits ?? stageLimit(routing, stage);
  if (!Number.isInteger(limits.softSeconds) || !Number.isInteger(limits.hardSeconds)
    || limits.softSeconds > limits.hardSeconds || limits.hardSeconds > hardLimitMax) {
    return refuse('limit_exceeded', `Run limits ${limits.softSeconds}s/${limits.hardSeconds}s are invalid or above the hard cap ${hardLimitMax}s.`, details);
  }

  let checked = {
    ...route,
    provider: provider.provider,
    stage,
    ceiling: {
      maxTier,
      approvalMode: toolCeiling,
    },
    limits,
  };
  if (isModellessProvider(provider.provider)) {
    return {
      ok: true,
      route: checked,
    };
  }

  let model = String(route.model ?? '').trim();
  if (!model) {
    return refuse('no_model', 'The route names no exact model.', details);
  }
  if (exactModel(provider.provider, model, routing) !== model) {
    return refuse('not_exact_model', `"${model}" is an alias, not an exact model id.`, details);
  }
  if (isModelDisabled(model, routing)) {
    return refuse('model_disabled', `Model ${model} is disabled in the installation's model routing (disabledModels).`, details);
  }
  let classified = modelTierOf(provider.provider, model, routing);
  if (!classified && routing.strictProviders.includes(provider.provider)) {
    return refuse('unknown_model', `Model "${model}" has no known tier for provider ${provider.provider}; add it to modelRouting.modelTiers.`, details);
  }
  // One model may serve several tiers (Sonnet is planning and architecture); a premium-class model is
  // premium whatever tier it is listed under.
  let listedTiers = MODEL_TIERS.filter(tier => routing.models[provider.provider]?.[tier] === model);
  let fits = route.tier === classified || (classified !== 'premium' && listedTiers.includes(route.tier));
  if (route.tier && !fits && !(route.tier === 'unclassified' && !classified)) {
    return refuse('tier_mismatch', `Model ${model} is ${classified ?? 'unclassified'}, not ${route.tier} as the route says.`, details);
  }
  let tier = route.tier && fits ? route.tier : classified ?? 'unclassified';
  let role = route.approvalRole ?? approvalRole;
  let approval = null;
  let premium = tier === 'premium';
  if (premium || (isTier(tier) && tierRank(tier) > tierRank(maxTier))) {
    approval = approvalOf([route.authorization, authorization], routing, {
      role,
      stage,
      model,
    });
    let cause = premium && !routing.allowPremium
      ? 'is premium tier and allowPremium is off in the installation\'s model routing.'
      : `(${tier}) is above the approved tier ${maxTier} and no owner approval covers role ${role ?? route.role ?? 'none'}, stage ${stage}, model ${model}.`;
    if (!approval || (premium && !routing.allowPremium)) {
      return refuse('tier_guard', `Model ${model} ${cause} Agents cannot add an approval; if the owner has already decided this, report it as a missing setting.`, {
        ...details,
        tier,
      });
    }
  }
  return {
    ok: true,
    route: {
      ...checked,
      model,
      tier,
      authorization: approval,
      ...(role ? { approvalRole: role } : {}),
    },
  };
}

/**
 * The checked route of one launch attempt: the caller's resolved route, or for a launch that starts in
 * Agent Pool the global stage route, both through `enforceRoute`.
 *
 * @param {object} request
 * @param {ResolvedRoute|null} [request.route] resolved by the Portal
 * @param {string|null} [request.provider]
 * @param {string|null} [request.model]
 * @param {string|null} [request.stage]
 * @param {string|null} [request.approvalMode] permission mode the run asks for
 * @param {object|null} [request.authorization]
 * @param {string|null} [request.approvalRole] see `ResolvedRoute.approvalRole`
 * @param {string} [request.source]
 * @param {RoutePolicies} [policies]
 * @returns {{ok: true, provider: string|null, model: string|null, routing: ResolvedRoute} | {ok: false, refusal: RouteRefusalRecord}}
 */
export function resolveExecutionRoute(request = {}, policies = {}) {
  let resolved = {
    providerSettings: policies.providerSettings ?? readProviderSettings(),
    routing: policies.routing ?? readModelRouting(),
    ...(policies.hardLimitMax ? { hardLimitMax: policies.hardLimitMax } : {}),
  };
  let candidate = request.route ? { ok: true, route: request.route } : launchPathRoute(request, resolved);
  if (!candidate.ok) return candidate;
  if (candidate.route.deterministic && !request.route) {
    return {
      ok: true,
      provider: null,
      model: null,
      routing: candidate.route,
    };
  }
  let checked = enforceRoute(candidate.route, {
    ...resolved,
    approvalMode: request.approvalMode ?? null,
    authorization: request.authorization ?? null,
    approvalRole: request.approvalRole ?? null,
    source: request.source ?? 'route',
  });
  if (!checked.ok) return checked;
  return {
    ok: true,
    provider: checked.route.provider,
    model: checked.route.model,
    routing: checked.route,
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

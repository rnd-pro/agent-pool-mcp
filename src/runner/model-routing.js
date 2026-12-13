/**
 * Model routing policy: the one place that decides which exact model an agent run uses, from the
 * run's stage, role and complexity, with an explicit override, controlled escalation and a tier
 * guard. Every path that starts a model asks it (board stages through delegate, delegate itself,
 * groups and their fallback profiles, consult_peer, schedules, pipeline steps and the Portal's
 * direct adapters), so a run never reaches a CLI default model.
 *
 * Tiers, cheapest first: routine, planning, architecture, premium. A stage (or a role) names its
 * tier, complexity moves it by one step (never into premium), `models[provider][tier]` names the
 * exact model. The guard refuses any model above `maxTier` without an authorization record
 * ({approvedBy, reason}), and a premium model (Opus class) also needs `allowPremium: true` in the
 * installation config. Deterministic operations (`deterministic` stages) get no model at all.
 *
 * The policy also governs inside a Claude Code run (claude-run-guard.js): `nativeSubagents` (tier, limit and
 * admission of Claude Code's own sub-agents) and `orchestrateOnlyStages` (stages that may not execute).
 *
 * Source, merged over the built-in policy: AGENT_POOL_MODEL_ROUTING (JSON, tests and headless
 * hosts), else the Portal config (agent-portal.json) `agentPortal.modelRouting`.
 *
 * @module agent-pool/runner/model-routing
 */

import { readPortalConfig } from '../runtime/paths.js';

export const MODEL_TIERS = Object.freeze(['routine', 'planning', 'architecture', 'premium']);

/**
 * @typedef {'routine'|'planning'|'architecture'|'premium'} ModelTier
 *
 * @typedef {object} ModelRoutingPolicy
 * @property {ModelTier} maxTier highest tier allowed without an authorization record
 * @property {boolean} allowPremium whether a premium model may run at all (still needs authorization)
 * @property {Record<string, Partial<Record<ModelTier, string>>>} models exact model per provider and tier
 * @property {Record<string, ModelTier>} stages tier of each stage
 * @property {Record<string, ModelTier>} roles tier of a role (agent slug), over its stage's tier
 * @property {Record<string, number>} complexity tier steps added by a complexity level
 * @property {string[]} deterministic stages that never run a model
 * @property {string[]} strictProviders providers whose models must have a known tier
 * @property {Record<string, ModelTier>} modelTiers extra exact model -> tier classifications
 * @property {NativeSubagentPolicy} nativeSubagents Claude Code's own sub-agents inside a run (claude-run-guard.js)
 * @property {string[]} orchestrateOnlyStages stages that plan and delegate and may not execute
 *
 * @typedef {object} NativeSubagentPolicy
 * @property {ModelTier} tier tier of every native sub-agent, never above maxTier
 * @property {number} maxConcurrent sub-agents running at once in one run
 * @property {boolean} admission refuse new sub-agents while the host is constrained
 */

/**
 * The built-in policy. Tier models follow the owner-approved matrix (MODEL_MATRIX): routine Haiku,
 * planning and architecture Sonnet; Opus is premium and excluded unless authorized.
 *
 * @returns {ModelRoutingPolicy}
 */
export function builtInModelRouting() {
  return {
    maxTier: 'architecture',
    allowPremium: false,
    models: {
      claude: {
        routine: 'claude-haiku-5-5',
        planning: 'claude-sonnet-5-5',
        architecture: 'claude-sonnet-5-5',
        premium: 'claude-opus-5-5',
      },
      codex: {
        routine: 'gpt-6-luna',
        planning: 'gpt-6.2-sol',
        architecture: 'gpt-6.2-sol',
        premium: 'gpt-6.2-astra',
      },
      antigravity: {
        routine: 'gemini-4-neon-low',
        planning: 'gemini-4-neon-medium',
        architecture: 'gemini-4-neon-high',
      },
    },
    stages: {
      context: 'routine',
      scope: 'planning',
      orchestrate: 'planning',
      execute: 'planning',
      audit: 'planning',
      publish: 'routine',
      consult: 'architecture',
      delegate: 'planning',
      chat: 'planning',
      schedule: 'routine',
      pipeline: 'routine',
    },
    roles: {
      'release-manager': 'routine',
    },
    complexity: {
      low: -1,
      normal: 0,
      high: 1,
    },
    deterministic: [
      'classify',
      'close',
      'await_human',
      'admission',
      'reconcile',
      'commit',
      'merge',
    ],
    strictProviders: [
      'claude',
    ],
    modelTiers: {},
    nativeSubagents: {
      tier: 'routine',
      maxConcurrent: 2,
      admission: true,
    },
    orchestrateOnlyStages: [
      'orchestrate',
      'scope',
    ],
  };
}

/** Model names whose tier is premium whatever the provider. */
const PREMIUM_PATTERNS = [
  /opus/i,
  /astra/i,
];

/** Family patterns of the strict providers, for ids that are not in the tier table. */
const FAMILY_TIERS = {
  claude: [
    [/haiku/i, 'routine'],
    [/sonnet/i, 'planning'],
  ],
};

/** Claude Code aliases, resolved to the exact model of their tier. */
const CLAUDE_ALIASES = {
  haiku: 'routine',
  sonnet: 'planning',
  opus: 'premium',
};

/** Values that mean "no explicit model". */
const NO_MODEL = new Set(['', 'default', 'auto']);

const MODELLESS_PROVIDERS = new Set(['mock']);

function isTier(value) {
  return MODEL_TIERS.includes(value);
}

function tierRank(tier) {
  return MODEL_TIERS.indexOf(tier);
}

function objectOrEmpty(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function tierMap(value) {
  return Object.fromEntries(Object.entries(objectOrEmpty(value)).filter(([, tier]) => isTier(tier)));
}

/**
 * @param {ModelRoutingPolicy} base
 * @param {object} override
 * @returns {ModelRoutingPolicy}
 */
export function mergeModelRouting(base, override = {}) {
  let next = objectOrEmpty(override);
  let models = {
    ...base.models,
  };
  for (let [provider, byTier] of Object.entries(objectOrEmpty(next.models))) {
    models[provider] = {
      ...models[provider],
      ...Object.fromEntries(Object.entries(objectOrEmpty(byTier)).filter(([tier, model]) => isTier(tier) && typeof model === 'string' && model.trim())),
    };
  }
  let complexity = {
    ...base.complexity,
  };
  let maxTier = isTier(next.maxTier) && next.maxTier !== 'premium' ? next.maxTier : base.maxTier;
  let native = objectOrEmpty(next.nativeSubagents);
  let maxConcurrent = Number(native.maxConcurrent);
  for (let [level, steps] of Object.entries(objectOrEmpty(next.complexity))) {
    if (Number.isInteger(steps)) complexity[level] = steps;
  }
  return {
    maxTier,
    allowPremium: typeof next.allowPremium === 'boolean' ? next.allowPremium : base.allowPremium,
    models,
    stages: {
      ...base.stages,
      ...tierMap(next.stages),
    },
    roles: {
      ...base.roles,
      ...tierMap(next.roles),
    },
    complexity,
    deterministic: Array.isArray(next.deterministic) ? next.deterministic.map(String) : base.deterministic,
    strictProviders: Array.isArray(next.strictProviders) ? next.strictProviders.map(String) : base.strictProviders,
    modelTiers: {
      ...base.modelTiers,
      ...tierMap(next.modelTiers),
    },
    nativeSubagents: {
      tier: isTier(native.tier) && tierRank(native.tier) <= tierRank(maxTier) ? native.tier : base.nativeSubagents.tier,
      maxConcurrent: Number.isInteger(maxConcurrent) && maxConcurrent > 0 ? maxConcurrent : base.nativeSubagents.maxConcurrent,
      admission: typeof native.admission === 'boolean' ? native.admission : base.nativeSubagents.admission,
    },
    orchestrateOnlyStages: Array.isArray(next.orchestrateOnlyStages) ? next.orchestrateOnlyStages.map(String) : base.orchestrateOnlyStages,
  };
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {ModelRoutingPolicy}
 */
export function readModelRouting(env = process.env) {
  let override = {};
  if (env.AGENT_POOL_MODEL_ROUTING) {
    try {
      override = JSON.parse(env.AGENT_POOL_MODEL_ROUTING);
    } catch {
      override = {};
    }
  } else {
    override = readPortalConfig(env)?.agentPortal?.modelRouting ?? {};
  }
  return mergeModelRouting(builtInModelRouting(), override);
}

/**
 * The tier of an exact model id, or null when it cannot be classified.
 *
 * @param {string} provider
 * @param {string} model
 * @param {ModelRoutingPolicy} policy
 * @returns {ModelTier|null}
 */
export function modelTierOf(provider, model, policy) {
  if (policy.modelTiers[model]) return policy.modelTiers[model];
  if (PREMIUM_PATTERNS.some(pattern => pattern.test(model))) return 'premium';
  let byTier = policy.models[provider] ?? {};
  let listed = MODEL_TIERS.find(tier => byTier[tier] === model);
  if (listed) return listed;
  return FAMILY_TIERS[provider]?.find(([pattern]) => pattern.test(model))?.[1] ?? null;
}

/**
 * @param {string} provider
 * @param {string} model
 * @param {ModelRoutingPolicy} policy
 * @returns {string}
 */
function exactModel(provider, model, policy) {
  let aliasTier = provider === 'claude' ? CLAUDE_ALIASES[model.toLowerCase()] : null;
  return aliasTier ? policy.models.claude?.[aliasTier] ?? model : model;
}

/**
 * @param {string} stage
 * @param {ModelRoutingPolicy} [policy]
 * @returns {boolean}
 */
export function isDeterministicOperation(stage, policy = readModelRouting()) {
  return policy.deterministic.includes(String(stage ?? ''));
}

/**
 * @typedef {object} RouteRequest
 * @property {string|null} [provider] the provider the run uses (already checked by the provider policy)
 * @property {string|null} [stage] board action or launch path: orchestrate, execute, audit, consult, schedule, ...
 * @property {string|null} [role] agent slug
 * @property {string|null} [complexity] low | normal | high
 * @property {string|null} [model] explicit model (override); default/auto mean none
 * @property {{tier?: string, steps?: number, reason?: string}|null} [escalation]
 * @property {{approvedBy?: string, reason?: string}|null} [authorization]
 *
 * @typedef {object} RouteDecision
 * @property {true} ok
 * @property {boolean} deterministic
 * @property {string|null} provider
 * @property {string|null} model exact model id, null only for deterministic operations and mock
 * @property {ModelTier|'unclassified'|null} tier
 * @property {string} stage
 * @property {string|null} role
 * @property {string} complexity
 * @property {'policy'|'override'|'escalation'|'deterministic'} source
 * @property {string} reason
 *
 * @typedef {object} RouteRefusal
 * @property {false} ok
 * @property {'tier_guard'|'unknown_model'|'no_model_for_tier'|'unknown_stage'|'escalation_without_reason'} reason
 * @property {string} message
 * @property {string|null} provider
 * @property {string|null} model
 * @property {string|null} tier
 * @property {string} stage
 */

/**
 * @param {RouteRefusal['reason']} reason
 * @param {string} message
 * @param {object} details
 * @returns {RouteRefusal}
 */
function refuse(reason, message, { provider = null, model = null, tier = null, stage }) {
  return {
    ok: false,
    reason,
    message: `❌ ${message} Nothing was started.`,
    provider,
    model,
    tier,
    stage,
  };
}

/**
 * Route one run to an exact model.
 *
 * @param {RouteRequest} request
 * @param {ModelRoutingPolicy} [policy]
 * @returns {RouteDecision|RouteRefusal}
 */
export function routeModel(request = {}, policy = readModelRouting()) {
  let stage = String(request.stage || 'delegate');
  let role = request.role ? String(request.role) : null;
  let provider = request.provider ? String(request.provider) : null;
  let complexity = String(request.complexity || 'normal');
  let explicit = String(request.model ?? '').trim();
  if (NO_MODEL.has(explicit.toLowerCase())) explicit = '';

  if (policy.deterministic.includes(stage)) {
    return {
      ok: true,
      deterministic: true,
      provider: null,
      model: null,
      tier: null,
      stage,
      role,
      complexity,
      source: 'deterministic',
      reason: `${stage} is a deterministic operation: no model runs.`,
    };
  }
  if (!policy.stages[stage]) {
    return refuse('unknown_stage', `Stage "${stage}" has no tier in the model routing policy.`, { provider, stage });
  }
  if (provider && MODELLESS_PROVIDERS.has(provider)) {
    return {
      ok: true,
      deterministic: false,
      provider,
      model: explicit || null,
      tier: null,
      stage,
      role,
      complexity,
      source: explicit ? 'override' : 'policy',
      reason: `${provider} runs no model.`,
    };
  }

  let roleTier = role ? policy.roles[role] : null;
  let baseTier = roleTier ?? policy.stages[stage];
  let reasons = [roleTier ? `role ${role}: ${roleTier}` : `stage ${stage}: ${baseTier}`];
  let steps = Number.isInteger(policy.complexity[complexity]) ? policy.complexity[complexity] : 0;
  if (!(complexity in policy.complexity)) reasons.push(`unknown complexity "${complexity}" counted as normal`);
  // A tier the policy derives stays within routine..maxTier: premium is never a policy default.
  let ceiling = tierRank(policy.maxTier);
  let rank = Math.min(Math.max(tierRank(baseTier) + steps, 0), ceiling);
  if (steps) reasons.push(`complexity ${complexity}: ${MODEL_TIERS[rank]}`);
  if (tierRank(baseTier) + steps > ceiling) reasons.push(`capped at maxTier ${policy.maxTier}`);
  let source = 'policy';

  let escalation = request.escalation;
  if (escalation && (escalation.tier || escalation.steps)) {
    let why = String(escalation.reason ?? '').trim();
    if (!why) {
      return refuse('escalation_without_reason', 'A model escalation needs a recorded reason.', { provider, stage });
    }
    // A named tier may go above maxTier (the guard then asks for an authorization); steps stop at maxTier.
    let target = isTier(escalation.tier)
      ? tierRank(escalation.tier)
      : Math.min(rank + Math.max(0, Math.floor(Number(escalation.steps) || 0)), ceiling);
    if (target > rank) {
      reasons.push(`escalated ${MODEL_TIERS[rank]} -> ${MODEL_TIERS[target]}: ${why}`);
      rank = target;
      source = 'escalation';
    }
  }

  let tier = MODEL_TIERS[rank];
  let model;
  if (explicit) {
    model = provider ? exactModel(provider, explicit, policy) : explicit;
    let classified = modelTierOf(provider ?? '', model, policy);
    if (!classified && policy.strictProviders.includes(provider ?? '')) {
      return refuse('unknown_model', `Model "${model}" has no known tier for provider ${provider}; add it to modelRouting.modelTiers.`, { provider, model, stage });
    }
    tier = classified ?? 'unclassified';
    source = 'override';
    reasons.push(`explicit model ${model}${model !== explicit ? ` (alias ${explicit})` : ''}: ${tier}`);
  } else {
    model = provider ? policy.models[provider]?.[tier] ?? null : null;
    if (!model) {
      return refuse('no_model_for_tier', `The model routing policy names no ${provider ?? 'provider'} model for tier ${tier}; set modelRouting.models.${provider}.${tier}.`, { provider, tier, stage });
    }
  }

  let authorization = request.authorization;
  let authorized = Boolean(String(authorization?.approvedBy ?? '').trim() && String(authorization?.reason ?? '').trim());
  if (tier === 'premium' && !(policy.allowPremium && authorized)) {
    return refuse('tier_guard', `Model ${model} is premium tier: it needs allowPremium in the installation's model routing and an authorization record (approvedBy, reason) on the task.`, { provider, model, tier, stage });
  }
  if (isTier(tier) && tierRank(tier) > ceiling && !authorized) {
    return refuse('tier_guard', `Model ${model} (${tier}) is above the approved tier ${policy.maxTier}; it needs an authorization record (approvedBy, reason).`, { provider, model, tier, stage });
  }
  if (authorized && isTier(tier) && tierRank(tier) > ceiling) {
    reasons.push(`authorized by ${authorization.approvedBy}: ${authorization.reason}`);
  }

  return {
    ok: true,
    deterministic: false,
    provider,
    model,
    tier,
    stage,
    role,
    complexity,
    source,
    reason: reasons.join('; '),
  };
}

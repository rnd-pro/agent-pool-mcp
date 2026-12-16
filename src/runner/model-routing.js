/**
 * Resource policy source: the one schema and reader of the installation's provider and model policy
 * (`agentPortal.modelRouting` in agent-portal.json, edited in the Portal's resource editor). Agent Pool
 * reads it fail-closed to enforce a route at launch (execution-route.js), to pick the route of a launch
 * that starts in Agent Pool itself (consult_peer, schedules, pipeline steps, a direct delegate), and to
 * govern native sub-agents (claude-run-guard.js). The layered resolution (global, project, role,
 * stage, task, complexity, escalation, explicit overrides) belongs to the Portal's workflow gates
 * (portal src/node/resource-policy/), which pass Agent Pool the resolved route.
 *
 * Tiers, cheapest first: routine, planning, architecture, premium. `models[provider][tier]` names the
 * exact model of a tier. `maxTier` is the ceiling without an authorization record ({approvedBy,
 * reason}); a premium model (Opus class) also needs `allowPremium: true`. Deterministic operations
 * (`deterministic` stages) run no model.
 *
 * Source, merged over the built-in policy: AGENT_POOL_MODEL_ROUTING (JSON, tests and headless
 * hosts), else the Portal config (agent-portal.json) `agentPortal.modelRouting`. Read on every call, so
 * an edit applies to the next launch.
 *
 * @module agent-pool/runner/model-routing
 */

import { readPortalConfig } from '../runtime/paths.js';
import { builtInConsultations, mergeConsultations, projectConsultations } from './consultation-modes.js';
import { builtInModelRestrictions, mergeModelRestrictions } from './model-restrictions.js';
import { builtInDelegationLimits, builtInNativeSubagents, delegationLayer, mergeDelegationLimits, mergeNativeSubagents, objectOrEmpty } from './delegation-limits.js';
import { builtInReasoningEffort, mergeReasoningEffort } from './reasoning-effort.js';

export const MODEL_TIERS = Object.freeze(['routine', 'planning', 'architecture', 'premium']);

/** Tool ceilings, narrowest first: the Claude Code permission mode a run may use at most. */
export const APPROVAL_MODES = Object.freeze(['plan', 'auto_edit', 'yolo']);

export const OBSERVED_MODEL_ACTIONS = Object.freeze(['alert', 'fail']);
export const OBSERVED_MODEL_DEVIATIONS = Object.freeze(['lower_tier', 'none']);

/**
 * @typedef {'routine'|'planning'|'architecture'|'premium'} ModelTier
 * @typedef {'plan'|'auto_edit'|'yolo'} ApprovalMode
 *
 * @typedef {object} RunLimit
 * @property {number} softSeconds inactivity timeout of a run
 * @property {number} hardSeconds hard cap of a run
 *
 * @typedef {object} LayerOverrides exact model pins, over the tiers
 * @property {Record<string, string>} stages
 * @property {Record<string, string>} roles
 *
 * @typedef {object} ProjectLayer settings of one project, inside the global ceilings
 * @property {string|null} provider
 * @property {ModelTier|null} maxTier lowers the global ceiling, never raises it
 * @property {ApprovalMode|null} approvalMode lowers the global tool ceiling
 * @property {Record<string, ModelTier>} stages
 * @property {Record<string, ModelTier>} roles
 * @property {LayerOverrides} overrides
 * @property {{default: RunLimit|null, stages: Record<string, RunLimit>}} limits
 * @property {object} delegation delegation limits, each only lowering the global one (delegation-limits.js)
 * @property {ReturnType<typeof projectConsultations>} consultations consultation modes, only narrowing the global ones
 *
 * @typedef {ModelRoutingFields & import('./model-restrictions.js').ModelRestrictions & import('./reasoning-effort.js').ReasoningEffortPolicy} ModelRoutingPolicy
 * @typedef {object} ModelRoutingFields
 * @property {ModelTier} maxTier highest tier allowed without an authorization record
 * @property {boolean} allowPremium whether a premium model may run at all (still needs authorization)
 * @property {Record<string, Partial<Record<ModelTier, string>>>} models exact model per provider and tier
 * @property {Record<string, ModelTier>} stages default tier of each stage
 * @property {Record<string, ModelTier>} roles tier of a role (agent slug), over its stage's default tier
 * @property {Record<string, number>} complexity tier steps added by a complexity level
 * @property {string[]} deterministic stages that never run a model
 * @property {string[]} strictProviders providers whose models must have a known tier
 * @property {Record<string, ModelTier>} modelTiers extra exact model -> tier classifications
 * @property {import('./delegation-limits.js').NativeSubagentPolicy} nativeSubagents Claude Code's own sub-agents in a run
 * @property {string[]} orchestrateOnlyStages stages that plan and delegate and may not execute
 * @property {string[]} readOnlyStages stages whose runs may not edit: edit and MCP write tools are refused,
 *   the shell stays (tests and checks run); the Portal checks the worktree is unchanged after the run.
 *   Empty by default; independent audits always run read-only.
 * @property {LayerOverrides} overrides explicit exact model pins per stage and role
 * @property {{default: ApprovalMode, stages: Record<string, ApprovalMode>}} toolCeilings
 * @property {{default: RunLimit, stages: Record<string, RunLimit>}} limits run time limits
 * @property {{maxSteps: number}} escalation tier steps a rework may add, never above maxTier
 * @property {import('./consultation-modes.js').ConsultationPolicy} consultations whether consult_peer may run
 *   (its tier is stages.consult), its modes and the resources they read (consultation-modes.js)
 * @property {import('./delegation-limits.js').DelegationLimits} delegation limits of delegated work
 * @property {{onMismatch: 'alert'|'fail', deviations: 'lower_tier'|'none', allowedModels: string[]}} observedModel
 *   a run on another model than its route: an unauthorized model (above the route's tier, premium, unknown)
 *   stops the run at once; an allowed deviation (`deviations`: a known model at or below the route's tier,
 *   or `none`; plus `allowedModels`) is recorded with requested and actual model and takes `onMismatch`
 * @property {Record<string, {mode: 'subscription'|'any', allowOverage: boolean}>} auth required login per provider
 * @property {Record<string, ProjectLayer>} projects project layers by project id
 */

/**
 * The built-in policy. Tier models follow the owner-approved matrix (MODEL_MATRIX): routine Haiku,
 * planning and architecture Sonnet; Opus is premium and excluded unless authorized. Run limits are the
 * runner's defaults (600 s inactivity, 20 min hard cap).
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
    nativeSubagents: builtInNativeSubagents(),
    orchestrateOnlyStages: [
      'orchestrate',
      'scope',
    ],
    readOnlyStages: [],
    overrides: {
      stages: {},
      roles: {},
    },
    toolCeilings: {
      default: 'yolo',
      stages: {},
    },
    limits: {
      default: {
        softSeconds: 600,
        hardSeconds: 1200,
      },
      stages: {},
    },
    ...builtInReasoningEffort(),
    escalation: {
      maxSteps: 1,
    },
    consultations: builtInConsultations(),
    delegation: builtInDelegationLimits(),
    observedModel: {
      onMismatch: 'alert',
      deviations: 'lower_tier',
      allowedModels: [],
    },
    auth: {
      claude: {
        mode: 'subscription',
        allowOverage: false,
      },
    },
    ...builtInModelRestrictions(),
    projects: {},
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

/**
 * @param {unknown} model
 * @returns {string} the explicit model, or '' when the value means "no explicit model"
 */
export function explicitModel(model) {
  let value = String(model ?? '').trim();
  return NO_MODEL.has(value.toLowerCase()) ? '' : value;
}

/**
 * @param {string|null|undefined} provider
 * @returns {boolean} true for a provider that runs no model (tests)
 */
export function isModellessProvider(provider) {
  return MODELLESS_PROVIDERS.has(String(provider ?? ''));
}

export function isTier(value) {
  return MODEL_TIERS.includes(value);
}

function tierMap(value) {
  return Object.fromEntries(Object.entries(objectOrEmpty(value)).filter(([, tier]) => isTier(tier)));
}

/**
 * @param {unknown} value
 * @returns {value is ApprovalMode}
 */
export function isApprovalMode(value) {
  return APPROVAL_MODES.includes(/** @type {ApprovalMode} */ (value));
}

/**
 * @param {string} mode
 * @returns {number}
 */
export function approvalRank(mode) {
  return APPROVAL_MODES.indexOf(/** @type {ApprovalMode} */ (mode));
}

/**
 * @param {string} tier
 * @returns {number}
 */
export function tierRank(tier) {
  return MODEL_TIERS.indexOf(/** @type {ModelTier} */ (tier));
}

function modelPins(value) {
  return Object.fromEntries(Object.entries(objectOrEmpty(value))
    .filter(([key, model]) => key && typeof model === 'string' && model.trim())
    .map(([key, model]) => [key, model.trim()]));
}

function layerOverrides(value) {
  let next = objectOrEmpty(value);
  return {
    stages: modelPins(next.stages),
    roles: modelPins(next.roles),
  };
}

function approvalMap(value) {
  return Object.fromEntries(Object.entries(objectOrEmpty(value)).filter(([, mode]) => isApprovalMode(mode)));
}

/**
 * @param {unknown} value
 * @returns {RunLimit|null}
 */
function runLimit(value) {
  let next = objectOrEmpty(value);
  let soft = Number(next.softSeconds);
  let hard = Number(next.hardSeconds);
  if (!Number.isInteger(soft) || !Number.isInteger(hard) || soft < 60 || hard < soft) return null;
  return {
    softSeconds: soft,
    hardSeconds: hard,
  };
}

function runLimitMap(value) {
  return Object.fromEntries(Object.entries(objectOrEmpty(value))
    .map(([stage, limit]) => [stage, runLimit(limit)])
    .filter(([, limit]) => limit));
}

function projectLayer(value) {
  let next = objectOrEmpty(value);
  let limits = objectOrEmpty(next.limits);
  return {
    provider: typeof next.provider === 'string' && next.provider.trim() ? next.provider.trim().toLowerCase() : null,
    maxTier: isTier(next.maxTier) && next.maxTier !== 'premium' ? next.maxTier : null,
    approvalMode: isApprovalMode(next.approvalMode) ? next.approvalMode : null,
    stages: tierMap(next.stages),
    roles: tierMap(next.roles),
    overrides: layerOverrides(next.overrides),
    limits: {
      default: runLimit(limits.default),
      stages: runLimitMap(limits.stages),
    },
    delegation: delegationLayer(next.delegation),
    consultations: projectConsultations(next.consultations),
  };
}

/**
 * Merge an installation policy over a base policy. Invalid entries are dropped, never trusted: an
 * unknown tier, a premium maxTier, a limit below one minute or a hard cap below its soft limit.
 *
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
  for (let [level, steps] of Object.entries(objectOrEmpty(next.complexity))) {
    if (Number.isInteger(steps)) complexity[level] = steps;
  }
  let overrides = layerOverrides(next.overrides);
  let toolCeilings = objectOrEmpty(next.toolCeilings);
  let limits = objectOrEmpty(next.limits);
  let escalationSteps = Number(objectOrEmpty(next.escalation).maxSteps);
  let observed = objectOrEmpty(next.observedModel);
  let onMismatch = observed.onMismatch;
  let auth = {
    ...base.auth,
  };
  for (let [provider, entry] of Object.entries(objectOrEmpty(next.auth))) {
    let value = objectOrEmpty(entry);
    auth[provider] = {
      mode: value.mode === 'any' ? 'any' : 'subscription',
      allowOverage: value.allowOverage === true,
    };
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
    nativeSubagents: mergeNativeSubagents(base.nativeSubagents, next.nativeSubagents, tier => isTier(tier) && tierRank(tier) <= tierRank(maxTier)),
    orchestrateOnlyStages: Array.isArray(next.orchestrateOnlyStages) ? next.orchestrateOnlyStages.map(String) : base.orchestrateOnlyStages,
    readOnlyStages: Array.isArray(next.readOnlyStages) ? next.readOnlyStages.map(String) : base.readOnlyStages,
    overrides: {
      stages: {
        ...base.overrides.stages,
        ...overrides.stages,
      },
      roles: {
        ...base.overrides.roles,
        ...overrides.roles,
      },
    },
    toolCeilings: {
      default: isApprovalMode(toolCeilings.default) ? toolCeilings.default : base.toolCeilings.default,
      stages: {
        ...base.toolCeilings.stages,
        ...approvalMap(toolCeilings.stages),
      },
    },
    limits: {
      default: runLimit(limits.default) ?? base.limits.default,
      stages: {
        ...base.limits.stages,
        ...runLimitMap(limits.stages),
      },
    },
    ...mergeReasoningEffort(base, next),
    escalation: {
      maxSteps: Number.isInteger(escalationSteps) && escalationSteps >= 0 ? escalationSteps : base.escalation.maxSteps,
    },
    consultations: mergeConsultations(base.consultations, next.consultations),
    delegation: mergeDelegationLimits(base.delegation, next.delegation),
    observedModel: {
      onMismatch: OBSERVED_MODEL_ACTIONS.includes(onMismatch) ? onMismatch : base.observedModel.onMismatch,
      deviations: OBSERVED_MODEL_DEVIATIONS.includes(observed.deviations) ? observed.deviations : base.observedModel.deviations,
      allowedModels: Array.isArray(observed.allowedModels)
        ? observed.allowedModels.filter(model => typeof model === 'string' && model.trim() && !PREMIUM_PATTERNS.some(pattern => pattern.test(model)))
        : base.observedModel.allowedModels,
    },
    auth,
    ...mergeModelRestrictions(base, next),
    projects: {
      ...base.projects,
      ...Object.fromEntries(Object.entries(objectOrEmpty(next.projects)).map(([id, layer]) => [id, projectLayer(layer)])),
    },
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
 * The exact model id of an explicit model: a Claude Code alias (haiku, sonnet, opus) becomes its tier's model.
 *
 * @param {string} provider
 * @param {string} model
 * @param {ModelRoutingPolicy} policy
 * @returns {string}
 */
export function exactModel(provider, model, policy) {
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

/**
 * Delegation limits of the resource policy: `modelRouting.delegation`, and per project
 * `projects[id].delegation`, which may only lower a global limit. They bound how deep, wide, long and
 * expensive delegated work may grow, how many consultations one run may ask for, and which complexity
 * levels skip the planning turn. The Portal's workflow gates and Agent Pool enforce them at the
 * boundaries named in DELEGATION_ENFORCEMENT; a limit that can only be checked before a launch, not
 * stopped during a run, says so.
 *
 * @module agent-pool/runner/delegation-limits
 */

/**
 * @typedef {object} DelegationLimits
 * @property {number} maxDepth nesting of delegated work under one root (decomposed cards, child chats)
 * @property {number} maxChildren delegated descendants under one root
 * @property {number} maxRuns runs charged under one root card
 * @property {number} maxRetries automatic re-engagements of an escalated card before it must be decided
 * @property {number} maxConsultations consultations one initiating run may ask for
 * @property {number|null} maxSpendUsd API-equivalent cost under one root or one initiator; null: unlimited
 * @property {string[]} skipPlanning complexity levels whose cards skip the planning turn
 */

/** @type {readonly (keyof DelegationLimits)[]} */
export const DELEGATION_LIMIT_KEYS = Object.freeze([
  'maxDepth',
  'maxChildren',
  'maxRuns',
  'maxRetries',
  'maxConsultations',
  'maxSpendUsd',
]);

/**
 * Where each limit is applied. `enforced`: a launch or admission over the limit is refused.
 * `launch_only`: refused before a launch from recorded values; a running run is not stopped, so its own
 * spend is measured, not prevented.
 */
export const DELEGATION_ENFORCEMENT = Object.freeze({
  maxDepth: {
    enforcement: 'enforced',
    at: 'board admission (decomposition depth under a root card) and Portal delegation (child chat chain)',
  },
  maxChildren: {
    enforcement: 'enforced',
    at: 'board admission (cards under a root) and Portal delegation (child chats under a root chat)',
  },
  maxRuns: {
    enforcement: 'enforced',
    at: 'board admission (runs under a root card)',
  },
  maxRetries: {
    enforcement: 'enforced',
    at: 'board re-engagement of an escalated card',
  },
  maxConsultations: {
    enforcement: 'enforced',
    at: 'consult_peer, per initiating task',
  },
  maxSpendUsd: {
    enforcement: 'launch_only',
    at: 'board admission per root card and consult_peer per initiator, from recorded API-equivalent cost',
  },
});

/**
 * @returns {DelegationLimits}
 */
export function builtInDelegationLimits() {
  return {
    maxDepth: 6,
    maxChildren: 64,
    maxRuns: 128,
    maxRetries: 3,
    maxConsultations: 3,
    maxSpendUsd: null,
    skipPlanning: [
      'low',
    ],
  };
}

/**
 * Claude Code's own sub-agents inside a run (claude-run-guard.js). A native sub-agent keeps its parent's
 * hub connection, guard, load admission and accounting, but runs on the forced sub-agent model and
 * without a role of its own. Work that needs its own role, a higher tier or more sub-agents than a run
 * may start goes to a managed Claude Code child through the Portal.
 *
 * @typedef {object} NativeSubagentPolicy
 * @property {string} tier tier of every native sub-agent, never above maxTier
 * @property {number} maxConcurrent sub-agents running at once in one run
 * @property {boolean} admission refuse new sub-agents while the host is constrained
 * @property {number} maxPerRun sub-agents one run may start in total
 * @property {string[]} types sub-agent types that run natively; any other type is work for a managed child
 */

/**
 * @returns {NativeSubagentPolicy}
 */
export function builtInNativeSubagents() {
  return {
    tier: 'routine',
    maxConcurrent: 2,
    admission: true,
    maxPerRun: 8,
    types: [
      'Explore',
      'Plan',
      'general-purpose',
    ],
  };
}

/**
 * @param {NativeSubagentPolicy} base
 * @param {unknown} override
 * @param {(tier: unknown) => boolean} tierAllowed whether a tier is within the policy's ceiling
 * @returns {NativeSubagentPolicy}
 */
export function mergeNativeSubagents(base, override, tierAllowed) {
  let next = objectOrEmpty(override);
  let positive = (value, fallback) => (Number.isInteger(Number(value)) && Number(value) > 0 ? Number(value) : fallback);
  return {
    tier: tierAllowed(next.tier) ? /** @type {string} */ (next.tier) : base.tier,
    maxConcurrent: positive(next.maxConcurrent, base.maxConcurrent),
    admission: typeof next.admission === 'boolean' ? next.admission : base.admission,
    maxPerRun: positive(next.maxPerRun, base.maxPerRun),
    types: levelList(next.types) ?? base.types,
  };
}

/**
 * @param {unknown} value
 * @returns {object} the value when it is a plain object, else {}
 */
export function objectOrEmpty(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

/**
 * @param {string} key
 * @param {unknown} value
 * @returns {number|undefined} a valid value of the limit, else undefined
 */
function limitValue(key, value) {
  let number = Number(value);
  if (value === null || value === '' || !Number.isFinite(number)) return undefined;
  if (key === 'maxSpendUsd') return number > 0 ? number : undefined;
  return Number.isInteger(number) && number >= (key === 'maxRetries' ? 0 : 1) ? number : undefined;
}

function levelList(value) {
  return Array.isArray(value) ? [...new Set(value.map(item => String(item ?? '').trim()).filter(Boolean))] : undefined;
}

/**
 * The valid entries of a delegation layer; invalid ones are dropped.
 *
 * @param {unknown} value
 * @returns {Partial<DelegationLimits>}
 */
export function delegationLayer(value) {
  let next = objectOrEmpty(value);
  let layer = {};
  for (let key of DELEGATION_LIMIT_KEYS) {
    let limit = limitValue(key, next[key]);
    if (limit !== undefined) layer[key] = limit;
  }
  let skipPlanning = levelList(next.skipPlanning);
  if (skipPlanning) layer.skipPlanning = skipPlanning;
  return layer;
}

/**
 * @param {DelegationLimits} base
 * @param {unknown} override
 * @returns {DelegationLimits}
 */
export function mergeDelegationLimits(base, override) {
  return {
    ...base,
    ...delegationLayer(override),
  };
}

/**
 * The limits of a project: the global limits, each lowered by the project layer, never raised. A
 * project may name its own planning skip levels.
 *
 * @param {{delegation: DelegationLimits, projects?: Record<string, {delegation?: Partial<DelegationLimits>}>}} policy
 * @param {string|null} [projectId]
 * @returns {{limits: DelegationLimits, sources: Record<string, 'global'|'project'>}}
 */
export function effectiveDelegationLimits(policy, projectId = null) {
  let limits = {
    ...policy.delegation,
  };
  let sources = Object.fromEntries([...DELEGATION_LIMIT_KEYS, 'skipPlanning'].map(key => [key, 'global']));
  let project = projectId ? objectOrEmpty(policy.projects?.[projectId]?.delegation) : {};
  for (let key of DELEGATION_LIMIT_KEYS) {
    let value = project[key];
    if (value === undefined) continue;
    let current = limits[key];
    if (current === null || current === undefined || value < current) {
      limits[key] = value;
      sources[key] = 'project';
    }
  }
  if (Array.isArray(project.skipPlanning)) {
    limits.skipPlanning = project.skipPlanning;
    sources.skipPlanning = 'project';
  }
  return {
    limits,
    sources,
  };
}

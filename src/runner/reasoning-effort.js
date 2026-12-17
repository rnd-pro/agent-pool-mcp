/**
 * The standing reasoning effort of the model routing policy (`reasoningEffort: { default, stages }`): the
 * Claude Code effort of a stage and the ceiling of any requested one. Unset (the built-in policy) leaves
 * effort to the request.
 *
 * @module agent-pool/runner/reasoning-effort
 */

import { objectOrEmpty } from './delegation-limits.js';

/** Claude Code reasoning effort levels (`claude --effort`), lowest first. */
export const CLAUDE_REASONING_EFFORTS = Object.freeze(['low', 'medium', 'high', 'xhigh', 'max']);

/**
 * @typedef {'low'|'medium'|'high'|'xhigh'|'max'} ReasoningEffort
 * @typedef {object} ReasoningEffortSetting
 * @property {ReasoningEffort|null} default
 * @property {Record<string, ReasoningEffort>} stages
 * @typedef {object} ReasoningEffortPolicy
 * @property {ReasoningEffortSetting} reasoningEffort
 */

/**
 * @param {unknown} value
 * @returns {value is ReasoningEffort}
 */
export function isReasoningEffort(value) {
  return CLAUDE_REASONING_EFFORTS.includes(/** @type {ReasoningEffort} */ (value));
}

/**
 * @returns {ReasoningEffortPolicy}
 */
export function builtInReasoningEffort() {
  return {
    reasoningEffort: {
      default: null,
      stages: {},
    },
  };
}

/**
 * Merge an installation setting over a base one, dropping unknown levels.
 *
 * @param {ReasoningEffortPolicy} base
 * @param {{reasoningEffort?: unknown}} override
 * @returns {ReasoningEffortPolicy}
 */
export function mergeReasoningEffort(base, override) {
  let next = objectOrEmpty(override.reasoningEffort);
  let stages = Object.entries(objectOrEmpty(next.stages)).filter(([, effort]) => isReasoningEffort(effort));
  return {
    reasoningEffort: {
      default: isReasoningEffort(next.default) ? next.default : base.reasoningEffort.default,
      stages: {
        ...base.reasoningEffort.stages,
        ...Object.fromEntries(stages),
      },
    },
  };
}

/**
 * @param {Partial<ReasoningEffortPolicy>} policy
 * @param {string|null} stage
 * @returns {ReasoningEffort|null} the standing effort of a stage, null when the policy sets none
 */
export function standingEffort(policy, stage) {
  return policy.reasoningEffort?.stages[stage] ?? policy.reasoningEffort?.default ?? null;
}

/**
 * The effort a Claude Code launch gets. The standing effort applies when the launch asks for none, and caps
 * what it asks for: a lower request is kept.
 *
 * @param {string|null|undefined} requested
 * @param {string|null|undefined} standing
 * @returns {{effort: ReasoningEffort|null, lowered: string|null}} `lowered` says what the cap changed
 */
export function boundedEffort(requested, standing) {
  let asked = isReasoningEffort(requested) ? requested : null;
  if (!isReasoningEffort(standing)) {
    return {
      effort: asked,
      lowered: null,
    };
  }
  let above = Boolean(asked) && CLAUDE_REASONING_EFFORTS.indexOf(asked) > CLAUDE_REASONING_EFFORTS.indexOf(standing);
  return {
    effort: asked && !above ? asked : standing,
    lowered: above ? `Requested reasoning effort ${asked} lowered to ${standing}, the standing effort of modelRouting.reasoningEffort.` : null,
  };
}

/**
 * Where the requested reasoning effort of a route comes from.
 * @param {object} args delegate_task arguments
 * @param {{reasoningEffort?: string|null, profile?: object|null}} route
 * @param {object|null} resourceGroup
 * @param {{reasoningEffort?: string|null, reasoningEffortSource?: string|null}|null} [portalRoute] the route the
 *   Portal resolved; it names the source of its own effort
 * @returns {string} task, profile, group, or the Portal's own source
 */
export function reasoningEffortSource(args, route, resourceGroup, portalRoute = null) {
  if (args.reasoningEffort ?? args.reasoning_effort) return 'task';
  if (portalRoute?.reasoningEffort) return portalRoute.reasoningEffortSource ?? 'group';
  let ownEffort = profile => profile?.reasoningEffort ?? profile?.reasoning_effort ?? null;
  let bound = ownEffort(route.profile) || (resourceGroup?.profiles ?? []).some(profile => profile?.provider === route.provider
    && (profile.model ?? null) === (route.model ?? null) && ownEffort(profile));
  return bound ? 'profile' : 'group';
}

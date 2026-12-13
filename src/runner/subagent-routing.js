/**
 * Native sub-agent or managed child: the decision the run guard applies to each Agent call of a Claude
 * Code run. A native sub-agent keeps its parent's hub connection, guard, load admission and accounting,
 * but runs on the forced sub-agent model and has no role of its own. A call that needs another role, a
 * higher tier, or more sub-agents than the run may start is refused with a pointer to a managed Claude
 * Code child through the Portal, which gets its own role, Team Memory context, route and accounting.
 *
 * @module agent-pool/runner/subagent-routing
 */

import fs from 'node:fs';
import path from 'node:path';

/** Claude Code's model aliases of the Agent tool, by policy tier. */
const ALIAS_TIERS = {
  haiku: 'routine',
  sonnet: 'planning',
  opus: 'premium',
};

const TIER_ORDER = [
  'routine',
  'planning',
  'architecture',
  'premium',
];

export const MANAGED_CHILD_HINT = 'Delegate it through the Portal as a managed Claude Code child: the workflow_board decompose action for board work, or create_chat with parentChatId and the role, then resume_chat.';

/**
 * @typedef {object} SubagentRoute
 * @property {'native'|'managed'} route
 * @property {string|null} reason why the call needs a managed child: `no_native_model`, `role` or `tier`
 * @property {string} type the requested sub-agent type
 */

/**
 * @param {{subagent_type?: string, model?: string}|undefined} input the Agent call's input
 * @param {{tier: string, types?: string[]}|null} subagents the run guard's sub-agent policy
 * @returns {SubagentRoute}
 */
export function routeSubagentCall(input, subagents) {
  let type = String(input?.subagent_type ?? '').trim() || 'general-purpose';
  if (!subagents) {
    return {
      route: 'managed',
      reason: 'no_native_model',
      type,
    };
  }
  if (Array.isArray(subagents.types) && !subagents.types.includes(type)) {
    return {
      route: 'managed',
      reason: 'role',
      type,
    };
  }
  let requestedTier = ALIAS_TIERS[String(input?.model ?? '').trim().toLowerCase()] ?? null;
  if (requestedTier && TIER_ORDER.indexOf(requestedTier) > TIER_ORDER.indexOf(subagents.tier)) {
    return {
      route: 'managed',
      reason: 'tier',
      type,
    };
  }
  return {
    route: 'native',
    reason: null,
    type,
  };
}

/**
 * The refusal text of a call that needs a managed child.
 *
 * @param {SubagentRoute} decision
 * @param {{tier?: string}|null} subagents
 * @returns {string}
 */
export function managedChildReason(decision, subagents) {
  let cause = {
    no_native_model: 'This run has no native sub-agent model.',
    role: `The ${decision.type} sub-agent needs a role of its own, which a native sub-agent does not get.`,
    tier: `The work asks for a higher model tier than native sub-agents run on (${subagents?.tier ?? 'none'}).`,
  }[decision.reason] ?? 'A native sub-agent cannot keep this run\'s guarantees.';
  return `${cause} ${MANAGED_CHILD_HINT}`;
}

/**
 * Claim one of the run's sub-agent slots. A slot is a directory, so parallel hook processes never claim
 * the same one.
 *
 * @param {string|null|undefined} slotDir the run's slot directory
 * @param {number} maxPerRun
 * @returns {{claimed: boolean, used: number}}
 */
export function claimSubagentSlot(slotDir, maxPerRun) {
  if (!slotDir || !Number.isInteger(maxPerRun) || maxPerRun < 1) {
    return {
      claimed: true,
      used: 0,
    };
  }
  for (let slot = 1; slot <= maxPerRun; slot++) {
    try {
      fs.mkdirSync(path.join(slotDir, `slot-${slot}`));
      return {
        claimed: true,
        used: slot,
      };
    } catch (error) {
      if (error?.code !== 'EEXIST') {
        return {
          claimed: false,
          used: slot - 1,
        };
      }
    }
  }
  return {
    claimed: false,
    used: maxPerRun,
  };
}

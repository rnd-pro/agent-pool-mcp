import { readPortalConfig } from '../runtime/paths.js';
import { resolveExecutionRoute } from '../runner/execution-route.js';
import { approvalRank, explicitModel, readModelRouting } from '../runner/model-routing.js';
import { boundedEffort, standingEffort } from '../runner/reasoning-effort.js';
import { getGroup, getGroupNextProfile, resolveGroupRole } from './groups.js';

/**
 * Pick once, before the Portal resolves its project route or a direct call resolves its global route.
 * A group's generic defaults never substitute for an unconfigured consultation role.
 * @returns {{provider: string, model: string, binding: object}|null}
 */
export function consultationTarget() {
  let name = readPortalConfig()?.agentPortal?.activeResourceGroup;
  if (!name || name === 'none') return null;
  let cwd = process.cwd();
  let group = getGroup(cwd, name);
  let role = group?.roles?.consult;
  if (!role) return null;
  let choices = Array.isArray(role.profiles) && role.profiles.length ? role.profiles : [role];
  let profiles = choices.filter(profile => profile?.provider && explicitModel(profile.model));
  if (!profiles.length) return null;
  let resolved = resolveGroupRole(group, 'consult');
  let { provider, model, profile } = getGroupNextProfile(cwd, name + '/consult', { ...resolved, profiles });
  let effort = profile?.reasoningEffort ?? profile?.reasoning_effort ?? resolved.reasoningEffort;
  let binding = {
    resourceGroup: name,
    groupLimit: resolved.max_agents,
    groupTimeout: resolved.timeout,
    groupApprovalMode: resolved.approval_mode,
  };
  if (['codex', 'claude'].includes(provider) && effort && effort !== 'default') {
    binding.reasoningEffort = effort;
    binding.reasoningEffortSource = 'group ' + name;
  }
  return { provider, model, binding };
}

/**
 * A route from the Portal already carries the selected profile and project ceilings. Rechecking a
 * reading mode must keep that exact selection, including the round-robin position.
 * @param {object} args
 * @param {string} approvalMode
 * @returns {ReturnType<typeof resolveExecutionRoute>}
 */
export function resolveConsultationRoute(args, approvalMode) {
  let supplied = args.route && typeof args.route === 'object' ? { ...args.route, stage: 'consult' } : null;
  let target = supplied || args.provider || explicitModel(args.model) ? null : consultationTarget();
  let checked = resolveExecutionRoute({
    source: 'consult_peer',
    route: supplied,
    provider: target?.provider ?? args.provider,
    stage: 'consult',
    model: target?.model ?? args.model,
    approvalMode,
    authorization: args.model_authorization ?? null,
  });
  if (!checked.ok) return checked;
  let routing = { ...checked.routing, ...target?.binding };
  let refusal = (reason, message) => ({
    ok: false,
    refusal: { kind: 'routing', provider: checked.provider, stage: 'consult', reason, message },
  });
  // The consultation grant restricts each tool invocation, including reads. A general read-only
  // sandbox alone cannot enforce an advisory turn with no tools or a particular set of resources.
  if (!['claude', 'codex', 'mock'].includes(checked.provider)) {
    return refusal('consultation_guard_unavailable', 'This provider cannot enforce the consultation tool grant.');
  }
  if (!routing.resourceGroup) return checked;
  if (routing.groupApprovalMode && approvalRank(approvalMode) > approvalRank(routing.groupApprovalMode)) {
    return refusal('tool_ceiling', 'The consultation needs more tool access than its resource group permits.');
  }
  if (checked.provider === 'claude' && routing.reasoningEffort) {
    let standing = standingEffort(readModelRouting(), 'consult');
    let { effort, lowered } = boundedEffort(routing.reasoningEffort, standing);
    if (lowered) routing.requestedReasoningEffort = routing.reasoningEffort;
    routing.reasoningEffort = effort;
  }
  return { ...checked, routing };
}

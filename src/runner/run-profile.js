/**
 * The permission mode and the allowed tools a run gets from its call and its resource group. Agent Pool applies
 * them at launch; the Agent Portal reads the same ones to derive the run's tool record before the launch.
 *
 * @module agent-pool/runner/run-profile
 */

import { auditApprovalMode } from './execution-route.js';

const APPROVAL_MODES = new Set(['yolo', 'auto_edit', 'plan']);
const POLICY_APPROVAL_MODES = Object.freeze({
  'read-only': 'plan',
  'read-write': 'auto_edit',
  admin: 'yolo',
});

/**
 * @param {unknown} value
 * @returns {import('./model-routing.js').ApprovalMode|null}
 */
export function normalizeApprovalMode(value) {
  let normalized = typeof value === 'string' ? value.trim() : '';
  return APPROVAL_MODES.has(normalized) ? /** @type {any} */ (normalized) : null;
}

function resourceGroupApprovalMode(resourceGroup) {
  return normalizeApprovalMode(resourceGroup?.approval_mode ?? resourceGroup?.approvalMode)
    ?? normalizeApprovalMode(POLICY_APPROVAL_MODES[resourceGroup?.policy]);
}

/**
 * The permission mode of a delegate_task run.
 *
 * @param {object} args delegate_task arguments
 * @param {object} run
 * @param {boolean} run.audit a read-only audit (isAuditGuard)
 * @param {string|null} run.toolMode the mode of the called tool: `plan` for delegate_task_readonly, else the default
 * @param {object|null} run.resourceGroup the group resolved for its role
 * @returns {import('./model-routing.js').ApprovalMode}
 */
export function runApprovalMode(args, { audit, toolMode, resourceGroup }) {
  if (audit) {
    return auditApprovalMode([args.route, ...(args.resource_group_routes ?? []).map(entry => entry?.route)]
      .map(route => route?.ceiling?.approvalMode));
  }
  let forced = normalizeApprovalMode(toolMode);
  return normalizeApprovalMode(args.approval_mode)
    ?? (forced === 'plan' ? forced : null)
    ?? resourceGroupApprovalMode(resourceGroup)
    ?? forced
    ?? 'yolo';
}

/**
 * @param {unknown} value a list or a comma-separated text
 * @returns {string[]}
 */
export function normalizeStringList(value) {
  if (typeof value === 'string') return normalizeStringList(value.split(','));
  return Array.isArray(value) ? value.map(item => typeof item === 'string' ? item.trim() : '').filter(Boolean) : [];
}

/**
 * @param {...unknown} values
 * @returns {string[]}
 */
export function mergeStringLists(...values) {
  return [...new Set(values.flatMap(normalizeStringList))];
}

/**
 * The allowed tools a resource group names for the runs of one provider: the group's own list and those of its
 * profiles on that provider.
 *
 * @param {object|null} resourceGroup the group resolved for its role
 * @param {string} provider
 * @returns {string[]}
 */
export function groupToolList(resourceGroup, provider) {
  let profiles = Array.isArray(resourceGroup?.profiles) ? resourceGroup.profiles : [];
  return mergeStringLists(
    resourceGroup?.allowedTools,
    resourceGroup?.allowed_tools,
    ...profiles.filter(profile => (profile?.provider ?? resourceGroup?.provider) === provider)
      .flatMap(profile => [profile?.allowedTools, profile?.allowed_tools]),
  );
}

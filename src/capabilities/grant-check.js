/**
 * The server-side check of an invocation against the caller's grant (grant.js), before the route is
 * resolved or anything dispatched, and the grant facts kept in invocation records.
 *
 * The scope (project, workflow, step) comes from the grant; the caller may only choose a resource and a
 * quality inside it, and the grant's resources and cost class become run-layer ceilings, so resolution can
 * only narrow them further.
 *
 * @module agent-pool/capabilities/grant-check
 */
import { availableModes, requiredMode } from '../isolation/isolation-modes.js';
import { capabilityError } from './contract.js';

/** Run-layer settings an agent may pass at invocation; everything else stays with the policy. */
export const AGENT_RUN_SETTINGS = Object.freeze([
  'resource',
  'quality',
]);

/** @typedef {import('./grant.js').CapabilityGrant} CapabilityGrant */

function refusal(reason, message, grant) {
  return capabilityError('permission_denied', message, {
    reason,
    grant: grant?.fingerprint ?? null,
  });
}

/**
 * The server-side check of one invocation against the caller's grant; null when it may proceed.
 *
 * @param {object} request
 * @param {string} request.capability
 * @param {CapabilityGrant|null} request.grant the grant the server holds for the caller, null without one
 * @param {string|null} [request.projectId]
 * @param {string|null} [request.workflowId]
 * @param {string|null} [request.stepId]
 * @param {Record<string, unknown>|null} [request.run]
 * @param {string[]} [request.rejectedArguments] arguments the door does not accept (a claimed grant, task or scope)
 * @returns {object|null} a capability error
 */
export function grantRefusal({ capability, grant, projectId = null, workflowId = null, stepId = null, run = null, rejectedArguments = [] }) {
  if (rejectedArguments.length) {
    return refusal('forged_arguments', `Arguments outside the tool contract (${rejectedArguments.join(', ')}); a grant comes only from the task's intake.`, grant);
  }
  if (!grant) return refusal('no_grant', 'The caller holds no verified capability grant (no task secret, or the task was started without one).', null);
  let asked = {
    projectId,
    workflowId,
    stepId,
  };
  let scopeMismatch = Object.keys(asked).filter(name => (asked[name] ?? null) !== grant[name]);
  if (scopeMismatch.length) return refusal('grant_scope_mismatch', `The request names another ${scopeMismatch.join(', ')} than its grant.`, grant);
  if (!Object.hasOwn(grant.capabilities, capability)) {
    let denied = grant.denied.find(item => item.capability === capability);
    return refusal('not_granted', denied ? `${capability} was denied at intake: ${denied.message}` : `${capability} is not in this task's grant.`, grant);
  }
  let extra = Object.keys(run ?? {}).filter(key => !AGENT_RUN_SETTINGS.includes(key));
  if (extra.length) return refusal('run_layer_not_permitted', `Run settings ${extra.join(', ')} stay with the policy; a caller may choose ${AGENT_RUN_SETTINGS.join(' and ')} only.`, grant);
  return null;
}

/**
 * The run layer of a granted invocation: the caller's choice plus the grant as ceilings.
 *
 * @param {CapabilityGrant} grant
 * @param {string} capability
 * @param {Record<string, any>|null} run
 * @returns {Record<string, any>}
 */
export function grantedRunLayer(grant, capability, run) {
  let entry = grant.capabilities[capability];
  return {
    ...(run ?? {}),
    allow: [...entry.resources],
    maxCost: entry.maxCost,
  };
}

/**
 * Compact grant facts for records and previews (no schema bodies); with a capability, how the grant
 * treats it (source, selected resource and isolation, or the denial).
 *
 * @param {CapabilityGrant|null} grant
 * @param {string|null} [capability]
 */
export function grantSummary(grant, capability = null) {
  if (!grant) return null;
  let entry = capability ? grant.capabilities[capability] ?? null : null;
  let denial = capability && !entry ? grant.denied.find(item => item.capability === capability) ?? null : null;
  return {
    fingerprint: grant.fingerprint,
    role: grant.role ?? null,
    requested: grant.requested ?? [],
    capabilities: Object.keys(grant.capabilities),
    denied: grant.denied.map(item => item.capability),
    readOnly: grant.readOnly,
    parentFingerprint: grant.parentFingerprint,
    ...(capability ? {
      capability: entry ? {
        granted: true,
        source: entry.source,
        resource: entry.resource ?? entry.resources[0] ?? null,
        isolation: entry.isolation ?? null,
      } : {
        granted: false,
        source: denial?.source ?? null,
        code: denial?.code ?? null,
        message: denial?.message ?? null,
      },
    } : {}),
  };
}

/**
 * The isolation a run of each resource would get, from its operation profile in the host resources policy:
 * the required mode and whether this host provides it (a grant preview; each run records its own decision).
 *
 * @param {import('../operations/profiles.js').HostResourcesPolicy} hostPolicy
 * @returns {import('./grant.js').IsolationOf}
 */
export function resourceIsolation(hostPolicy) {
  let modes = availableModes();
  return (resource) => {
    if (!resource) return null;
    let profile = hostPolicy.profiles[resource.operationProfile];
    let required = requiredMode({
      configured: profile?.isolation,
      test: Boolean(profile?.test),
    }).mode;
    let available = modes[required]?.available === true;
    return {
      profile: resource.operationProfile,
      required,
      effective: available ? required : null,
      blocked: available ? null : `${required}_unavailable`,
    };
  };
}

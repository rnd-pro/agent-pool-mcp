/**
 * Capability grants (capability-grant/v1): the capabilities one task may invoke, resolved once at intake
 * beside its role, skills and context, and enforced on the server before every dispatch.
 *
 * - Intake: a capability is granted when a layer that applies to the task names it (global, project, the
 *   task's workflow defaults or step) or the intake caller asks for it, and its route resolves for the
 *   task's role with the shared resolver (resolve.js). A capability no layer names is not granted: the
 *   catalog alone never reaches an agent. A read-only task gets read capabilities only, and a delegated
 *   task never gets more than the task that delegated it.
 * - Carriage: the grant sits in the task scope (task-scope/v1 `capabilities`), which the per-task secret
 *   binds on the server; the agent holds only the secret and never the grant.
 * - Enforcement: `grantRefusal` runs before the route is resolved. The scope (project, workflow, step)
 *   comes from the grant, the caller may only choose a resource and a quality inside it, and the grant's
 *   resources and cost class become run-layer ceilings, so resolution can only narrow them further.
 *
 * @module agent-pool/capabilities/grant
 */
import { capabilityError, contractOf, costRank, sha256Of } from './contract.js';
import { resolveCapabilityRoute } from './resolve.js';

export const CAPABILITY_GRANT_SCHEMA = 'capability-grant/v1';

/** Run-layer settings an agent may pass at invocation; everything else stays with the policy. */
export const AGENT_RUN_SETTINGS = Object.freeze([
  'resource',
  'quality',
]);

/**
 * @typedef {object} GrantEntry
 * @property {'read'|'write'} effect
 * @property {string[]} resources resources the route may use, primary first
 * @property {'free'|'subscription'|'paid'} maxCost
 * @property {{resource: string, model: string|null, layer: string}|null} pin
 * @property {string} source the layer that named the capability, or `request`
 */

/**
 * @typedef {object} CapabilityGrant
 * @property {'capability-grant/v1'} schema
 * @property {string|null} projectId
 * @property {string|null} workflowId
 * @property {string|null} stepId
 * @property {string|null} role
 * @property {boolean} readOnly
 * @property {Record<string, GrantEntry>} capabilities
 * @property {Array<{capability: string, code: string, message: string}>} denied
 * @property {string|null} parentFingerprint
 * @property {string} fingerprint
 */

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function textOrNull(value) {
  return typeof value === 'string' && value ? value : null;
}

/**
 * Capabilities the layers of a task name, with the most specific naming layer; `*` sets ceilings only.
 *
 * @param {import('./policy.js').CapabilityPolicy} policy
 * @param {{projectId?: string|null, workflowId?: string|null, stepId?: string|null}} context
 * @param {string[]} requested
 * @returns {Map<string, string>}
 */
function namedCapabilities(policy, { projectId = null, workflowId = null, stepId = null }, requested) {
  let workflow = workflowId ? policy.workflows[workflowId] : null;
  let layers = [
    [
      'global',
      policy.global,
    ],
    [
      'project',
      projectId ? policy.projects[projectId] : null,
    ],
    [
      'workflow',
      workflow?.defaults,
    ],
    [
      'step',
      workflow && stepId ? workflow.steps[stepId] : null,
    ],
  ];
  let named = new Map();
  for (let [layer, entries] of layers) {
    for (let capability of Object.keys(entries ?? {})) {
      if (capability !== '*') named.set(capability, layer);
    }
  }
  for (let capability of requested) {
    if (!named.has(capability)) named.set(capability, 'request');
  }
  return named;
}

function withFingerprint(grant) {
  return {
    ...grant,
    fingerprint: sha256Of(grant).slice(0, 16),
  };
}

/**
 * Resolve the grant of one task at intake. Availability is not part of a grant: a resource that is down
 * now may serve later, and the invocation checks availability again before dispatch.
 *
 * @param {object} input
 * @param {import('./policy.js').CapabilityPolicy} input.policy
 * @param {string|null} [input.projectId]
 * @param {string|null} [input.workflowId]
 * @param {string|null} [input.stepId]
 * @param {string|null} [input.role]
 * @param {string[]} [input.requested] capabilities the intake caller asks for
 * @param {boolean} [input.readOnly]
 * @param {CapabilityGrant|null} [input.parent] the grant of the delegating task
 * @returns {CapabilityGrant}
 */
export function resolveCapabilityGrant({ policy, projectId = null, workflowId = null, stepId = null, role = null, requested = [], readOnly = false, parent = null }) {
  /** @type {Record<string, GrantEntry>} */
  let capabilities = {};
  let denied = [];
  let deny = (capability, code, message) => denied.push({
    capability,
    code,
    message,
  });
  let named = namedCapabilities(policy, {
    projectId,
    workflowId,
    stepId,
  }, requested.filter(item => typeof item === 'string'));
  for (let [capability, source] of named) {
    let contract = contractOf(capability, policy.contracts);
    if (!contract) {
      deny(capability, 'unknown_capability', `No contract names ${capability}.`);
      continue;
    }
    if (readOnly && contract.effect === 'write') {
      deny(capability, 'permission_denied', `A read-only task may not invoke the write capability ${capability}.`);
      continue;
    }
    let route = resolveCapabilityRoute({
      capability,
      projectId,
      workflowId,
      stepId,
      consumer: {
        role,
      },
    }, policy);
    if (!route.ok) {
      deny(capability, route.refusal.code, route.refusal.message);
      continue;
    }
    let resources = route.candidates.filter(candidate => candidate.accepted).map(candidate => candidate.resource);
    let maxCost = route.ceilings.maxCost;
    let inherited = parent ? parent.capabilities?.[capability] ?? null : undefined;
    if (inherited === null) {
      deny(capability, 'permission_denied', `The delegating task holds no grant for ${capability}.`);
      continue;
    }
    if (inherited) {
      resources = resources.filter(id => inherited.resources.includes(id));
      if (costRank(inherited.maxCost) < costRank(maxCost)) maxCost = inherited.maxCost;
      if (!resources.length) {
        deny(capability, 'permission_denied', `None of the resources for ${capability} is in the delegating task's grant.`);
        continue;
      }
    }
    capabilities[capability] = {
      effect: contract.effect,
      resources,
      maxCost,
      pin: route.pin,
      source,
    };
  }
  return withFingerprint({
    schema: CAPABILITY_GRANT_SCHEMA,
    projectId,
    workflowId,
    stepId,
    role,
    readOnly: readOnly === true,
    capabilities,
    denied,
    parentFingerprint: parent?.fingerprint ?? null,
  });
}

/**
 * A grant from untrusted input (the secret store, a tool argument), or null. A read-only holder keeps
 * its read capabilities only.
 *
 * @param {unknown} value
 * @param {{readOnly?: boolean}} [options]
 * @returns {CapabilityGrant|null}
 */
export function capabilityGrantOf(value, { readOnly = false } = {}) {
  let grant = /** @type {any} */ (value);
  if (!isObject(grant) || grant.schema !== CAPABILITY_GRANT_SCHEMA || typeof grant.fingerprint !== 'string') return null;
  let onlyRead = readOnly || grant.readOnly === true;
  /** @type {Record<string, GrantEntry>} */
  let capabilities = {};
  for (let [capability, entry] of Object.entries(isObject(grant.capabilities) ? grant.capabilities : {})) {
    if (!isObject(entry) || !Array.isArray(entry.resources)) continue;
    let effect = entry.effect === 'read' ? 'read' : 'write';
    if (onlyRead && effect === 'write') continue;
    capabilities[capability] = {
      effect,
      resources: entry.resources.filter(id => typeof id === 'string' && id),
      maxCost: costRank(entry.maxCost) >= 0 ? entry.maxCost : 'free',
      pin: isObject(entry.pin) ? {
        resource: String(entry.pin.resource ?? ''),
        model: textOrNull(entry.pin.model),
        layer: String(entry.pin.layer ?? ''),
      } : null,
      source: String(entry.source ?? ''),
    };
  }
  return {
    schema: CAPABILITY_GRANT_SCHEMA,
    projectId: textOrNull(grant.projectId),
    workflowId: textOrNull(grant.workflowId),
    stepId: textOrNull(grant.stepId),
    role: textOrNull(grant.role),
    readOnly: onlyRead,
    capabilities,
    denied: Array.isArray(grant.denied) ? grant.denied.filter(isObject) : [],
    parentFingerprint: textOrNull(grant.parentFingerprint),
    fingerprint: grant.fingerprint,
  };
}

function refusal(reason, message, grant) {
  return capabilityError('permission_denied', message, {
    reason,
    grant: grant?.fingerprint ?? null,
  });
}

/**
 * The server-side check of one invocation against the caller's grant, before anything is resolved or
 * dispatched; null when it may proceed.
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
 * Compact grant facts for records and previews (no schema bodies).
 *
 * @param {CapabilityGrant|null} grant
 */
export function grantSummary(grant) {
  if (!grant) return null;
  return {
    fingerprint: grant.fingerprint,
    capabilities: Object.keys(grant.capabilities),
    denied: grant.denied.map(item => item.capability),
    readOnly: grant.readOnly,
    parentFingerprint: grant.parentFingerprint,
  };
}

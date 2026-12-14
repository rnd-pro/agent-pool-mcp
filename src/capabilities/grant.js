/**
 * Capability grants (capability-grant/v1): the capabilities one task may invoke, resolved once at intake
 * beside its role, skills and context, and enforced on the server before every dispatch.
 *
 * - Authority: only an explicit role grant (`roleGrants[role].grant` in the policy) or a decided approval
 *   (requests.js) authorizes a capability. Naming a capability in a layer or a request never does.
 * - Narrowing: the workflow (its defaults and the step) and the task request may only narrow the role grant:
 *   when either names capabilities, the grant keeps those it names. A named capability the role does not
 *   hold is listed as denied with its source and reason.
 * - Limits: every granted capability passes the shared route resolver (resolve.js) for the role, so the
 *   global and project ceilings (roles, allow, maxCost, effects) apply to role grants and approvals alike.
 *   A read-only task gets read capabilities only; a task delegated by another never gets more by role than
 *   the delegating task holds.
 * - Carriage: the grant sits in the task scope (task-scope/v1 `capabilities`), which the per-task secret
 *   binds on the server; the agent holds only the secret and never the grant.
 * - Enforcement and records: grant-check.js.
 *
 * @module agent-pool/capabilities/grant
 */
import { contractOf, costRank, sha256Of } from './contract.js';
import { resolveCapabilityRoute } from './resolve.js';

export { AGENT_RUN_SETTINGS, grantRefusal, grantSummary, grantedRunLayer, resourceIsolation } from './grant-check.js';

export const CAPABILITY_GRANT_SCHEMA = 'capability-grant/v1';

/**
 * @typedef {object} GrantIsolation
 * @property {string} profile the operation profile of the selected resource
 * @property {string} required
 * @property {string|null} effective the mode a run would get now; null when it would be refused
 * @property {string|null} blocked
 */

/**
 * @typedef {object} GrantEntry
 * @property {'read'|'write'} effect
 * @property {string} resource the selected resource
 * @property {string[]} resources resources the route may use, the selected one first
 * @property {'free'|'subscription'|'paid'} maxCost
 * @property {{resource: string, model: string|null, layer: string}|null} pin
 * @property {string} source `role` or `approval:<request id>`
 * @property {GrantIsolation|null} isolation
 */

/**
 * @typedef {object} GrantDenial
 * @property {string} capability
 * @property {string} code
 * @property {string} message
 * @property {string} source what named it: `role`, `workflow`, `step`, `request` or `approval:<id>`
 */

/**
 * @typedef {object} CapabilityGrant
 * @property {'capability-grant/v1'} schema
 * @property {string|null} projectId
 * @property {string|null} workflowId
 * @property {string|null} stepId
 * @property {string|null} role
 * @property {boolean} readOnly
 * @property {string[]} requested capabilities the workflow or the task request named
 * @property {Record<string, GrantEntry>} capabilities
 * @property {GrantDenial[]} denied
 * @property {string[]} decide capabilities whose requests this task may decide for other tasks
 * @property {string|null} parentFingerprint
 * @property {string} fingerprint
 */

/**
 * @typedef {(resource: import('./policy.js').CapabilityResource) => GrantIsolation|null} IsolationOf
 */

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function textOrNull(value) {
  return typeof value === 'string' && value ? value : null;
}

function textList(value) {
  return Array.isArray(value) ? [...new Set(value.filter(item => typeof item === 'string' && item))] : [];
}

/**
 * Capabilities the workflow names for a step (its defaults, then the step); null when it names none.
 *
 * @param {import('./policy.js').CapabilityPolicy} policy
 * @param {string|null} workflowId
 * @param {string|null} stepId
 * @returns {Map<string, string>|null}
 */
function workflowRequest(policy, workflowId, stepId) {
  let workflow = workflowId ? policy.workflows[workflowId] : null;
  let named = new Map();
  for (let [source, layer] of [
    [
      'workflow',
      workflow?.defaults,
    ],
    [
      'step',
      workflow && stepId ? workflow.steps[stepId] : null,
    ],
  ]) {
    for (let capability of Object.keys(layer ?? {})) {
      if (capability !== '*') named.set(capability, source);
    }
  }
  return named.size ? named : null;
}

function withFingerprint(grant) {
  return {
    ...grant,
    fingerprint: sha256Of(grant).slice(0, 16),
  };
}

/**
 * One capability for one task: its grant entry, or the reason it cannot be granted.
 *
 * @param {object} input
 * @param {import('./policy.js').CapabilityPolicy} input.policy
 * @param {{projectId: string|null, workflowId: string|null, stepId: string|null, role: string|null, readOnly: boolean}} input.task
 * @param {string} input.capability
 * @param {string} input.source
 * @param {CapabilityGrant|null} [input.parent] narrows role grants only
 * @param {IsolationOf|null} [input.isolationOf]
 * @returns {{entry: GrantEntry}|{denial: GrantDenial}}
 */
export function grantEntryFor({ policy, task, capability, source, parent = null, isolationOf = null }) {
  let denial = (code, message) => ({
    denial: {
      capability,
      code,
      message,
      source,
    },
  });
  let contract = contractOf(capability, policy.contracts);
  if (!contract) return denial('unknown_capability', `No contract names ${capability}.`);
  if (task.readOnly && contract.effect === 'write') return denial('permission_denied', `A read-only task may not invoke the write capability ${capability}.`);
  let route = resolveCapabilityRoute({
    capability,
    projectId: task.projectId,
    workflowId: task.workflowId,
    stepId: task.stepId,
    consumer: {
      role: task.role,
    },
  }, policy);
  if (!route.ok) return denial(route.refusal.code, route.refusal.message);
  let resources = route.candidates.filter(candidate => candidate.accepted).map(candidate => candidate.resource);
  let maxCost = route.ceilings.maxCost;
  if (parent && source === 'role') {
    let inherited = parent.capabilities?.[capability];
    if (!inherited) return denial('permission_denied', `The delegating task holds no grant for ${capability}.`);
    resources = resources.filter(id => inherited.resources.includes(id));
    if (costRank(inherited.maxCost) < costRank(maxCost)) maxCost = inherited.maxCost;
    if (!resources.length) return denial('permission_denied', `None of the resources for ${capability} is in the delegating task's grant.`);
  }
  let resource = resources.includes(route.resource) ? route.resource : resources[0];
  return {
    entry: {
      effect: contract.effect,
      resource,
      resources: [
        resource,
        ...resources.filter(id => id !== resource),
      ],
      maxCost,
      pin: route.pin,
      source,
      isolation: isolationOf?.(policy.resources[resource]) ?? null,
    },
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
 * @param {string[]} [input.requested] capabilities the intake caller asks for (narrows only)
 * @param {boolean} [input.readOnly]
 * @param {CapabilityGrant|null} [input.parent] the grant of the delegating task
 * @param {Array<{id: string, capability: string}>} [input.approvals] decided approvals for this task
 * @param {IsolationOf|null} [input.isolationOf] the isolation a run of a resource would get
 * @returns {CapabilityGrant}
 */
export function resolveCapabilityGrant({ policy, projectId = null, workflowId = null, stepId = null, role = null, requested = [], readOnly = false, parent = null, approvals = [], isolationOf = null }) {
  let task = {
    projectId,
    workflowId,
    stepId,
    role,
    readOnly: readOnly === true,
  };
  let roleGrant = role ? policy.roleGrants?.[role] ?? null : null;
  let fromWorkflow = workflowRequest(policy, workflowId, stepId);
  let fromTask = textList(requested);
  let asked = new Map(fromWorkflow ?? []);
  for (let capability of fromTask) {
    if (!asked.has(capability)) asked.set(capability, 'request');
  }
  let narrowedOut = capability => Boolean(fromWorkflow && !fromWorkflow.has(capability)) || Boolean(fromTask.length && !fromTask.includes(capability));

  /** @type {Map<string, string>} */
  let considered = new Map();
  for (let capability of roleGrant?.grant ?? []) {
    if (!narrowedOut(capability)) considered.set(capability, 'role');
  }
  for (let approval of approvals) {
    if (!considered.has(approval.capability)) considered.set(approval.capability, `approval:${approval.id}`);
  }
  /** @type {GrantDenial[]} */
  let denied = [];
  for (let [capability, source] of asked) {
    if (considered.has(capability)) continue;
    denied.push({
      capability,
      code: 'not_role_granted',
      message: role
        ? `The role ${role} holds no grant for ${capability}; naming it in the ${source} does not authorize it.`
        : `The task has no role, so it holds no grant for ${capability}.`,
      source,
    });
  }
  /** @type {Record<string, GrantEntry>} */
  let capabilities = {};
  for (let [capability, source] of considered) {
    let result = grantEntryFor({
      policy,
      task,
      capability,
      source,
      parent,
      isolationOf,
    });
    if ('entry' in result) capabilities[capability] = result.entry;
    else denied.push(result.denial);
  }
  return withFingerprint({
    schema: CAPABILITY_GRANT_SCHEMA,
    ...task,
    requested: [...asked.keys()],
    capabilities,
    denied,
    decide: (roleGrant?.decide ?? []).filter(capability => contractOf(capability, policy.contracts)),
    parentFingerprint: parent?.fingerprint ?? null,
  });
}

/**
 * The grant with the approvals decided after intake added (each passes the same limits as at intake).
 * The fingerprint stays the intake one: approvals are records of their own (requests.js).
 *
 * @param {CapabilityGrant} grant
 * @param {import('./policy.js').CapabilityPolicy} policy
 * @param {Array<{id: string, capability: string}>} approvals
 * @param {IsolationOf|null} [isolationOf]
 * @returns {CapabilityGrant}
 */
export function grantWithApprovals(grant, policy, approvals, isolationOf = null) {
  let added = approvals.filter(approval => !Object.hasOwn(grant.capabilities, approval.capability));
  if (!added.length) return grant;
  let capabilities = {
    ...grant.capabilities,
  };
  let denied = grant.denied.filter(item => !added.some(approval => approval.capability === item.capability));
  for (let approval of added) {
    let result = grantEntryFor({
      policy,
      task: grant,
      capability: approval.capability,
      source: `approval:${approval.id}`,
      isolationOf,
    });
    if ('entry' in result) capabilities[approval.capability] = result.entry;
    else denied.push(result.denial);
  }
  return {
    ...grant,
    capabilities,
    denied,
  };
}

function isolationOfEntry(value) {
  if (!isObject(value)) return null;
  return {
    profile: String(value.profile ?? ''),
    required: String(value.required ?? ''),
    effective: textOrNull(value.effective),
    blocked: textOrNull(value.blocked),
  };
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
    let resources = textList(entry.resources);
    if (!resources.length) continue;
    capabilities[capability] = {
      effect,
      resource: resources.includes(entry.resource) ? entry.resource : resources[0],
      resources,
      maxCost: costRank(entry.maxCost) >= 0 ? entry.maxCost : 'free',
      pin: isObject(entry.pin) ? {
        resource: String(entry.pin.resource ?? ''),
        model: textOrNull(entry.pin.model),
        layer: String(entry.pin.layer ?? ''),
      } : null,
      source: String(entry.source ?? ''),
      isolation: isolationOfEntry(entry.isolation),
    };
  }
  return {
    schema: CAPABILITY_GRANT_SCHEMA,
    projectId: textOrNull(grant.projectId),
    workflowId: textOrNull(grant.workflowId),
    stepId: textOrNull(grant.stepId),
    role: textOrNull(grant.role),
    readOnly: onlyRead,
    requested: textList(grant.requested),
    capabilities,
    denied: Array.isArray(grant.denied) ? grant.denied.filter(isObject).map(item => ({
      capability: String(item.capability ?? ''),
      code: String(item.code ?? ''),
      message: String(item.message ?? ''),
      source: String(item.source ?? ''),
    })) : [],
    decide: textList(grant.decide),
    parentFingerprint: textOrNull(grant.parentFingerprint),
    fingerprint: grant.fingerprint,
  };
}

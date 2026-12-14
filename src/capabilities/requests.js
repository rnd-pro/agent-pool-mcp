/**
 * Capability requests (capability-request/v1) beside the slot ledger (`<ledger dir>/capability-requests/`):
 * an agent proposes, a human or a higher authority decides.
 *
 * - `approval`: the task asks to use a capability its grant does not hold. Once approved, the capability is
 *   added to that task's grant at invocation (grant.js `grantWithApprovals`), under the same global and
 *   project limits as a role grant.
 * - `reassignment`: the task asks that the work go to a role that holds the capability. The decision is
 *   recorded; the task itself keeps its grant.
 *
 * No self-escalation: a task never decides its own request, nor does a task it delegated. An agent decides
 * only with the `decide` authority of its role grant; a human decides by name. An approval is checked
 * against the limits when it is decided, and again when it is used. Every refused decision is kept in the
 * request, so the editor and the trace show the attempt.
 *
 * @module agent-pool/capabilities/requests
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { getSlotLedger } from '../runner/slot-ledger.js';
import { contractOf } from './contract.js';
import { grantEntryFor } from './grant.js';
import { writeAtomic } from './records.js';

export const REQUESTS_DIR = 'capability-requests';
export const REQUEST_SCHEMA = 'capability-request/v1';
export const REQUEST_KINDS = Object.freeze([
  'approval',
  'reassignment',
]);
const ID_RE = /^req-[a-z0-9-]{4,64}$/;
const MAX_TEXT = 500;

/**
 * @typedef {{kind: 'human', name: string}|{kind: 'agent', taskId: string|null, grant: import('./grant.js').CapabilityGrant|null}} Decider
 */

/**
 * @param {string} [ledgerDir]
 * @returns {string}
 */
export function requestsDir(ledgerDir = getSlotLedger().dir) {
  return path.join(ledgerDir, REQUESTS_DIR);
}

function readRequest(dir, id) {
  if (!ID_RE.test(String(id))) return null;
  try {
    return JSON.parse(fs.readFileSync(path.join(dir, `${id}.json`), 'utf8'));
  } catch {
    return null;
  }
}

function writeRequest(dir, request) {
  writeAtomic(path.join(dir, `${request.id}.json`), request);
}

function clip(value) {
  return String(value ?? '').trim().slice(0, MAX_TEXT);
}

function failure(code, message) {
  return {
    ok: false,
    code,
    message,
  };
}

/**
 * Newest first.
 * @param {string} dir
 * @param {{taskId?: string|null, state?: string|null, limit?: number}} [filter]
 * @returns {object[]}
 */
export function listRequests(dir, { taskId = null, state = null, limit = 100 } = {}) {
  let names = [];
  try {
    names = fs.readdirSync(dir).filter(name => name.endsWith('.json'));
  } catch {
    return [];
  }
  return names
    .map(name => readRequest(dir, name.replace(/\.json$/, '')))
    .filter(request => request && (!taskId || request.taskId === taskId) && (!state || request.state === state))
    .sort((a, b) => String(b.requestedAt).localeCompare(String(a.requestedAt)))
    .slice(0, limit);
}

/**
 * Approved approvals of one task, for grantWithApprovals.
 * @param {string} dir
 * @param {string|null} taskId
 * @returns {Array<{id: string, capability: string}>}
 */
export function approvalsFor(dir, taskId) {
  if (!taskId) return [];
  return listRequests(dir, {
    taskId,
    state: 'approved',
    limit: 1000,
  })
    .filter(request => request.kind === 'approval')
    .map(request => ({
      id: request.id,
      capability: request.capability,
    }));
}

/**
 * An agent's proposal, bound to its verified task and grant (never to arguments it names).
 *
 * @param {string} dir
 * @param {object} input
 * @param {import('./policy.js').CapabilityPolicy} input.policy
 * @param {import('./grant.js').CapabilityGrant|null} input.grant
 * @param {string|null} input.taskId
 * @param {string} input.capability
 * @param {string} input.kind
 * @param {string} [input.reason]
 * @param {string|null} [input.toRole] the role a reassignment proposes
 * @returns {{ok: true, request: object, existing?: boolean}|{ok: false, code: string, message: string}}
 */
export function proposeRequest(dir, { policy, grant, taskId, capability, kind, reason = '', toRole = null }) {
  if (!grant || !taskId) return failure('no_grant', 'Only a task started with a capability grant can propose a request.');
  if (!REQUEST_KINDS.includes(kind)) return failure('invalid_kind', `A request is one of ${REQUEST_KINDS.join(', ')}.`);
  if (!contractOf(capability, policy.contracts)) return failure('unknown_capability', `No contract names ${capability}.`);
  if (kind === 'approval' && Object.hasOwn(grant.capabilities, capability)) {
    return failure('already_granted', `${capability} is already in this task's grant.`);
  }
  if (kind === 'reassignment') {
    if (!toRole || toRole === grant.role) return failure('invalid_role', 'A reassignment names another role.');
    if (!policy.roleGrants[toRole]?.grant.includes(capability)) {
      return failure('target_role_not_granted', `The role ${toRole} holds no grant for ${capability}.`);
    }
  }
  let same = listRequests(dir, {
    taskId,
    state: 'pending',
    limit: 1000,
  }).find(request => request.kind === kind && request.capability === capability && (request.toRole ?? null) === (toRole ?? null));
  if (same) {
    return {
      ok: true,
      request: same,
      existing: true,
    };
  }
  let request = {
    schema: REQUEST_SCHEMA,
    id: `req-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`,
    kind,
    state: 'pending',
    capability,
    toRole: kind === 'reassignment' ? toRole : null,
    reason: clip(reason),
    taskId,
    role: grant.role,
    projectId: grant.projectId,
    workflowId: grant.workflowId,
    stepId: grant.stepId,
    readOnly: grant.readOnly,
    grantFingerprint: grant.fingerprint,
    requestedAt: new Date().toISOString(),
    decision: null,
    refusals: [],
  };
  writeRequest(dir, request);
  return {
    ok: true,
    request,
  };
}

/**
 * Why a decider may not decide a request, or null.
 * @param {object} request
 * @param {Decider} decider
 */
function deciderRefusal(request, decider) {
  if (decider.kind === 'human') {
    return clip(decider.name) ? null : failure('decider_required', 'A human decision names the person who decides.');
  }
  let grant = decider.grant;
  if (!grant) return failure('no_grant', 'The deciding agent holds no verified capability grant.');
  if (decider.taskId === request.taskId || grant.fingerprint === request.grantFingerprint) {
    return failure('self_approval', 'A task may not decide its own request.');
  }
  if (grant.parentFingerprint === request.grantFingerprint) {
    return failure('delegated_decider', 'A task delegated by the requesting task may not decide its request.');
  }
  if (!grant.decide.includes(request.capability)) {
    return failure('no_decide_authority', `The role ${grant.role ?? '(none)'} may not decide requests for ${request.capability}.`);
  }
  return null;
}

/**
 * The limits an approval must pass when it is decided (the same as at use).
 * @param {import('./policy.js').CapabilityPolicy} policy
 * @param {object} request
 */
function limitRefusal(policy, request) {
  let role = request.kind === 'reassignment' ? request.toRole : request.role;
  if (request.kind === 'reassignment' && !policy.roleGrants[role]?.grant.includes(request.capability)) {
    return failure('target_role_not_granted', `The role ${role} holds no grant for ${request.capability}.`);
  }
  let result = grantEntryFor({
    policy,
    task: {
      projectId: request.projectId,
      workflowId: request.workflowId,
      stepId: request.stepId,
      role,
      readOnly: request.readOnly === true,
    },
    capability: request.capability,
    source: `approval:${request.id}`,
  });
  return 'denial' in result ? failure('outside_limits', result.denial.message) : null;
}

/**
 * Decide a pending request; a refused attempt is recorded in the request.
 *
 * @param {string} dir
 * @param {string} id
 * @param {object} input
 * @param {import('./policy.js').CapabilityPolicy} input.policy
 * @param {'approve'|'reject'} input.decision
 * @param {Decider} input.decider
 * @param {string} [input.note]
 * @returns {{ok: true, request: object}|{ok: false, code: string, message: string, request?: object}}
 */
export function decideRequest(dir, id, { policy, decision, decider, note = '' }) {
  let request = readRequest(dir, id);
  if (!request) return failure('not_found', `No capability request ${id}.`);
  if (request.state !== 'pending') return failure('not_pending', `The request is already ${request.state}.`);
  if (!['approve', 'reject'].includes(decision)) return failure('invalid_decision', 'A decision is approve or reject.');
  let by = decider.kind === 'human' ? {
    kind: 'human',
    name: clip(decider.name),
  } : {
    kind: 'agent',
    taskId: decider.taskId ?? null,
    role: decider.grant?.role ?? null,
  };
  let refused = deciderRefusal(request, decider) ?? (decision === 'approve' ? limitRefusal(policy, request) : null);
  if (refused) {
    request.refusals.push({
      at: new Date().toISOString(),
      by,
      decision,
      code: refused.code,
      message: refused.message,
    });
    writeRequest(dir, request);
    return {
      ...refused,
      request,
    };
  }
  request.state = decision === 'approve' ? 'approved' : 'rejected';
  request.decision = {
    decision,
    by,
    at: new Date().toISOString(),
    note: clip(note),
  };
  writeRequest(dir, request);
  return {
    ok: true,
    request,
  };
}

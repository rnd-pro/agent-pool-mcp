/**
 * The capability invocation core: one path for every capability and resource.
 *
 * 0. Grant: a caller that comes through an agent door (the Portal hub) carries the grant its task was given
 *    at intake (grant.js); without it, outside it or with a claimed grant the call is refused and recorded.
 * 1. Contract: the capability is known and the input matches its schema; input artifacts exist.
 * 2. Route: the policy is resolved again with the shared resolver (resolve.js); a refusal (pin, paid,
 *    permission, unavailable) is recorded and returned before anything is dispatched.
 * 3. Idempotency: the key (request id, or a digest of route and input) is claimed exclusively; a repeat
 *    gets the finished result, waits for the running owner, or replaces a failed one. A paid request whose
 *    holder vanished after dispatch is never replayed blindly: it is refused as outcome_unknown.
 * 4. Quota: daily requests and, for a paid resource, the USD reservation are taken before the call.
 * 5. Admission: each attempt holds an operation lease (admission.js); queue and execution time are kept
 *    apart; a cancel from any process stops it; partial outputs are never published.
 * 6. Artifacts: outputs are published content-addressed with a manifest naming this invocation; the
 *    record keeps route, sources, clocks, input hashes and output references.
 *
 * @module agent-pool/capabilities/invoke
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { OperationLedger } from '../operations/operation-ledger.js';
import { identityFor, waitForWake } from '../operations/operation-execution.js';
import { identityState, readProcessTable } from '../operations/process-identity.js';
import { adapterDispatches, inlineAttempt, processAttempt } from './attempts.js';
import { artifactStore } from './artifacts.js';
import { availabilityFrom, checkAvailability } from './availability.js';
import { capabilityError, contractOf, idempotencyKey, inputArtifactRefs, schemaErrors, sha256Of } from './contract.js';
import { adaptersFor } from './extensions.js';
import { grantRefusal, grantSummary, grantedRunLayer } from './grant.js';
import { readCapabilityPolicy } from './policy.js';
import { claimKey, readRecord, reassignKey, recordsDir, writeRecord } from './records.js';
import { resolveCapabilityRoute } from './resolve.js';
import { secretStoreFromEnv } from './secret-store.js';
import { reserveUsage, usageLedger } from './usage.js';

export { adapterDispatches };

export const RECORD_CONTRACT = 'capability-invocation/v1';
export const TERMINAL_STATES = Object.freeze([
  'succeeded',
  'failed',
  'cancelled',
  'refused',
  'deduplicated',
]);
const RESULT_LIMIT = 4096;

const inflight = new Map();

/**
 * @typedef {object} InvocationRequest
 * @property {string} capability
 * @property {Record<string, any>} input
 * @property {string|null} [projectId]
 * @property {string|null} [workflowId]
 * @property {string|null} [stepId]
 * @property {string|null} [taskId]
 * @property {string|null} [runId]
 * @property {string|null} [requestId] the caller's idempotency id
 * @property {object|null} [run] run-layer settings (resource, pin, maxCost, allow, override)
 * @property {{role?: string|null, consultation?: boolean}|null} [consumer]
 * @property {import('./grant.js').CapabilityGrant|null} [grant] set by an agent door: the server's grant of
 *   the caller (null when it has none); leave it out for operator doors (CLI, scripts)
 * @property {string[]} [rejectedArguments] door arguments outside its contract (a claimed grant or task)
 * @property {AbortSignal} [signal]
 * @property {(event: object) => void} [onEvent]
 */

function invocationId() {
  return `inv-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
}

function routeSummary(route) {
  return {
    resource: route.resource,
    provider: route.provider,
    model: route.model,
    version: route.version,
    kind: route.kind,
    adapter: route.adapter,
    cost: route.cost,
    pinned: route.pinned,
    pin: route.pin,
    override: route.override,
    fallbackUsed: route.fallbackUsed,
    quality: route.quality,
    priority: route.priority,
    sources: route.sources,
    ceilings: route.ceilings,
    notes: route.notes,
    candidates: (route.candidates ?? []).map(candidate => ({
      resource: candidate.resource,
      role: candidate.role,
      accepted: candidate.accepted,
      reasons: candidate.reasons,
    })),
  };
}

function boundedResult(result) {
  if (!result) return null;
  let text = JSON.stringify(result);
  return text.length <= RESULT_LIMIT ? result : {
    truncated: true,
    sha256: sha256Of(text),
  };
}

function outcomeOf(record) {
  return {
    ok: record.state === 'succeeded' || record.state === 'deduplicated',
    invocation: record.invocation,
    state: record.state,
    capability: record.capability,
    route: record.route,
    artifacts: record.outputs,
    result: record.result,
    duplicateOf: record.duplicateOf ?? null,
    error: record.error,
    timing: record.timing,
    attempts: record.attempts,
  };
}

let holderIdentity = null;
async function holderOf() {
  holderIdentity ??= await identityFor(process.pid, () => readProcessTable());
  return holderIdentity ? {
    pid: holderIdentity.pid,
    startedAt: holderIdentity.startedAt,
    name: holderIdentity.name,
  } : null;
}

/**
 * What a repeat of a claimed key does with the owning invocation.
 * @param {object|null} owner
 * @param {() => object} readTable
 * @returns {'reuse'|'wait'|'replace'|'unknown'}
 */
function ownerDecision(owner, readTable) {
  if (!owner) return 'replace';
  if (owner.state === 'succeeded') return 'reuse';
  if (TERMINAL_STATES.includes(owner.state)) return 'replace';
  let alive = owner.holder && identityState(owner.holder, readTable()) === 'alive';
  if (alive) return 'wait';
  return owner.dispatched > 0 && owner.route?.cost === 'paid' ? 'unknown' : 'replace';
}

/**
 * Invoke a capability.
 *
 * @param {InvocationRequest} request
 * @param {object} [deps]
 * @param {import('./policy.js').CapabilityPolicy} [deps.policy]
 * @param {OperationLedger} [deps.operations]
 * @param {Record<string, import('./adapters/index.js').CapabilityAdapter>} [deps.adapters]
 * @param {(resource: object) => import('./resolve.js').Availability} [deps.availability]
 * @param {ReturnType<typeof artifactStore>} [deps.artifacts]
 * @param {import('./secret-store.js').SecretStore} [deps.secrets]
 * @param {number} [deps.recheckMs]
 * @param {() => object} [deps.readTable]
 * @returns {Promise<object>}
 */
export async function invokeCapability(request, deps = {}) {
  let operations = deps.operations ?? new OperationLedger();
  let policy = deps.policy ?? readCapabilityPolicy();
  let adapters = deps.adapters ?? await adaptersFor(policy);
  let artifacts = deps.artifacts ?? artifactStore();
  let dir = recordsDir(operations.dir);
  let emit = request.onEvent ?? (() => {});
  let capability = String(request.capability ?? '');
  let input = request.input ?? {};
  let record = {
    contract: RECORD_CONTRACT,
    invocation: invocationId(),
    state: 'requested',
    capability,
    projectId: request.projectId ?? null,
    workflowId: request.workflowId ?? null,
    stepId: request.stepId ?? null,
    taskId: request.taskId ?? null,
    runId: request.runId ?? null,
    consumer: {
      role: request.consumer?.role ?? null,
      consultation: Boolean(request.consumer?.consultation),
    },
    grant: grantSummary(request.grant ?? null, capability),
    keyHash: null,
    requestIdGiven: Boolean(request.requestId),
    route: null,
    credentialRef: null,
    inputHash: sha256Of(input),
    inputs: inputArtifactRefs(input),
    outputs: [],
    result: null,
    error: null,
    dispatched: 0,
    attempts: [],
    duplicateOf: null,
    replaced: null,
    reservation: null,
    holder: await holderOf(),
    lease: null,
    wait: null,
    isolation: null,
    timing: {
      requestedAt: Date.now(),
      endedAt: null,
      queueMs: null,
      execMs: null,
    },
  };
  let finish = (state, error = null) => {
    record.state = state;
    record.error = error;
    record.timing.endedAt = Date.now();
    writeRecord(dir, record);
    emit({
      type: state,
      invocation: record.invocation,
      error,
    });
    return outcomeOf(record);
  };

  let granted = Object.hasOwn(request, 'grant');
  let denied = granted ? grantRefusal({
    capability,
    grant: request.grant ?? null,
    projectId: request.projectId,
    workflowId: request.workflowId,
    stepId: request.stepId,
    run: request.run ?? null,
    rejectedArguments: request.rejectedArguments ?? [],
  }) : null;
  if (denied) return finish('refused', denied);
  let contract = contractOf(capability, policy.contracts);
  if (!contract) return finish('refused', capabilityError('unknown_capability', `No contract names the capability "${capability}".`));
  let problems = schemaErrors(contract.input, input);
  for (let ref of record.inputs) {
    if (!artifacts.pathOf(ref)) problems.push(`${ref}: not in the artifact store`);
  }
  if (problems.length) return finish('refused', capabilityError('invalid_input', problems.join('; ')));

  let availability = deps.availability ?? availabilityFrom(await checkAvailability(policy, {
    adapters,
    capability,
  }));
  let route = resolveCapabilityRoute({
    capability,
    projectId: request.projectId,
    workflowId: request.workflowId,
    stepId: request.stepId,
    run: granted ? grantedRunLayer(request.grant, capability, request.run ?? null) : request.run ?? null,
    consumer: request.consumer ?? null,
  }, policy, { availability });
  record.route = routeSummary(route);
  record.credentialRef = route.credentialRef ?? null;
  if (!route.ok) return finish('refused', route.refusal);

  let key = idempotencyKey({
    capability,
    resource: route.resource,
    model: route.model,
    version: route.version,
    input,
    taskId: request.taskId,
    stepId: request.stepId,
    requestId: request.requestId,
  });
  record.keyHash = sha256Of(key).slice(0, 32);
  if (inflight.has(record.keyHash)) {
    let owner = await inflight.get(record.keyHash);
    record.duplicateOf = owner.invocation;
    record.outputs = owner.artifacts;
    record.result = owner.result;
    return finish(owner.ok ? 'deduplicated' : owner.state, owner.ok ? null : owner.error);
  }
  let pending = dispatchOnce({
    request,
    record,
    route,
    policy,
    adapters,
    artifacts,
    operations,
    dir,
    finish,
    deps,
  });
  inflight.set(record.keyHash, pending);
  try {
    return await pending;
  } finally {
    inflight.delete(record.keyHash);
  }
}

async function dispatchOnce({ request, record, route, policy, adapters, artifacts, operations, dir, finish, deps }) {
  let readTable = deps.readTable ?? (() => readProcessTable());
  let recheckMs = deps.recheckMs ?? 1000;
  let claim = claimKey(dir, record.keyHash, record.invocation);
  while (!claim.claimed) {
    let owner = readRecord(dir, claim.owner);
    let decision = ownerDecision(owner, readTable);
    if (decision === 'wait') {
      if (request.signal?.aborted) return finish('cancelled', capabilityError('cancelled', 'Cancelled while waiting for the same request.'));
      await waitForWake(operations.dir, recheckMs, request.signal);
      continue;
    }
    if (decision === 'reuse') {
      record.duplicateOf = owner.invocation;
      record.outputs = owner.outputs;
      record.result = owner.result;
      return finish('deduplicated');
    }
    if (decision === 'unknown') {
      return finish('refused', capabilityError('outcome_unknown', `The paid request ${owner.invocation} was sent and its holder is gone; it is not repeated without a decision.`, {
        owner: owner.invocation,
      }));
    }
    record.replaced = owner?.invocation ?? null;
    reassignKey(dir, record.keyHash, record.invocation);
    claim = {
      claimed: true,
    };
  }

  let resource = policy.resources[route.resource];
  let adapter = adapters[resource.adapter];
  record.state = 'queued';
  writeRecord(dir, record);
  let reserved = await reserveUsage(usageLedger(operations.dir), resource);
  if (!reserved.ok) return finish('refused', reserved.refusal);
  record.reservation = reserved.reservation;

  let secrets = deps.secrets ?? secretStoreFromEnv();
  let workRoot = path.join(dir, 'work', record.invocation);
  try {
    for (let attempt = 1; attempt <= resource.retries + 1; attempt++) {
      let workDir = path.join(workRoot, String(attempt));
      fs.mkdirSync(workDir, { recursive: true });
      let context = {
        invocationId: record.invocation,
        capability: record.capability,
        input: request.input,
        resource,
        workDir,
        artifactPath: ref => artifacts.pathOf(ref),
        signal: request.signal,
        credential: () => {
          if (!record.credentialRef) return Promise.reject(new Error(`${resource.id} names no credential reference.`));
          return secrets.resolve(record.credentialRef);
        },
      };
      let outcome = adapter.mode === 'process'
        ? await processAttempt(context, adapter, record, { operations, dir, request, recheckMs, attempt })
        : await inlineAttempt(context, adapter, record, { operations, dir, request, recheckMs, attempt });
      record.attempts.push({
        attempt,
        lease: outcome.leaseId ?? null,
        status: outcome.status,
        queueMs: outcome.queueMs ?? null,
        execMs: outcome.execMs ?? null,
        error: outcome.error ?? null,
        isolation: outcome.isolation ?? null,
      });
      record.isolation = outcome.isolation ?? record.isolation;
      record.timing.queueMs = (record.timing.queueMs ?? 0) + (outcome.queueMs ?? 0);
      record.timing.execMs = (record.timing.execMs ?? 0) + (outcome.execMs ?? 0);
      if (outcome.status === 'success') {
        let producer = {
          invocation: record.invocation,
          capability: record.capability,
          resource: resource.id,
          model: resource.model,
          version: resource.version,
          taskId: record.taskId,
          runId: record.runId,
          stepId: record.stepId,
          inputs: record.inputs,
          inputHash: record.inputHash,
        };
        record.outputs = outcome.files.map(file => artifacts.put(file.path, {
          mime: file.mime,
          producer,
        }));
        record.result = boundedResult(outcome.result);
        return finish('succeeded');
      }
      if (outcome.status === 'refused') {
        return finish('refused', capabilityError('isolation_blocked', outcome.error ?? 'Isolation blocked the run.', {
          reason: outcome.isolation?.blocked ?? null,
        }));
      }
      if (outcome.status === 'cancelled') return finish('cancelled', capabilityError('cancelled', 'The invocation was cancelled; no artifact was published.'));
      if (outcome.status === 'timeout') return finish('failed', capabilityError('timeout', `${resource.id} exceeded ${resource.limits.timeoutS} s of execution.`));
      if (!outcome.transient || attempt > resource.retries) {
        return finish('failed', capabilityError('adapter_failed', outcome.error ?? 'The adapter failed.', {
          attempts: attempt,
        }));
      }
    }
    return finish('failed', capabilityError('adapter_failed', 'No attempt succeeded.'));
  } finally {
    fs.rmSync(workRoot, {
      recursive: true,
      force: true,
    });
  }
}

/**
 * Ask a waiting or running invocation to stop (from any process): its lease is cancelled; the holder
 * stops the attempt and records `cancelled`.
 *
 * @param {string} id
 * @param {{operations?: OperationLedger}} [deps]
 * @returns {Promise<{found: boolean, state?: string, requested?: boolean}>}
 */
export async function cancelInvocation(id, { operations = new OperationLedger() } = {}) {
  let record = readRecord(recordsDir(operations.dir), id);
  if (!record) {
    return {
      found: false,
    };
  }
  if (TERMINAL_STATES.includes(record.state) || !record.lease) {
    return {
      found: true,
      state: record.state,
      requested: false,
    };
  }
  let cancelled = await operations.cancel(record.lease, 'capability cancel');
  return {
    found: true,
    state: record.state,
    requested: cancelled.found,
  };
}

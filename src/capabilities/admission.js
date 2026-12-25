/**
 * Admission of capability invocations through the #55 operation leases (consumed through their public
 * API, unchanged): one lease per attempt, in the same ledger and queue as every other host operation.
 *
 * - Resource concurrency N is expressed with N exclusive keys `capability:<resource>:<n>`; each attempt
 *   asks for the least used key, so at most N leases of a resource hold resources at any time (an
 *   exclusive key admits one holder). A counted key in the ledger itself can replace this later.
 * - Inline adapters (in this process) wait for the grant here, heartbeat while they run and release with
 *   their outcome; process adapters use runOperation, which keeps the same clocks for a command.
 * - Queue time (request to grant) and execution time (start to end) are kept apart; a cancel of the lease
 *   (from any process) stops a waiting or running attempt.
 *
 * @module agent-pool/capabilities/admission
 */
import crypto from 'node:crypto';

import { resolveVector } from '../operations/profiles.js';
import { identityFor, waitForWake } from '../operations/operation-execution.js';
import { readProcessTable } from '../operations/process-identity.js';
import { ACTIVE_STATES } from '../operations/lease-scheduler.js';

export const SLOT_KEY_PREFIX = 'capability';

// Keys picked in this process whose lease request is not in the ledger yet: concurrent invocations of one
// process spread over the keys instead of racing for the same one.
const pendingPicks = new Map();

/**
 * Pick the least used concurrency key of a resource (ties: the lowest number). Call `done` once the lease
 * request that uses the key is in the ledger.
 *
 * @param {import('../operations/operation-ledger.js').OperationLedger} operations
 * @param {import('./policy.js').CapabilityResource} resource
 * @returns {{key: string, done: () => void}}
 */
export function pickSlotKey(operations, resource) {
  let keys = Array.from({ length: resource.limits.concurrency }, (_, index) => `${SLOT_KEY_PREFIX}:${resource.id}:${index + 1}`);
  let use = new Map(keys.map(key => [
    key,
    (pendingPicks.get(key) ?? 0) * 100,
  ]));
  for (let lease of Object.values(operations.read().operations ?? {})) {
    let weight = ACTIVE_STATES.includes(lease.state) ? 100 : 1;
    for (let key of lease.vector?.exclusive ?? []) {
      if (use.has(key)) use.set(key, use.get(key) + weight);
    }
  }
  let key = keys.reduce((best, candidate) => (use.get(candidate) < use.get(best) ? candidate : best), keys[0]);
  pendingPicks.set(key, (pendingPicks.get(key) ?? 0) + 1);
  let released = false;
  return {
    key,
    done: () => {
      if (released) return;
      released = true;
      let count = (pendingPicks.get(key) ?? 1) - 1;
      if (count > 0) pendingPicks.set(key, count);
      else pendingPicks.delete(key);
    },
  };
}

/**
 * Leases of a resource that hold resources now (for views and tests).
 *
 * @param {import('../operations/operation-ledger.js').OperationLedger} operations
 * @param {string} resourceId
 * @returns {object[]}
 */
export function activeResourceLeases(operations, resourceId) {
  let prefix = `${SLOT_KEY_PREFIX}:${resourceId}:`;
  return Object.values(operations.read().operations ?? {})
    .filter(lease => ACTIVE_STATES.includes(lease.state) && (lease.vector?.exclusive ?? []).some(key => key.startsWith(prefix)));
}

/**
 * Ask for a lease and wait for its grant without model calls.
 *
 * @param {object} options
 * @param {import('../operations/operation-ledger.js').OperationLedger} options.operations
 * @param {import('./policy.js').CapabilityResource} options.resource
 * @param {string} options.key
 * @param {object} options.labels project, taskId, runId, label, priority
 * @param {AbortSignal} [options.abort]
 * @param {number} [options.recheckMs]
 * @param {(event: object) => void} [options.onEvent]
 * @param {() => import('../operations/process-identity.js').ProcessTable} [options.readTable]
 * @param {import('../isolation/isolation-modes.js').IsolationDecision|null} [options.isolation] the mode the
 *   in-process run gets, kept on the lease and its history entry
 * @returns {Promise<{lease: object|null, cancelled: boolean, queueMs: number|null}>}
 */
export async function admitInline({ operations, resource, key, labels, abort, recheckMs = 1000, onEvent = () => {}, readTable = () => readProcessTable(), isolation = null }) {
  let policy = operations.policy();
  let identity = await identityFor(process.pid, readTable);
  if (!identity) throw new Error('Cannot read this process identity for the lease.');
  let slot = pickSlotKey(operations, resource);
  let { vector, light } = resolveVector(policy, resource.operationProfile, {
    exclusive: [
      slot.key,
    ],
  });
  let holder = {
    ...identity,
    token: crypto.randomUUID(),
  };
  let requested = await operations.request({
    key,
    explicitKey: false,
    profile: resource.operationProfile,
    vector,
    light,
    holder,
    project: labels.project ?? null,
    taskId: labels.taskId ?? null,
    runId: labels.runId ?? null,
    label: labels.label ?? null,
    command: null,
    priority: labels.priority,
    isolation,
  }).finally(slot.done);
  if (!requested.lease) throw new Error('The lease request returned no lease.');
  let lease = requested.lease;
  onEvent({
    type: 'requested',
    leaseId: lease.leaseId,
  });
  let lastReason = null;
  let heartbeatMs = Math.min(policy.heartbeatMs, recheckMs);
  while (lease && lease.state === 'waiting') {
    if (abort?.aborted || lease.cancelRequestedAt) {
      await operations.release(lease.leaseId, { exitReason: 'cancelled_waiting' }, holder);
      return {
        lease,
        cancelled: true,
        queueMs: null,
      };
    }
    let reason = lease.wait ? `${lease.wait.reason}:${lease.wait.dimension ?? ''}` : null;
    if (reason && reason !== lastReason) {
      lastReason = reason;
      onEvent({
        type: 'waiting',
        leaseId: lease.leaseId,
        wait: lease.wait,
      });
    }
    await waitForWake(operations.dir, heartbeatMs, abort);
    operations.invalidate();
    lease = await operations.heartbeat(lease.leaseId, { holder });
  }
  if (!lease) {
    return {
      lease: null,
      cancelled: false,
      queueMs: null,
    };
  }
  onEvent({
    type: 'granted',
    leaseId: lease.leaseId,
    queueMs: lease.grantedAt - lease.requestedAt,
  });
  return {
    lease,
    cancelled: false,
    queueMs: lease.grantedAt - lease.requestedAt,
  };
}

/**
 * Run an inline adapter under a granted lease, which stays reserved while this process lives: heartbeat, stop on a lease cancel, abort or timeout, then
 * release the lease with the outcome.
 *
 * @template T
 * @param {object} options
 * @param {import('../operations/operation-ledger.js').OperationLedger} options.operations
 * @param {object} options.lease
 * @param {number} options.timeoutMs
 * @param {AbortSignal} [options.abort]
 * @param {number} [options.recheckMs]
 * @param {(signal: AbortSignal) => Promise<T>} options.run
 * @returns {Promise<{started: boolean, value?: T, error?: Error, stop: 'cancelled'|'timeout'|'lease_lost'|null, execMs: number}>}
 */
export async function runUnderLease({ operations, lease, timeoutMs, abort, recheckMs = 1000, run }) {
  let controller = new AbortController();
  let stop = null;
  let halt = (reason) => {
    if (stop) return;
    stop = reason;
    controller.abort(new Error(reason));
  };
  let onAbort = () => halt('cancelled');
  if (abort?.aborted) halt('cancelled');
  abort?.addEventListener('abort', onAbort, { once: true });
  let { holder } = lease;
  let startedAt = Date.now();
  let running = await operations.markRunning(lease.leaseId, null, startedAt, {
    holder,
    heldUntil: startedAt + timeoutMs,
  }).catch(async (error) => {
    abort?.removeEventListener('abort', onAbort);
    await operations.release(lease.leaseId, { exitReason: 'failed' }, holder).catch(() => null);
    throw error;
  });
  if (!running) {
    abort?.removeEventListener('abort', onAbort);
    return {
      started: false,
      stop: 'lease_lost',
      execMs: 0,
    };
  }
  let timer = setTimeout(() => halt('timeout'), timeoutMs);
  let heartbeat = setInterval(async () => {
    let current = await operations.heartbeat(lease.leaseId, { holder }).catch(() => undefined);
    if (current === null) halt('lease_lost');
    else if (current?.cancelRequestedAt) halt('cancelled');
  }, Math.min(operations.policy().heartbeatMs, recheckMs));
  let outcome;
  try {
    outcome = {
      value: await run(controller.signal),
    };
  } catch (error) {
    outcome = {
      error,
    };
  } finally {
    clearTimeout(timer);
    clearInterval(heartbeat);
    abort?.removeEventListener('abort', onAbort);
  }
  let exitedAt = Date.now();
  let stopped = stop;
  let exitReason = stopped ?? (outcome.error ? 'failed' : 'success');
  await operations.release(lease.leaseId, {
    exitReason,
    exitCode: exitReason === 'success' ? 0 : null,
    exitedAt,
  }, holder);
  return {
    ...outcome,
    started: true,
    stop: stopped,
    execMs: exitedAt - startedAt,
  };
}

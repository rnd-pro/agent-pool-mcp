/**
 * Shared services: a server started once under a lease with a share key (`op run --share <key>`) and used
 * by other tasks as consumers (`op attach <key> -- <command>`) instead of each starting a copy.
 *
 * - A consumer is recorded on the server's lease with its holder identity while its command runs; a
 *   consumer whose process is gone is dropped by the ledger sweep.
 * - The server is stopped only after its last consumer: a cancel waits until no consumer is left; with an
 *   idle timeout, a `task` lifetime server stops after that long without consumers; a `manual` server
 *   (an owner-kept preview) is never stopped automatically.
 *
 * @module agent-pool/operations/shared-services
 */
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';

import { identityFor } from './operation-execution.js';
import { sanitizeLabel } from './operation-records.js';

/** Exit status of an attach that found no running service with the key. */
export const EXIT_NO_SERVICE = 69;

/** Service lifetimes: stopped by idle timeout and cancel (`task`), or only by an explicit cancel (`manual`). */
export const SERVICE_LIFETIMES = Object.freeze(['task', 'manual']);

/**
 * Register a consumer on the running service with `shareKey`.
 * @param {import('./operation-ledger.js').OperationLedger} operations
 * @param {string} shareKey
 * @param {{holder: object, taskId?: string|null, project?: string|null}} consumer
 * @returns {Promise<{leaseId: string, consumerId: string}|null>}
 */
export async function attachConsumer(operations, shareKey, consumer) {
  let { value } = await operations.transact((leases, { now }) => {
    let lease = Object.values(leases).find(item => item.share === shareKey && item.state === 'running');
    if (!lease) return null;
    let consumerId = `c-${crypto.randomBytes(3).toString('hex')}`;
    lease.consumers = [
      ...(lease.consumers ?? []),
      {
        consumerId,
        taskId: sanitizeLabel(consumer.taskId),
        project: sanitizeLabel(consumer.project),
        holder: consumer.holder,
        since: now,
        updatedAt: now,
      },
    ];
    return {
      leaseId: lease.leaseId,
      consumerId,
    };
  });
  return value;
}

/**
 * @param {import('./operation-ledger.js').OperationLedger} operations
 * @param {string} leaseId
 * @param {string} consumerId
 * @returns {Promise<void>}
 */
export async function detachConsumer(operations, leaseId, consumerId) {
  await operations.transact((leases) => {
    let lease = leases[leaseId];
    if (lease) lease.consumers = (lease.consumers ?? []).filter(item => item.consumerId !== consumerId);
  });
  operations.wake();
}

/**
 * Run `argv` as a consumer of the service with `shareKey`; the consumer is registered while it runs.
 * @param {object} options
 * @param {string} options.shareKey
 * @param {string[]} options.argv
 * @param {import('./operation-ledger.js').OperationLedger} options.operations
 * @param {() => import('./process-identity.js').ProcessTable} options.readTable
 * @param {string|null} [options.taskId]
 * @param {string|null} [options.project]
 * @param {string} [options.cwd]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {'inherit'|'ignore'|'pipe'} [options.stdio]
 * @param {AbortSignal} [options.abort]
 * @returns {Promise<{exitCode: number, leaseId: string|null, consumerId: string|null}>}
 */
export async function attachOperation({ shareKey, argv, operations, readTable, taskId = null, project = null, cwd = process.cwd(), env = process.env, stdio = 'inherit', abort }) {
  let holder = await identityFor(process.pid, readTable);
  let attached = await attachConsumer(operations, shareKey, {
    holder,
    taskId,
    project,
  });
  if (!attached) {
    return {
      exitCode: EXIT_NO_SERVICE,
      leaseId: null,
      consumerId: null,
    };
  }
  let child = spawn(argv[0], argv.slice(1), {
    cwd,
    env,
    stdio,
  });
  let onAbort = () => child.kill('SIGTERM');
  abort?.addEventListener('abort', onAbort, { once: true });
  let exitCode = await new Promise((resolve) => {
    child.once('error', () => resolve(127));
    child.once('exit', (code, signal) => resolve(code ?? (signal ? 128 : 1)));
  });
  abort?.removeEventListener('abort', onAbort);
  await detachConsumer(operations, attached.leaseId, attached.consumerId);
  return {
    exitCode,
    ...attached,
  };
}

/**
 * The service decision of one heartbeat of a running shared lease: keep running, drain (a cancel waits
 * for consumers), or stop now.
 * @param {object} lease the lease as stored
 * @param {{idleSince: number|null}} state carried between heartbeats
 * @param {number} now
 * @returns {{stop: null|'cancelled'|'idle_timeout', draining: boolean}}
 */
export function serviceDecision(lease, state, now) {
  let consumers = (lease.consumers ?? []).length;
  if (consumers) state.idleSince = null;
  else state.idleSince ??= now;
  if (lease.cancelRequestedAt) {
    return {
      stop: consumers ? null : 'cancelled',
      draining: consumers > 0,
    };
  }
  let idleTimeout = Number(lease.idleTimeoutMs);
  if (lease.lifetime !== 'manual' && idleTimeout > 0 && state.idleSince !== null && now - state.idleSince >= idleTimeout) {
    return {
      stop: 'idle_timeout',
      draining: false,
    };
  }
  return {
    stop: null,
    draining: false,
  };
}

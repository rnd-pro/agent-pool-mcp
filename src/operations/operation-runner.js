/**
 * Run one command under an operation lease: wait in the host queue, start the command in its own process
 * group, heartbeat and sample its tree, stop it on cancel or execution timeout, clean up what is left of
 * the tree, release the lease and record the history entry. No model is involved: the wait is a
 * deterministic loop woken by the ledger's wake file, with a periodic re-check for host recovery.
 *
 * Three clocks are kept apart:
 * - queue: request to grant (no limit; a notice every queueNoticeMs says it is still waiting);
 * - execution: process start to root exit, limited by timeoutMs, counted from the start only;
 * - cleanup: root exit (or stop) to the moment no member of the tree is left, bounded by cleanupGraceMs,
 *   then SIGKILL of the owned tree.
 *
 * Only the tree this process started is ever signalled: its process group and the descendants seen while
 * it ran, each re-checked by start identity before a signal.
 *
 * Before any lease, the isolation admission (isolation-admission.js) decides the required and effective
 * isolation mode; an operation whose required mode is unavailable is refused, recorded and never started.
 * A Sandbox operation starts the backend's wrapped command, after the profile is checked once more.
 *
 * @module agent-pool/operations/operation-runner
 */
import crypto from 'node:crypto';
import path from 'node:path';

import { EXIT_REFUSED, admitOperation, recordRefusal } from './isolation-admission.js';
import { commandHash } from './checkout-commit.js';
import { OperationLedger } from './operation-ledger.js';
import { resolveVector } from './profiles.js';
import { readProcessTable } from './process-identity.js';
import { EXIT_NOT_STARTED, emptyResult, execute, identityFor, resultOf, waitForWake } from './operation-execution.js';

export { EXIT_CANCELLED, EXIT_NOT_STARTED, EXIT_TIMEOUT, cleanupTree } from './operation-execution.js';
export { EXIT_REFUSED } from './isolation-admission.js';

const DEFAULT_RECHECK_MS = 5000;
const PARENT_RECHECK_MS = 100;
const DEFAULT_SAMPLE_MS = 2000;
const DEFAULT_CLEANUP_GRACE_MS = 10_000;
const DEFAULT_QUEUE_NOTICE_MS = 5 * 60_000;

/**
 * @param {object} options
 * @param {string[]} options.argv command and arguments (run without a shell)
 * @param {string} [options.cwd]
 * @param {NodeJS.ProcessEnv} [options.env] the command's environment
 * @param {string} options.profile
 * @param {{cpu?: number, ramMb?: number, gpu?: number, diskMb?: number, exclusive?: string[], parallel?: number}} [options.overrides]
 * @param {string|null} [options.project]
 * @param {string|null} [options.taskId]
 * @param {string|null} [options.agentId]
 * @param {string|null} [options.runId]
 * @param {string|null} [options.label]
 * @param {number} [options.priority]
 * @param {boolean} [options.nested]
 * @param {boolean} [options.insideParent] use the lease of an operation this process runs in (nested-lease.js)
 * @param {string[]} [options.namedArgv] the command the caller named, when `argv` adds a limit to it: the record names this one
 * @param {string|null} [options.key] explicit idempotency key
 * @param {boolean} [options.retryable] the caller may run this again after a failure or a crash: it must name
 *   a stable key, so a retry waits for or reuses the first run instead of running twice
 * @param {number[]} [options.ports]
 * @param {string|null} [options.share] share key: other tasks attach to this service (shared-services.js)
 * @param {'task'|'manual'} [options.lifetime] a `manual` service is never stopped automatically
 * @param {number|null} [options.idleTimeoutMs] a `task` service stops after this long without consumers
 * @param {number|null} [options.timeoutMs] execution limit, from the process start
 * @param {number} [options.cleanupGraceMs]
 * @param {number} [options.queueNoticeMs]
 * @param {number} [options.recheckMs]
 * @param {number} [options.sampleMs]
 * @param {'inherit'|'ignore'|'pipe'} [options.stdio]
 * @param {AbortSignal} [options.abort] cancel from this process (a signal to the wrapper)
 * @param {(event: {type: string, [key: string]: unknown}) => void} [options.onEvent]
 * @param {OperationLedger} [options.operations]
 * @param {() => import('./process-identity.js').ProcessTable} [options.readTable]
 * @param {import('./isolation-admission.js').IsolationRequest} [options.isolation]
 * @param {import('../isolation/sandbox/sandbox-backend.js').SandboxBackend} [options.sandboxBackend] (tests)
 * @returns {Promise<OperationResult>}
 */
export async function runOperation(options) {
  if (options.retryable && !options.key) {
    throw Object.assign(new Error('A retryable operation needs a stable idempotency key (--key), so a retry cannot run it twice.'), {
      code: 'key_required',
    });
  }
  let readTable = options.readTable ?? (() => readProcessTable());
  let operations = options.operations ?? new OperationLedger({ readTable });
  let policy = operations.policy();
  let admitted = await admitOperation({
    policy,
    profileName: options.profile,
    env: options.env ?? process.env,
    cwd: options.cwd ?? null,
    argv: Array.isArray(options.argv) ? options.argv : [],
    ports: options.ports ?? [],
    isolation: options.isolation,
    runId: options.runId,
    ...(options.sandboxBackend ? { backend: options.sandboxBackend } : {}),
  });
  if (admitted.decision.blocked) {
    let profile = policy.profiles[options.profile];
    let entry = await recordRefusal(operations, {
      ...options,
      vector: profile ? resolveVector(policy, options.profile, options.overrides).vector : null,
      command: Array.isArray(options.argv) && options.argv.length ? path.basename(options.argv[0]) : null,
    }, admitted.decision);
    options.onEvent?.({
      type: 'refused',
      leaseId: entry.leaseId,
      isolation: admitted.decision,
    });
    return {
      ...resultOf(entry, EXIT_REFUSED),
      isolation: admitted.decision,
    };
  }
  try {
    let result = await runLeased({
      ...options,
      argv: admitted.argv ?? options.argv,
      cwd: admitted.cwd ?? options.cwd,
      timeoutMs: options.timeoutMs ?? admitted.timeoutMs,
      env: admitted.env,
      readTable,
      operations,
      isolationDecision: admitted.decision,
      // Of the command the caller named: a Sandbox run starts a wrapped one.
      commandHash: options.argv?.length ? commandHash(options.namedArgv ?? options.argv) : null,
      verifyLaunch: admitted.verify,
    });
    return {
      ...result,
      isolation: result.isolation ?? admitted.decision,
    };
  } finally {
    admitted.release();
  }
}

/**
 * The lease and run steps of runOperation, after the isolation admission.
 * @param {Parameters<typeof runOperation>[0] & {isolationDecision: import('../isolation/isolation-modes.js').IsolationDecision, commandHash: string|null, verifyLaunch?: () => string|null}} options
 * @returns {Promise<OperationResult>}
 */
async function runLeased(options) {
  let {
    argv,
    cwd = process.cwd(),
    env = process.env,
    profile,
    overrides = {},
    timeoutMs = null,
    cleanupGraceMs = DEFAULT_CLEANUP_GRACE_MS,
    queueNoticeMs = DEFAULT_QUEUE_NOTICE_MS,
    recheckMs = DEFAULT_RECHECK_MS,
    sampleMs = DEFAULT_SAMPLE_MS,
    stdio = 'inherit',
    abort,
    onEvent = () => {},
    readTable = () => readProcessTable(),
    operations = new OperationLedger({ readTable }),
  } = options;
  if (!Array.isArray(argv) || !argv.length) throw new Error('runOperation: a command is required');
  let policy = operations.policy();
  let { vector, light } = resolveVector(policy, profile, overrides);
  let identity = await identityFor(process.pid, readTable);
  if (!identity) throw new Error('runOperation: cannot read this process identity');
  // The token tells two requests of one process apart (one process, one same-key request at a time).
  let holder = {
    ...identity,
    token: crypto.randomUUID(),
  };
  let explicitKey = Boolean(options.key);
  let key = options.key ? String(options.key) : `auto:${crypto.randomUUID()}`;
  let heartbeatMs = Math.min(policy.heartbeatMs, recheckMs);
  let request = {
    key,
    explicitKey,
    profile,
    vector,
    light,
    holder,
    project: options.project ?? null,
    taskId: options.taskId ?? null,
    agentId: options.agentId ?? null,
    runId: options.runId ?? null,
    label: options.label ?? null,
    command: path.basename(argv[0]),
    priority: options.priority,
    nested: options.nested,
    insideParent: options.insideParent,
    ports: options.ports,
    share: options.share ?? null,
    lifetime: options.lifetime,
    idleTimeoutMs: options.idleTimeoutMs ?? null,
    isolation: options.isolationDecision,
  };
  let granted = null;
  while (!granted) {
    granted = await waitForGrant(request, { operations, heartbeatMs, queueNoticeMs, recheckMs, abort, onEvent });
  }
  if ('result' in granted) return granted.result;
  let { lease, adopted } = granted;
  let leaseId = lease.leaseId;
  onEvent({
    type: 'granted',
    leaseId,
    lane: lease.lane,
    queueMs: lease.grantedAt - lease.requestedAt,
  });
  let problem = options.verifyLaunch?.() ?? null;
  if (problem) {
    let isolation = {
      ...options.isolationDecision,
      effective: null,
      blocked: 'sandbox_refused',
      detail: `Before launch: ${problem} (profile-tampered)`,
    };
    let entry = await operations.release(leaseId, {
      exitReason: 'refused_isolation',
      exitCode: EXIT_REFUSED,
      isolation,
    });
    onEvent({
      type: 'refused',
      leaseId,
      isolation,
    });
    return {
      ...resultOf(entry, EXIT_REFUSED),
      isolation,
    };
  }
  return execute({
    argv,
    cwd,
    env,
    stdio,
    leaseId,
    holder,
    operations,
    readTable,
    timeoutMs,
    cleanupGraceMs,
    heartbeatMs,
    sampleMs,
    abort,
    onEvent,
    adopted,
    commandHash: options.commandHash,
  });
}

/**
 * Queue clock: ask for the lease and wait for its grant without model calls.
 * @param {object} request the ledger request
 * @param {{operations: OperationLedger, heartbeatMs: number, queueNoticeMs: number, recheckMs: number, abort?: AbortSignal, onEvent: Function}} context
 * @returns {Promise<{lease: object, adopted: boolean}|{result: OperationResult}|null>} the granted lease, the result
 *   that ends the call, or null when an equal request left before its operation started: ask again
 */
async function waitForGrant(request, { operations, heartbeatMs, queueNoticeMs, recheckMs, abort, onEvent }) {
  let { holder, vector, light } = request;
  let requested = await operations.request(request);
  if (requested.starting) {
    if (abort?.aborted) {
      return {
        result: {
          ...emptyResult(null, 'cancelled_waiting'),
          exitCode: EXIT_NOT_STARTED,
        },
      };
    }
    await waitForWake(operations.dir, PARENT_RECHECK_MS, abort);
    return null;
  }
  if (requested.duplicate) {
    let result = await waitForDuplicate(requested.duplicate, operations, { onEvent, recheckMs, abort });
    return result ? { result } : null;
  }
  let lease = requested.lease;
  let leaseId = lease.leaseId;
  onEvent({
    type: 'requested',
    leaseId,
    adopted: requested.adopted,
    vector,
    light,
  });

  let lastReason = null;
  let lastNotice = lease.requestedAt;
  while (lease && lease.state === 'waiting') {
    if (abort?.aborted || lease.cancelRequestedAt) {
      let entry = await operations.release(leaseId, { exitReason: 'cancelled_waiting' }, holder);
      onEvent({
        type: 'cancelled_waiting',
        leaseId,
      });
      return {
        result: {
          ...(entry ? resultOf(entry, EXIT_NOT_STARTED) : emptyResult(leaseId, 'cancelled_waiting')),
          exitCode: EXIT_NOT_STARTED,
          adopted: requested.adopted,
        },
      };
    }
    // Two parents that each wait for a nested operation could hold each other's capacity for good.
    let beside = operations.read().operations[lease.waitsBeside?.leaseId];
    let { agingMs } = operations.policy();
    if (beside && Date.now() - lease.waitsBeside.since >= agingMs) {
      await operations.release(leaseId, { exitReason: 'cancelled_waiting' }, holder);
      throw Object.assign(new Error(`This runs inside operation ${beside.leaseId} (${beside.profile}), and the host had no capacity beside it for ${Math.round(agingMs / 1000)} s`
        + `${lease.wait ? ` (${lease.wait.detail})` : ''}. It was not started, so that the outer operation can go on.`), { code: 'nested_lease' });
    }
    let reason = lease.wait ? `${lease.wait.reason}:${lease.wait.dimension ?? ''}` : null;
    if (reason && reason !== lastReason) {
      lastReason = reason;
      onEvent({
        type: 'waiting',
        leaseId,
        wait: lease.wait,
      });
    }
    if (Date.now() - lastNotice >= queueNoticeMs) {
      lastNotice = Date.now();
      onEvent({
        type: 'still_waiting',
        leaseId,
        waitedMs: Date.now() - lease.requestedAt,
        wait: lease.wait,
      });
    }
    await waitForWake(operations.dir, heartbeatMs, abort);
    operations.invalidate();
    lease = await operations.heartbeat(leaseId, { holder });
    // An equal request adopted the lease while this process could not report: it runs the operation, unless it left too.
    if (!lease && (operations.read().operations[leaseId] || operations.history().some(entry => entry.leaseId === leaseId))) {
      let result = await waitForDuplicate({ active: { leaseId, state: 'adopted by an equal request' } }, operations, { onEvent, recheckMs, abort });
      return result ? { result } : null;
    }
  }
  if (!lease) {
    return {
      result: {
        ...emptyResult(leaseId, 'lease_lost'),
        exitCode: EXIT_NOT_STARTED,
      },
    };
  }
  return {
    lease,
    adopted: requested.adopted,
  };
}

/**
 * Did an operation end only because its requester went away before the start? A cancel of the lease is a decision.
 * @param {object} entry history entry
 * @returns {boolean}
 */
function leftBeforeStart(entry) {
  if (entry.startedAt) return false;
  return ['abandoned_waiting', 'abandoned_granted'].includes(entry.exitReason)
    || (entry.exitReason === 'cancelled_waiting' && !entry.cancelRequested);
}

/**
 * Another request with the same key runs or ran: wait for its result instead of running twice.
 * @param {{active?: object, finished?: object}} duplicate
 * @param {OperationLedger} operations
 * @param {{onEvent: Function, recheckMs: number, abort?: AbortSignal}} options
 * @returns {Promise<OperationResult|null>} null when the other request left before its operation started
 */
async function waitForDuplicate(duplicate, operations, { onEvent, recheckMs, abort }) {
  let finished = duplicate.finished ?? null;
  let leaseId = duplicate.active?.leaseId ?? finished?.leaseId;
  onEvent({
    type: 'duplicate',
    leaseId,
    state: duplicate.active?.state ?? 'finished',
    shared: Boolean(duplicate.shared),
  });
  if (duplicate.shared) {
    return {
      ...emptyResult(leaseId, 'shared_running'),
      exitCode: 0,
      duplicate: true,
    };
  }
  while (!finished) {
    if (abort?.aborted) return emptyResult(leaseId, 'cancelled_waiting');
    await waitForWake(operations.dir, recheckMs, abort);
    // Nobody else may look at the lease of a holder that was killed.
    await operations.reconcile();
    let active = operations.read().operations[leaseId];
    if (active?.state === 'waiting' && active.holderLost) return null;
    finished = operations.history().find(entry => entry.leaseId === leaseId) ?? null;
    if (!finished && !operations.read().operations[leaseId]) {
      finished = operations.history().find(entry => entry.leaseId === leaseId) ?? null;
      if (!finished) return emptyResult(leaseId, 'lease_lost');
    }
    if (finished && leftBeforeStart(finished)) return null;
  }
  return {
    ...resultOf(finished, finished.exitCode, { duplicate: true }),
    exitReason: 'duplicate_finished',
    exitCode: finished.exitCode,
  };
}

/**
 * Execution and cleanup of a granted operation lease: the command in its own process group, the tree
 * sampler (peak RSS and CPU, sampling gaps), the heartbeat, stop on cancel or execution timeout, cleanup of
 * what is left of the owned tree, and the release with its history entry.
 *
 * @module agent-pool/operations/operation-execution
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { checkoutCommit } from './checkout-commit.js';
import { WAKE_FILE } from './operation-ledger.js';
import { identityOf, ownedProcessCount, signalOwnedTree, treeMembers, treeUsage } from './process-identity.js';
import { serviceDecision } from './shared-services.js';

/** Exit status when the command never started (cancelled while waiting). */
export const EXIT_NOT_STARTED = 75;
/** Exit status of an execution timeout (as timeout(1)). */
export const EXIT_TIMEOUT = 124;
/** Exit status of a cancel of a running operation. */
export const EXIT_CANCELLED = 130;

const SIGNAL_NUMBERS = {
  SIGHUP: 1,
  SIGINT: 2,
  SIGKILL: 9,
  SIGTERM: 15,
};

/**
 * @typedef {object} OperationResult
 * @property {string|null} leaseId
 * @property {string} exitReason success, failed, signal, timeout, cancelled, cancelled_waiting, spawn_error, duplicate_finished
 * @property {number|null} exitCode the command's code, or EXIT_* for timeout, cancel and not started
 * @property {string|null} signal
 * @property {number|null} queueMs
 * @property {number|null} execMs
 * @property {number|null} cleanupMs
 * @property {object|null} usage peak RSS and CPU, CPU seconds, samples and sampling gaps
 * @property {object|null} cleanup what was left of the tree and what was signalled
 * @property {string|null} commit the commit it ran on; null when the checkout was not clean before and after it
 * @property {string|null} startCommit the commit of the checkout when it started; null when that was not clean
 * @property {boolean} duplicate the result is another request's with the same key
 * @property {boolean} adopted this request took over a waiter whose holder was gone
 */

/**
 * @param {number} ms
 * @param {{unref?: boolean}} [options] an unref'd delay does not keep the process alive
 * @returns {Promise<void>}
 */
export function delay(ms, { unref = false } = {}) {
  return new Promise((resolve) => {
    let timer = setTimeout(resolve, ms);
    if (unref) timer.unref();
  });
}

/**
 * Wait until the wake file changes, `ms` passes, or `abort` fires.
 * @param {string} dir
 * @param {number} ms
 * @param {AbortSignal} [abort]
 * @returns {Promise<void>}
 */
export function waitForWake(dir, ms, abort) {
  return new Promise((resolve) => {
    let watcher = null;
    let finish = () => {
      clearTimeout(timer);
      watcher?.close();
      abort?.removeEventListener('abort', finish);
      resolve();
    };
    let timer = setTimeout(finish, ms);
    try {
      watcher = fs.watch(dir, (_event, file) => {
        if (!file || file === WAKE_FILE) finish();
      });
      watcher.on('error', () => {});
    } catch {
      watcher = null;
    }
    abort?.addEventListener('abort', finish, { once: true });
  });
}

/**
 * Identity of a process from the table, retried briefly (a just-spawned process may not be listed yet).
 * @param {number} pid
 * @param {() => import('./process-identity.js').ProcessTable} readTable
 * @returns {Promise<import('./process-identity.js').ProcessIdentity|null>}
 */
export async function identityFor(pid, readTable) {
  for (let attempt = 0; attempt < 5; attempt++) {
    let row = readTable().rows.get(pid);
    if (row) return identityOf(row);
    await delay(50);
  }
  return null;
}

/**
 * @param {string|null} leaseId
 * @param {string} exitReason
 * @returns {OperationResult}
 */
export function emptyResult(leaseId, exitReason) {
  return {
    leaseId,
    exitReason,
    exitCode: null,
    signal: null,
    queueMs: null,
    execMs: null,
    cleanupMs: null,
    usage: null,
    cleanup: null,
    commit: null,
    startCommit: null,
    duplicate: false,
    adopted: false,
  };
}

/**
 * @param {object|null} entry history entry
 * @param {number|null} exitCode
 * @param {{duplicate?: boolean, adopted?: boolean}} [flags]
 * @returns {OperationResult}
 */
export function resultOf(entry, exitCode, { duplicate = false, adopted = false } = {}) {
  if (!entry) return emptyResult(null, 'lease_lost');
  return {
    leaseId: entry.leaseId,
    exitReason: entry.exitReason,
    exitCode,
    signal: entry.signal,
    queueMs: entry.queueMs,
    execMs: entry.execMs,
    cleanupMs: entry.cleanupMs,
    usage: entry.usage,
    cleanup: entry.cleanup,
    commit: entry.commit ?? null,
    startCommit: entry.startCommit ?? null,
    duplicate,
    adopted,
  };
}

/**
 * Read the commit of the checkout while the lease stays alive. A cancel ends the read.
 * @param {object} context
 * @returns {Promise<{commit: string|null, cancelled: boolean}>}
 */
async function readCommit({ cwd, leaseId, operations, heartbeatMs, abort }) {
  let reading = new AbortController();
  let cancel = () => reading.abort();
  if (abort?.aborted) cancel();
  abort?.addEventListener('abort', cancel, { once: true });
  let beat = setInterval(async () => {
    let lease = await operations.heartbeat(leaseId).catch(() => undefined);
    if (lease?.cancelRequestedAt) cancel();
  }, heartbeatMs);
  try {
    let commit = await checkoutCommit(cwd, { signal: reading.signal });
    return {
      commit,
      cancelled: reading.signal.aborted,
    };
  } finally {
    clearInterval(beat);
    abort?.removeEventListener('abort', cancel);
  }
}

/**
 * Execution and cleanup of a granted lease.
 * @param {object} context
 * @returns {Promise<OperationResult>}
 */
export async function execute(context) {
  let { argv, cwd, env, stdio, leaseId, holder, operations, readTable, timeoutMs, cleanupGraceMs, heartbeatMs, sampleMs, abort, onEvent, adopted, commandHash } = context;
  let start = await readCommit(context);
  let held = await operations.heartbeat(leaseId, { holder });
  if (!held) {
    onEvent({
      type: 'lease_lost',
      leaseId,
    });
    return {
      ...emptyResult(leaseId, 'lease_lost'),
      exitCode: EXIT_NOT_STARTED,
      adopted,
    };
  }
  if (start.cancelled || held.cancelRequestedAt) {
    let entry = await operations.release(leaseId, { exitReason: 'cancelled_waiting' }, holder);
    onEvent({
      type: 'cancelled_waiting',
      leaseId,
    });
    return resultOf(entry, EXIT_NOT_STARTED, { adopted });
  }
  let child;
  try {
    child = spawn(argv[0], argv.slice(1), {
      cwd,
      env,
      stdio,
      detached: true,
    });
  } catch (error) {
    let entry = await operations.release(leaseId, { exitReason: 'spawn_error', exitCode: null });
    onEvent({
      type: 'spawn_error',
      leaseId,
      message: error.message,
    });
    return resultOf(entry, 127, { adopted });
  }
  // Run time is measured from the spawn to the exit event, not from the ledger writes around them (each
  // reads the process table first, which takes tens of milliseconds on a loaded host).
  let spawnedAt = Date.now();
  let exited = new Promise((resolve) => {
    child.once('error', error => resolve({ code: null, signal: null, error, at: Date.now() }));
    child.once('exit', (code, signal) => resolve({ code, signal, error: null, at: Date.now() }));
  });
  if (!Number.isInteger(child.pid)) {
    let outcome = await exited;
    let entry = await operations.release(leaseId, { exitReason: 'spawn_error', exitCode: null });
    onEvent({
      type: 'spawn_error',
      leaseId,
      message: outcome.error?.message ?? 'no process',
    });
    return resultOf(entry, 127, { adopted });
  }
  let identity = (await identityFor(child.pid, readTable)) ?? {
    pid: child.pid,
    startedAt: Date.now(),
    name: path.basename(argv[0]),
  };
  let tree = {
    rootPid: child.pid,
    pgid: child.pid,
    startedAt: identity.startedAt,
    name: identity.name,
    identity,
    descendants: [],
  };
  let refused = null;
  let running = await operations.markRunning(leaseId, tree, spawnedAt, { holder }).catch((error) => {
    refused = error;
    return null;
  });
  if (!running) {
    // Nothing runs without a reservation: the tree that was just started stops again.
    onEvent({
      type: 'lease_lost',
      leaseId,
    });
    let cleanup = await cleanupTree(tree, readTable, cleanupGraceMs, Date.now());
    if (!cleanup.remaining) await exited;
    if (refused) {
      await operations.release(leaseId, { exitReason: 'cancelled' }, holder).catch(() => null);
      throw refused;
    }
    return {
      ...emptyResult(leaseId, 'lease_lost'),
      exitCode: EXIT_CANCELLED,
      cleanup,
      adopted,
    };
  }
  onEvent({
    type: 'started',
    leaseId,
    pid: child.pid,
  });

  let usage = {
    peakRssMb: 0,
    peakCpuPct: 0,
    cpuSeconds: 0,
    peakProcesses: 0,
    samples: 0,
    samplingGaps: 0,
    maxGapMs: 0,
  };
  let lastSampleAt = null;
  let descendants = new Map();
  let sample = () => {
    let table;
    try {
      table = readTable();
    } catch {
      return null;
    }
    let now = table.readAt;
    if (lastSampleAt !== null) {
      let gap = now - lastSampleAt;
      usage.maxGapMs = Math.max(usage.maxGapMs, gap);
      if (gap > sampleMs * 2) usage.samplingGaps += 1;
    }
    lastSampleAt = now;
    let members = treeMembers(tree, table);
    let current = treeUsage(members);
    usage.samples += 1;
    usage.peakRssMb = Math.max(usage.peakRssMb, Math.round(current.rssMb));
    usage.peakCpuPct = Math.max(usage.peakCpuPct, Math.round(current.cpuPct));
    usage.peakProcesses = Math.max(usage.peakProcesses, current.processes);
    usage.cpuSeconds = Math.max(usage.cpuSeconds, Math.round(current.cpuSeconds * 10) / 10);
    for (let row of members) {
      if (row.pid !== tree.rootPid && row.pgid !== tree.pgid) descendants.set(row.pid, identityOf(row));
    }
    tree.descendants = [...descendants.values()];
    return table;
  };

  let stopRequested = null;
  let stop = (reason) => {
    if (stopRequested) return;
    stopRequested = {
      reason,
      at: Date.now(),
    };
    let table = sample() ?? readTable();
    signalOwnedTree(tree, 'SIGTERM', table);
    onEvent({
      type: 'stopping',
      leaseId,
      reason,
    });
  };
  let onAbort = () => stop('cancelled');
  abort?.addEventListener('abort', onAbort, { once: true });
  if (abort?.aborted) onAbort();
  let timeoutTimer = Number.isFinite(timeoutMs) && timeoutMs > 0 ? setTimeout(() => stop('timeout'), timeoutMs) : null;
  let rootDone = false;
  let sampler = (async () => {
    let lastBeat = Date.now();
    let service = {
      idleSince: null,
    };
    let draining = false;
    while (!rootDone) {
      sample();
      if (Date.now() - lastBeat >= heartbeatMs) {
        lastBeat = Date.now();
        let lease = await operations.heartbeat(leaseId, {
          usage: { ...usage },
          descendants: tree.descendants,
        }).catch(() => undefined);
        if (lease?.share) {
          let decision = serviceDecision(lease, service, Date.now());
          if (decision.draining && !draining) {
            draining = true;
            onEvent({
              type: 'draining',
              leaseId,
              consumers: lease.consumers.length,
            });
          }
          if (decision.stop) stop(decision.stop);
        } else if (lease?.cancelRequestedAt) stop('cancelled');
      }
      await Promise.race([delay(Math.min(sampleMs, heartbeatMs), { unref: true }), exited]);
    }
  })();

  let outcome = await exited;
  rootDone = true;
  clearTimeout(timeoutTimer);
  abort?.removeEventListener('abort', onAbort);
  await sampler;
  let exitedAt = outcome.at;
  await operations.markCleanup(leaseId, exitedAt);

  // Cleanup clock: whatever of the owned tree outlived the root.
  let cleanup = await cleanupTree(tree, readTable, cleanupGraceMs, stopRequested ? stopRequested.at : exitedAt, {
    stopped: Boolean(stopRequested),
  });
  let cleanedAt = Date.now();
  // A run that changed its checkout, or was stopped, proves nothing about the commit.
  let commit = start.commit && !stopRequested && (await readCommit(context)).commit === start.commit ? start.commit : null;
  let exitReason;
  let exitCode;
  if (stopRequested?.reason === 'idle_timeout') {
    exitReason = 'idle_timeout';
    exitCode = 0;
  } else if (stopRequested?.reason === 'timeout') {
    exitReason = 'timeout';
    exitCode = EXIT_TIMEOUT;
  } else if (stopRequested) {
    exitReason = 'cancelled';
    exitCode = EXIT_CANCELLED;
  } else if (outcome.error) {
    exitReason = 'spawn_error';
    exitCode = 127;
  } else if (outcome.signal) {
    exitReason = 'signal';
    exitCode = 128 + (SIGNAL_NUMBERS[outcome.signal] ?? 0);
  } else {
    exitCode = outcome.code ?? 1;
    exitReason = exitCode === 0 ? 'success' : 'failed';
  }
  let entry = await operations.release(leaseId, {
    exitReason,
    exitCode,
    signal: outcome.signal ?? null,
    exitedAt,
    cleanedAt,
    usage,
    cleanup,
    commit,
    startCommit: start.commit,
    commandHash,
  });
  onEvent({
    type: 'finished',
    leaseId,
    exitReason,
    exitCode,
  });
  return resultOf(entry, exitCode, { adopted });
}

/**
 * Stop what is left of an owned tree: wait for it to end by itself until the grace from `since` passes,
 * SIGTERM it, then SIGKILL what still runs after a second short grace.
 * @param {object} tree
 * @param {() => import('./process-identity.js').ProcessTable} readTable
 * @param {number} graceMs
 * @param {number} since
 * @param {{stopped?: boolean}} [options] `stopped`: the operation was told to stop, so recorded descendants that left
 *   its group end too. After a normal exit they may go on: an operation inside this one has a lease of its own.
 * @returns {Promise<{remainingAtExit: number, signalled: boolean, forced: boolean, remaining: number}>}
 */
export async function cleanupTree(tree, readTable, graceMs, since, { stopped = false } = {}) {
  let members = () => (stopped ? ownedProcessCount(tree, readTable()) : treeMembers(tree, readTable()).length);
  let remainingAtExit = members();
  let result = {
    remainingAtExit,
    signalled: false,
    forced: false,
    remaining: remainingAtExit,
  };
  if (!remainingAtExit) return result;
  let table = readTable();
  let sent = signalOwnedTree(tree, 'SIGTERM', table);
  result.signalled = sent.group || sent.descendants.length > 0;
  let deadline = Math.max(Date.now() + 200, since + graceMs);
  while (Date.now() < deadline) {
    result.remaining = members();
    if (!result.remaining) return result;
    await delay(100);
  }
  let sentKill = signalOwnedTree(tree, 'SIGKILL', readTable());
  result.forced = sentKill.group || sentKill.descendants.length > 0;
  await delay(100);
  result.remaining = members();
  return result;
}

/**
 * Stop the tree of an orphaned lease (its holder is gone) for an explicit cancel: only while the recorded
 * root or group is still the same process tree (start identity), never by PID alone.
 * @param {object} lease the lease as stored
 * @param {() => import('./process-identity.js').ProcessTable} readTable
 * @param {number} [graceMs]
 * @returns {Promise<{stopped: boolean, cleanup?: object}>}
 */
export async function stopOrphanedTree(lease, readTable, graceMs = 5000) {
  let tree = lease?.process;
  if (lease?.state !== 'orphaned' || !tree) return { stopped: false };
  let table = readTable();
  if (!ownedProcessCount(tree, table)) return { stopped: false };
  let cleanup = await cleanupTree(tree, readTable, graceMs, Date.now(), { stopped: true });
  return {
    stopped: true,
    cleanup,
  };
}

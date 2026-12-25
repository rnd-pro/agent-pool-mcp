/**
 * One attempt of an invocation under an operation lease: inline adapters wait, run and release here
 * (admission.js); process adapters run through runOperation (#55) with the same clocks. Both count the
 * dispatch when the lease is granted and report a status the core maps to the record.
 *
 * @module agent-pool/capabilities/attempts
 */
import fs from 'node:fs';
import path from 'node:path';

import { requiredMode, strictestMode } from '../isolation/isolation-modes.js';
import { childEnvProblems, isFixtureProgram, isIsolationMode } from '../isolation/path-guard.js';
import { runOperation } from '../operations/operation-runner.js';
import { HARNESS_PROFILES } from '../runtime/paths.js';
import { admitInline, pickSlotKey, runUnderLease } from './admission.js';
import { writeRecord } from './records.js';

/**
 * @typedef {object} AttemptOutcome
 * @property {'success'|'failed'|'cancelled'|'timeout'|'refused'} status `refused`: isolation blocked it before launch
 * @property {import('../isolation/isolation-modes.js').IsolationDecision|null} [isolation] required and effective mode
 * @property {string|null} [leaseId]
 * @property {number|null} [queueMs]
 * @property {number|null} [execMs]
 * @property {string|null} [error]
 * @property {boolean} [transient]
 * @property {Array<{path: string, mime?: string}>} [files]
 * @property {object|null} [result]
 */

/** Adapter dispatches per resource id in this process (tests and demos count paid submissions here). */
export const adapterDispatches = new Map();

function countDispatch(record, resourceId, dir) {
  record.dispatched += 1;
  record.state = 'running';
  adapterDispatches.set(resourceId, (adapterDispatches.get(resourceId) ?? 0) + 1);
  writeRecord(dir, record);
}

function onLeaseEvent(record, dir, event) {
  if (event.type === 'requested') {
    record.lease = event.leaseId;
    writeRecord(dir, record);
  } else if (event.type === 'waiting') {
    record.wait = {
      reason: event.wait?.reason ?? null,
      dimension: event.wait?.dimension ?? null,
      position: event.wait?.position ?? null,
    };
    writeRecord(dir, record);
  }
}

function missingOutputs(files) {
  return files.filter(file => !fs.existsSync(file.path)).map(file => path.basename(file.path));
}

/**
 * The isolation of an in-process adapter: it runs in this process, so it gets this process's mode; a
 * profile that requires more is refused before the lease.
 *
 * @param {object} operations the operation ledger
 * @param {string} profileName
 * @returns {import('../isolation/isolation-modes.js').IsolationDecision}
 */
export function inProcessIsolation(operations, profileName) {
  let profile = operations.policy().profiles[profileName];
  let isolated = isIsolationMode();
  let required = requiredMode({
    configured: profile?.isolation,
    test: Boolean(profile?.test) || isolated,
  });
  let effective = isolated ? 'isolated' : 'standard';
  let enough = strictestMode(required.mode, effective) === effective;
  return {
    required: required.mode,
    effective: enough ? effective : null,
    why: required.why,
    blocked: enough ? null : 'in_process',
    detail: enough ? null : `The ${profileName} profile requires ${required.mode}; an in-process adapter runs in this process's ${effective} mode.`,
  };
}

/** @returns {Promise<AttemptOutcome>} */
export async function inlineAttempt(context, adapter, record, { operations, dir, request, recheckMs, attempt }) {
  let resource = context.resource;
  let isolation = inProcessIsolation(operations, resource.operationProfile);
  if (isolation.blocked) {
    return {
      status: 'refused',
      error: isolation.detail,
      isolation,
    };
  }
  let admitted = await admitInline({
    operations,
    resource,
    key: `${record.invocation}:${attempt}`,
    labels: {
      project: record.projectId,
      taskId: record.taskId,
      runId: record.runId,
      label: `${record.capability} ${resource.id}`,
      priority: record.route.priority ?? undefined,
    },
    abort: request.signal,
    recheckMs,
    onEvent: event => onLeaseEvent(record, dir, event),
    isolation,
  });
  if (admitted.cancelled) {
    return {
      status: 'cancelled',
      leaseId: admitted.lease?.leaseId,
    };
  }
  if (!admitted.lease) {
    return {
      status: 'failed',
      error: 'The operation lease was lost before the grant.',
    };
  }
  let run = await runUnderLease({
    operations,
    lease: admitted.lease,
    timeoutMs: resource.limits.timeoutS * 1000,
    abort: request.signal,
    recheckMs,
    run: (signal) => {
      countDispatch(record, resource.id, dir);
      return adapter.run({
        ...context,
        signal,
      });
    },
  });
  let base = {
    leaseId: admitted.lease.leaseId,
    queueMs: admitted.queueMs,
    execMs: run.execMs,
    isolation,
  };
  if (run.stop === 'lease_lost') {
    return {
      ...base,
      status: 'failed',
      error: run.started
        ? 'The operation lease was lost while the adapter ran, so it was stopped; it may have had an effect.'
        : 'The operation lease was lost before the adapter started; nothing ran.',
    };
  }
  if (run.stop) {
    return {
      ...base,
      status: run.stop,
    };
  }
  if (run.error) {
    return {
      ...base,
      status: 'failed',
      error: String(run.error.message ?? run.error).slice(0, 300),
      transient: Boolean(/** @type {any} */ (run.error).transient),
    };
  }
  let missing = missingOutputs(run.value.files);
  if (missing.length) {
    return {
      ...base,
      status: 'failed',
      error: `The adapter reported missing outputs: ${missing.join(', ')}`,
    };
  }
  return {
    ...base,
    status: 'success',
    files: run.value.files,
    result: run.value.result ?? null,
  };
}

const PROCESS_STATUS = {
  success: 'success',
  cancelled: 'cancelled',
  cancelled_waiting: 'cancelled',
  timeout: 'timeout',
};

/** @returns {Promise<AttemptOutcome>} */
export async function processAttempt(context, adapter, record, { operations, dir, request, recheckMs, attempt }) {
  let resource = context.resource;
  let command = adapter.command(context);
  let env = {
    ...process.env,
    ...(command.env ?? {}),
  };
  // An isolated run (src/isolation) starts no child that would leave its isolation.
  let isolation = isIsolationMode() ? childEnvProblems(env, { profiles: [...HARNESS_PROFILES] }) : [];
  if (isolation.length) {
    return {
      status: 'failed',
      error: `Isolation: ${isolation.join('; ')}; the command was not started.`,
    };
  }
  let leaseId = null;
  let slot = pickSlotKey(operations, resource);
  let result = await runOperation({
    argv: command.argv,
    cwd: context.workDir,
    env,
    profile: resource.operationProfile,
    // A real provider CLI (not a stub of the run) in a test is an end-to-end run: Sandbox is required.
    isolation: {
      externalCli: Boolean(adapter.externalCli) && !isFixtureProgram(command.argv[0]),
    },
    overrides: {
      exclusive: [
        slot.key,
      ],
    },
    key: `${record.invocation}:${attempt}`,
    project: record.projectId,
    taskId: record.taskId,
    runId: record.runId,
    label: `${record.capability} ${resource.id}`,
    priority: record.route.priority ?? undefined,
    timeoutMs: resource.limits.timeoutS * 1000,
    stdio: 'ignore',
    abort: request.signal,
    recheckMs,
    operations,
    onEvent: (event) => {
      if (event.type === 'requested') {
        leaseId = event.leaseId;
        slot.done();
      }
      if (event.type === 'granted') countDispatch(record, resource.id, dir);
      onLeaseEvent(record, dir, event);
    },
  }).finally(slot.done);
  let base = {
    leaseId: leaseId ?? result.leaseId,
    queueMs: result.queueMs,
    execMs: result.execMs,
    isolation: result.isolation ?? null,
  };
  if (result.isolation?.blocked) {
    return {
      ...base,
      status: 'refused',
      error: result.isolation.detail ?? `Isolation blocked the run (${result.isolation.blocked}).`,
    };
  }
  let status = /** @type {AttemptOutcome['status']} */ (PROCESS_STATUS[result.exitReason] ?? 'failed');
  if (status !== 'success') {
    return {
      ...base,
      status,
      error: status === 'failed' ? `The command ended with ${result.exitReason} (exit ${result.exitCode ?? 'none'}).` : null,
    };
  }
  let missing = missingOutputs(command.outputs);
  if (missing.length) {
    return {
      ...base,
      status: 'failed',
      error: `The command exited cleanly without ${missing.join(', ')}.`,
    };
  }
  return {
    ...base,
    status: 'success',
    files: command.outputs,
    result: null,
  };
}

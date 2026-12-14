/**
 * Isolation admission of an operation, before it asks for a lease: the required mode from its profile, the
 * test minimum, real external CLIs and risky flags (isolation/isolation-modes.js), the child environment that
 * provides it, and a refusal recorded in the operation history when it cannot be provided. A refused
 * operation never gets a lease and never starts.
 *
 * Isolated operations get their own registered root (isolation/isolated-run.js) unless the caller already
 * runs inside one (a test preload, a review script); the root is released when the operation has ended.
 *
 * @module agent-pool/operations/isolation-admission
 */
import crypto from 'node:crypto';

import { prepareIsolatedChild } from '../isolation/isolated-run.js';
import { admitIsolation, requiredMode } from '../isolation/isolation-modes.js';
import { ISOLATION_ENV, isIsolationMode } from '../isolation/path-guard.js';
import { HARNESS_CLEAR_VARIABLES, HARNESS_PATH_VARIABLES, HARNESS_PROFILES, harnessIsolatedEnv } from '../runtime/harness-isolation.js';
import { historyEntry, keyHash, sanitizeLabel } from './operation-records.js';

/** Exit status of an operation refused before launch (sysexits EX_NOPERM). */
export const EXIT_REFUSED = 77;

const NO_PROCESS = Object.freeze({
  argv: [],
  execArgv: [],
});

/**
 * @typedef {object} IsolationRequest
 * @property {string} [mode] a mode asked for by the caller (raises the requirement, never lowers it)
 * @property {boolean} [externalCli] the operation runs a real external CLI
 * @property {boolean} [risky]
 */

/**
 * @param {object} input
 * @param {import('./profiles.js').HostResourcesPolicy} input.policy
 * @param {string} input.profileName
 * @param {NodeJS.ProcessEnv} input.env the environment the caller would give the command
 * @param {string} input.cwd
 * @param {IsolationRequest} [input.isolation]
 * @param {string|null} [input.runId]
 * @returns {Promise<{decision: import('../isolation/isolation-modes.js').IsolationDecision, env: NodeJS.ProcessEnv, release: () => void}>}
 */
export async function admitOperation({ policy, profileName, env, cwd, isolation = {}, runId = null }) {
  let profile = policy.profiles[profileName];
  let required = requiredMode({
    configured: profile?.isolation,
    test: Boolean(profile?.test) || isIsolationMode(env, NO_PROCESS),
    externalCli: isolation.externalCli,
    risky: isolation.risky,
    requested: isolation.mode,
  });
  let childEnv = env;
  let release = () => {};
  if (required.mode === 'isolated' && !env[ISOLATION_ENV.root]) {
    let child = await prepareIsolatedChild({
      owner: 'agent-pool-op',
      runId: runId ?? `op-${process.pid}-${crypto.randomBytes(3).toString('hex')}`,
      profiles: [...HARNESS_PROFILES],
      prefix: 'agent-pool-op',
      clearEnv: [...HARNESS_CLEAR_VARIABLES],
      productEnv: harnessIsolatedEnv,
      base: env,
    });
    childEnv = child.env;
    release = child.release;
  }
  let decision = admitIsolation({
    required,
    childEnv,
    cwd,
    profiles: [...HARNESS_PROFILES],
    pathVariables: [...HARNESS_PATH_VARIABLES],
    parentEnv: env,
  });
  if (decision.blocked) {
    release();
    return {
      decision,
      env,
      release: () => {},
    };
  }
  return {
    decision,
    env: childEnv,
    release,
  };
}

/**
 * Record a refused operation in the bounded history, where Runtime Control shows it with its reason.
 * @param {import('./operation-ledger.js').OperationLedger} operations
 * @param {object} request
 * @param {string} request.profile
 * @param {import('./profiles.js').ResourceVector} request.vector
 * @param {string|null} [request.project]
 * @param {string|null} [request.taskId]
 * @param {string|null} [request.agentId]
 * @param {string|null} [request.runId]
 * @param {string|null} [request.label]
 * @param {string|null} [request.command]
 * @param {number} [request.priority]
 * @param {import('../isolation/isolation-modes.js').IsolationDecision} decision
 * @returns {Promise<object>} the history entry
 */
export async function recordRefusal(operations, request, decision) {
  let { value } = await operations.transact((_operations, { now, history }) => {
    let entry = historyEntry({
      leaseId: `refused-${now.toString(36)}-${crypto.randomBytes(3).toString('hex')}`,
      keyHash: keyHash(crypto.randomUUID()),
      profile: request.profile,
      vector: request.vector,
      project: request.project ?? null,
      taskId: request.taskId ?? null,
      agentId: request.agentId ?? null,
      runId: request.runId ?? null,
      label: sanitizeLabel(request.label),
      command: sanitizeLabel(request.command),
      priority: Number.isFinite(request.priority) ? request.priority : 1,
      host: operations.host,
      requestedAt: now,
      isolation: decision,
    }, {
      exitReason: 'refused_isolation',
      exitCode: EXIT_REFUSED,
    }, now);
    history.push(entry);
    return entry;
  });
  return value;
}

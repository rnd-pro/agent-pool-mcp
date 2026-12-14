/**
 * Isolation admission of an operation, before it asks for a lease: the required mode from its profile, the
 * test minimum, real external CLIs and risky flags (isolation/isolation-modes.js), the child environment that
 * provides it, and a refusal recorded in the operation history when it cannot be provided. A refused
 * operation never gets a lease and never starts.
 *
 * Isolated operations get their own registered root (isolation/isolated-run.js) unless the caller already
 * runs inside one (a test preload, a review script); the root is released when the operation has ended.
 * Sandbox operations always get their own root, which the OS sandbox backend confines the command to
 * (isolation/sandbox/sandbox-admission.js); the launch is the backend's wrapped command.
 *
 * @module agent-pool/operations/isolation-admission
 */
import crypto from 'node:crypto';

import { prepareIsolatedChild } from '../isolation/isolated-run.js';
import { admitIsolation, availableModes, requiredMode } from '../isolation/isolation-modes.js';
import { ISOLATION_ENV, isIsolationMode } from '../isolation/path-guard.js';
import { ISOLATION_NAMES, admitSandboxRun } from '../isolation/sandbox/sandbox-admission.js';
import { sandboxBackend } from '../isolation/sandbox/sandbox-backend.js';
import { resolveSandboxPolicy } from '../isolation/sandbox/sandbox-policy.js';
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
 * @property {string[]} [passEnv] variables of the caller's environment a Sandbox run gets besides the isolated
 *   ones (secret-like names only when the profile's Sandbox policy allows `explicit` secrets)
 */

/**
 * @typedef {object} Admission
 * @property {import('../isolation/isolation-modes.js').IsolationDecision} decision
 * @property {NodeJS.ProcessEnv} env the command's environment
 * @property {string[]|null} argv the command to start (wrapped by the sandbox backend), null when unchanged
 * @property {string|null} cwd its working folder, null when unchanged
 * @property {number|null} timeoutMs the Sandbox policy's lifetime
 * @property {() => string|null} verify re-check before spawn (the sandbox profile)
 * @property {() => void} release
 */

const NOT_CHANGED = Object.freeze({
  argv: null,
  cwd: null,
  timeoutMs: null,
  verify: () => null,
});

/**
 * @param {object} input
 * @param {import('./profiles.js').HostResourcesPolicy} input.policy
 * @param {string} input.profileName
 * @param {NodeJS.ProcessEnv} input.env the environment the caller would give the command
 * @param {string|null} [input.cwd] null: the caller's folder, or the run's home in a Sandbox run
 * @param {string[]} [input.argv] the command (a Sandbox run checks and wraps it)
 * @param {number[]} [input.ports] leased loopback ports
 * @param {IsolationRequest} [input.isolation]
 * @param {string|null} [input.runId]
 * @param {import('../isolation/sandbox/sandbox-backend.js').SandboxBackend} [input.backend]
 * @returns {Promise<Admission>}
 */
export async function admitOperation({ policy, profileName, env, cwd = null, argv = [], ports = [], isolation = {}, runId = null, backend = sandboxBackend(env) }) {
  let profile = policy.profiles[profileName];
  let required = requiredMode({
    configured: profile?.isolation,
    test: Boolean(profile?.test) || isIsolationMode(env, NO_PROCESS),
    externalCli: isolation.externalCli,
    risky: isolation.risky,
    requested: isolation.mode,
  });
  let modes = availableModes({ backend });
  let checks = {
    required,
    cwd: cwd ?? process.cwd(),
    profiles: [...HARNESS_PROFILES],
    pathVariables: [...HARNESS_PATH_VARIABLES],
    parentEnv: env,
    modes,
  };
  if (!modes[required.mode]?.available) {
    return {
      ...NOT_CHANGED,
      decision: admitIsolation({ ...checks, childEnv: env }),
      env,
      release: () => {},
    };
  }
  let sandboxed = required.mode === 'sandbox';
  let childEnv = env;
  let root = env[ISOLATION_ENV.root] ?? null;
  let release = () => {};
  if (sandboxed || (required.mode === 'isolated' && !root)) {
    let child = await prepareIsolatedChild({
      owner: 'agent-pool-op',
      runId: runId ?? `op-${process.pid}-${crypto.randomBytes(3).toString('hex')}`,
      profiles: [...HARNESS_PROFILES],
      prefix: sandboxed ? 'agent-pool-sandbox' : 'agent-pool-op',
      clearEnv: [...HARNESS_CLEAR_VARIABLES],
      productEnv: harnessIsolatedEnv,
      base: env,
    });
    childEnv = child.env;
    root = child.root;
    release = child.release;
  }
  let decision = admitIsolation({
    ...checks,
    childEnv,
    cwd: sandboxed ? cwd ?? undefined : checks.cwd,
  });
  let blocked = (refused) => {
    release();
    return {
      ...NOT_CHANGED,
      decision: refused,
      env,
      release: () => {},
    };
  };
  if (decision.blocked) return blocked(decision);
  if (!sandboxed) {
    return {
      ...NOT_CHANGED,
      decision,
      env: childEnv,
      release,
    };
  }
  let sandboxPolicy = resolveSandboxPolicy(profile?.sandbox);
  let admitted = admitSandboxRun({
    decision,
    backend,
    spec: {
      root: /** @type {string} */ (root),
      env: childEnv,
      isolationNames: [...ISOLATION_NAMES, ...Object.keys(harnessIsolatedEnv(String(childEnv.HOME)))],
      argv,
      cwd,
      policy: sandboxPolicy,
      ports,
      passEnv: isolation.passEnv ?? [],
      profiles: [...HARNESS_PROFILES],
    },
  });
  if (!admitted.launch) return blocked(admitted.decision);
  return {
    decision: admitted.decision,
    env: admitted.launch.env,
    argv: admitted.launch.argv,
    cwd: admitted.launch.cwd,
    timeoutMs: sandboxPolicy.lifetimeMs,
    verify: admitted.launch.verify,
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

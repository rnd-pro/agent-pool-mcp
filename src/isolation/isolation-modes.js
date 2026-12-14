/**
 * Isolation modes of an operation and the admission check that decides, before anything starts, whether it
 * may run:
 *
 * - `standard`: ordinary work on the real profile;
 * - `isolated`: a private root with HOME, XDG and the isolation variables inside it, the in-process write and
 *   login Keychain guards inherited by every Node.js child, a refusing `security` first on PATH, and real
 *   profile paths refused (path-guard.js, keychain-guard.js). Automatic minimum for tests;
 * - `sandbox`: OS isolation on top of `isolated` (sandbox/sandbox-backend.js; macOS Seatbelt first), required
 *   for end-to-end runs with real external CLIs and for risky operations. Available only while the backend's
 *   host probe passes; each run is then prepared and checked by a canary (sandbox/sandbox-admission.js).
 *   Without a backend a run that requires it is refused before launch, never downgraded.
 *
 * The admission fails closed: an unavailable required mode, an ambiguous path (relative, `~`, unresolvable)
 * or a child environment that could reach a real profile or the login Keychain blocks the run with a reason
 * code and a message; nothing is spawned and nothing is written.
 *
 * Product-neutral: the caller names its profile folders and path variables.
 *
 * @module agent-pool/isolation/isolation-modes
 */
import path from 'node:path';

import { hasKeychainShim } from './keychain-guard.js';
import { checkDestination, childEnvProblems, isIsolationMode } from './path-guard.js';
import { sandboxBackend } from './sandbox/sandbox-backend.js';

export const ISOLATION_MODES = Object.freeze([
  'standard',
  'isolated',
  'sandbox',
]);

const RANK = Object.freeze({
  standard: 0,
  isolated: 1,
  sandbox: 2,
});

/** @typedef {'standard'|'isolated'|'sandbox'} IsolationMode */

/**
 * @typedef {'sandbox_unavailable'|'sandbox_refused'|'ambiguous_path'|'real_profile'|'login_keychain'|'child_env'|'unknown_mode'} BlockReason
 */

/**
 * @typedef {object} IsolationDecision
 * @property {IsolationMode} required
 * @property {IsolationMode|null} effective the mode the run gets; null when blocked
 * @property {string[]} why what raised the requirement (`profile`, `test`, `external_cli`, `risky`, `requested`)
 * @property {BlockReason|null} blocked
 * @property {string|null} detail
 * @property {object} [sandbox] the Sandbox backend's record of the run: backend, profile hash, network, canary,
 *   or the backend's refusal reason (sandbox/sandbox-admission.js)
 */

/**
 * @param {unknown} mode
 * @returns {mode is IsolationMode}
 */
export function isIsolationModeName(mode) {
  return ISOLATION_MODES.includes(/** @type {any} */ (mode));
}

/**
 * @param {...(string|null|undefined)} modes
 * @returns {IsolationMode}
 */
export function strictestMode(...modes) {
  return /** @type {IsolationMode} */ (modes.filter(isIsolationModeName).reduce((best, mode) => (RANK[mode] > RANK[best] ? mode : best), 'standard'));
}

/**
 * Modes this host can provide now. Sandbox follows the OS sandbox backend's host probe (cached).
 * @param {{backend?: import('./sandbox/sandbox-backend.js').SandboxBackend}} [options]
 * @returns {Record<IsolationMode, {available: boolean, reason: string|null, probe?: import('./sandbox/sandbox-backend.js').ProbeResult}>}
 */
export function availableModes({ backend = sandboxBackend() } = {}) {
  // Probed on first read, so Standard and Isolated admissions never wait for the host probe.
  let probed = null;
  let probe = () => (probed ??= backend.probe());
  return {
    standard: {
      available: true,
      reason: null,
    },
    isolated: {
      available: true,
      reason: null,
    },
    sandbox: {
      get available() {
        return probe().ok;
      },
      get reason() {
        let result = probe();
        return result.ok ? null : `${result.detail} (${result.reason}); runs that require Sandbox are refused before launch.`;
      },
      get probe() {
        return probe();
      },
    },
  };
}

/**
 * The required mode: the strictest of the configured mode, the test minimum, real external CLIs in a test
 * (end-to-end), risky operations and an explicit request. A request can raise the mode, never lower it.
 * @param {object} input
 * @param {string} [input.configured] the operation profile's mode
 * @param {boolean} [input.test] a test (or a run started inside an isolated run)
 * @param {boolean} [input.externalCli] it runs a real external CLI
 * @param {boolean} [input.risky]
 * @param {string} [input.requested]
 * @returns {{mode: IsolationMode, why: string[]}}
 */
export function requiredMode({ configured, test = false, externalCli = false, risky = false, requested }) {
  let raised = [
    ['profile', isIsolationModeName(configured) ? configured : 'standard'],
    ['test', test ? 'isolated' : 'standard'],
    ['external_cli', test && externalCli ? 'sandbox' : 'standard'],
    ['risky', risky ? 'sandbox' : 'standard'],
    ['requested', isIsolationModeName(requested) ? requested : 'standard'],
  ];
  let mode = strictestMode(...raised.map(([, value]) => value));
  return {
    mode,
    why: raised.filter(([, value]) => value === mode && value !== 'standard').map(([name]) => name),
  };
}

/**
 * Ambiguous values of path variables: relative paths and `~` forms that a child would resolve against an
 * unknown working folder or home.
 * @param {NodeJS.ProcessEnv} env
 * @param {string[]} names
 * @returns {string[]} the variable names
 */
export function ambiguousPathVariables(env, names) {
  return ['HOME', 'TMPDIR', ...names].filter((name) => {
    let value = env[name];
    if (value === undefined || value === '') return false;
    return value.startsWith('~') || !path.isAbsolute(value);
  });
}

/**
 * Decide the isolation of one run before it starts. For Sandbox this is the isolated part and the backend's
 * availability; the caller then prepares the run with the backend (sandbox/sandbox-admission.js).
 * @param {object} input
 * @param {{mode: IsolationMode, why: string[]}} input.required
 * @param {NodeJS.ProcessEnv} input.childEnv the environment the run would get
 * @param {string} [input.cwd] its working folder
 * @param {string[]} input.profiles real-profile folders (path-guard.js)
 * @param {string[]} [input.pathVariables] product variables that hold paths
 * @param {NodeJS.ProcessEnv} [input.parentEnv]
 * @param {ReturnType<typeof availableModes>} [input.modes]
 * @returns {IsolationDecision}
 */
export function admitIsolation({ required, childEnv, cwd, profiles, pathVariables = [], parentEnv = process.env, modes = availableModes() }) {
  let decision = (blocked, detail, effective = null) => ({
    required: required.mode,
    effective,
    why: required.why,
    blocked,
    detail,
  });
  if (!isIsolationModeName(required.mode)) return decision('unknown_mode', `Unknown isolation mode "${required.mode}".`);
  if (!modes[required.mode].available) return decision(required.mode === 'sandbox' ? 'sandbox_unavailable' : 'unknown_mode', modes[required.mode].reason);
  if (required.mode === 'standard') return decision(null, null, isIsolationMode(childEnv, { argv: [], execArgv: [] }) ? 'isolated' : 'standard');
  let ambiguous = ambiguousPathVariables(childEnv, pathVariables);
  if (ambiguous.length) return decision('ambiguous_path', `Ambiguous path in ${ambiguous.join(', ')} (relative or ~); an isolated run needs absolute paths.`);
  for (let name of ['HOME', 'TMPDIR', ...pathVariables]) {
    let value = childEnv[name];
    if (!value) continue;
    let check = checkDestination(value, {
      profiles,
      env: childEnv,
      proc: { argv: [], execArgv: [] },
    });
    if (!check.ok) return decision('real_profile', `${name}: ${check.message}`);
  }
  if (cwd) {
    let check = checkDestination(cwd, {
      profiles,
      env: childEnv,
      proc: { argv: [], execArgv: [] },
    });
    if (!check.ok && ['real-profile', 'symlink-alias'].includes(check.code)) return decision('real_profile', `Working folder: ${check.message}`);
  }
  let problems = childEnvProblems(childEnv, {
    profiles,
    pathVariables,
    parentEnv: {
      ...parentEnv,
      TEST_ISOLATION_MARKER: '1',
    },
  });
  if (problems.length) return decision('child_env', `The child environment would leave isolation: ${problems.join('; ')}.`);
  if (!hasKeychainShim(childEnv)) return decision('login_keychain', 'The child PATH does not start with the refusing security shim, so a child could reach the login Keychain.');
  return decision(null, null, required.mode === 'sandbox' ? 'sandbox' : 'isolated');
}

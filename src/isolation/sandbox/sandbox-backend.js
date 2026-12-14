/**
 * The replaceable OS sandbox behind the Sandbox isolation mode. Orchestration (isolation-modes.js, the
 * operation admission and runner) only sees this interface; OS details stay in the backend module:
 *
 * - `probe()`: whether the host can provide the sandbox now (cached), with each check and a refusal reason;
 * - `prepareRun(spec)`: the profile of one run, checked by a canary under the exact launch, and the launch
 *   itself (argv, environment, working folder), or a refusal with a reason. Never a weaker fallback.
 *
 * The first backend is macOS Seatbelt (seatbelt-backend.js). Other platforms report `platform-unsupported`.
 * AGENT_POOL_SANDBOX_BACKEND=none switches the backend off (it can only take Sandbox away, never add it).
 *
 * @module agent-pool/isolation/sandbox/sandbox-backend
 */
import { createSeatbeltBackend } from './seatbelt-backend.js';

/**
 * @typedef {object} ProbeCheck
 * @property {string} name
 * @property {boolean} ok
 * @property {string} detail
 */

/**
 * @typedef {object} ProbeResult
 * @property {boolean} ok
 * @property {string} backend
 * @property {string|null} reason refusal code when not ok
 * @property {string|null} detail
 * @property {ProbeCheck[]} checks
 * @property {number} checkedAt
 * @property {number} ms
 */

/**
 * @typedef {object} RunSpec
 * @property {string} root the isolated run root (isolated-run.js)
 * @property {NodeJS.ProcessEnv} env the isolated child environment
 * @property {string[]} isolationNames variables the isolation layer set in `env`
 * @property {string[]} argv
 * @property {string|null} [cwd]
 * @property {import('./sandbox-policy.js').SandboxPolicy} policy
 * @property {number[]} [ports] leased loopback ports
 * @property {string[]} [passEnv] further variable names passed to the run
 * @property {string[]} profiles real-profile folders (path-guard.js), denied in full
 */

/**
 * @typedef {object} PreparedRun
 * @property {true} ok
 * @property {string[]} argv the wrapped command
 * @property {NodeJS.ProcessEnv} env
 * @property {string} cwd
 * @property {() => string|null} verify re-check before spawn; a problem refuses the run
 * @property {object} summary what Runtime Control shows (backend, profile hash, network, canary)
 */

/**
 * @typedef {{ok: false, reason: string, detail: string, summary?: object}} Refusal
 */

/**
 * @typedef {object} SandboxBackend
 * @property {string} name
 * @property {(options?: {force?: boolean}) => ProbeResult} probe
 * @property {(spec: RunSpec) => PreparedRun|Refusal} prepareRun
 */

/**
 * @param {string} reason
 * @param {string} detail
 * @returns {SandboxBackend}
 */
export function unavailableBackend(reason, detail) {
  let probe = () => ({
    ok: false,
    backend: 'none',
    reason,
    detail,
    checks: [],
    checkedAt: Date.now(),
    ms: 0,
  });
  return {
    name: 'none',
    probe,
    prepareRun: () => ({
      ok: false,
      reason,
      detail,
    }),
  };
}

let seatbelt = null;

/**
 * The sandbox backend of this host.
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string} [platform]
 * @returns {SandboxBackend}
 */
export function sandboxBackend(env = process.env, platform = process.platform) {
  if (env.AGENT_POOL_SANDBOX_BACKEND === 'none') return unavailableBackend('backend-disabled', 'The OS sandbox backend is switched off on this host (AGENT_POOL_SANDBOX_BACKEND=none).');
  if (platform !== 'darwin') return unavailableBackend('platform-unsupported', `No OS sandbox backend for ${platform} yet; runs that require Sandbox are refused before launch.`);
  seatbelt ??= createSeatbeltBackend();
  return seatbelt;
}

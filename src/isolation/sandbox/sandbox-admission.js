/**
 * Sandbox part of a run's admission, after the isolated part (isolation-modes.js admitIsolation): the backend
 * prepares the run (profile, canary, launch) from the profile's Sandbox policy. A refusal blocks the run with
 * `sandbox_refused` and the backend's reason; nothing falls back to a weaker mode.
 *
 * @module agent-pool/isolation/sandbox/sandbox-admission
 */
import { ISOLATION_ENV } from '../path-guard.js';

/** Variables the isolation layer sets for a child (isolated-run.js), passed into the sandbox. */
export const ISOLATION_NAMES = Object.freeze([
  'USERPROFILE',
  'XDG_CONFIG_HOME',
  'XDG_STATE_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  ISOLATION_ENV.root,
  ISOLATION_ENV.marker,
  ISOLATION_ENV.runId,
  ISOLATION_ENV.protect,
]);

/**
 * @param {object} input
 * @param {import('../isolation-modes.js').IsolationDecision} input.decision the admitted isolated part
 * @param {import('./sandbox-backend.js').SandboxBackend} input.backend
 * @param {import('./sandbox-backend.js').RunSpec} input.spec
 * @returns {{decision: import('../isolation-modes.js').IsolationDecision, launch: import('./sandbox-backend.js').PreparedRun|null}}
 */
export function admitSandboxRun({ decision, backend, spec }) {
  let prepared = backend.prepareRun(spec);
  if (!prepared.ok) {
    return {
      decision: {
        ...decision,
        effective: null,
        blocked: 'sandbox_refused',
        detail: `${prepared.detail} (${prepared.reason})`,
        sandbox: {
          backend: backend.name,
          ...prepared.summary,
          reason: prepared.reason,
        },
      },
      launch: null,
    };
  }
  return {
    decision: {
      ...decision,
      effective: 'sandbox',
      sandbox: prepared.summary,
    },
    launch: prepared,
  };
}

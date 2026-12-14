/**
 * The Sandbox policy of an operation profile (`profiles.<name>.sandbox` in the host resources policy): what a
 * sandboxed run may read, write and reach. Backend-neutral data; a backend (sandbox-backend.js) turns it into
 * an OS profile.
 *
 * - `network`: `offline` (no network at all) or `local` (loopback on the run's leased ports only);
 * - `readPaths`: absolute project and runtime inputs the run may read inside the account home (everything else
 *   in the home is unreadable);
 * - `writePaths`: folders inside the run root the run may write, besides its home and temp;
 * - `mcp`: `none` (no MCP endpoint variables reach the run) or `run-local` (MCP servers the run starts itself);
 * - `secrets`: `none` (a secret-like variable refuses the run) or `explicit` (only variables the caller names);
 *   the login Keychain is never reachable;
 * - `lifetimeMs`: execution limit of the run (null: the caller's limit);
 * - `cleanup`: `last-consumer` removes the run root after the last consumer (test-env-registry.js).
 *
 * @module agent-pool/isolation/sandbox/sandbox-policy
 */
import path from 'node:path';

export const NETWORK_MODES = Object.freeze([
  'offline',
  'local',
]);

export const MCP_MODES = Object.freeze([
  'none',
  'run-local',
]);

export const SECRET_MODES = Object.freeze([
  'none',
  'explicit',
]);

export const CLEANUP_MODES = Object.freeze([
  'last-consumer',
]);

/**
 * @typedef {object} SandboxPolicy
 * @property {'offline'|'local'} network
 * @property {string[]} readPaths
 * @property {string[]} writePaths
 * @property {'none'|'run-local'} mcp
 * @property {'none'|'explicit'} secrets
 * @property {number|null} lifetimeMs
 * @property {'last-consumer'} cleanup
 */

/** @type {Readonly<SandboxPolicy>} */
export const DEFAULT_SANDBOX_POLICY = Object.freeze({
  network: 'offline',
  readPaths: Object.freeze([]),
  writePaths: Object.freeze([]),
  mcp: 'none',
  secrets: 'none',
  lifetimeMs: null,
  cleanup: 'last-consumer',
});

/**
 * Credential folders and files under the account home a sandboxed run can never read or write, even when a
 * read path contains them (besides the harness profiles and the keychains).
 */
export const CREDENTIAL_PATHS = Object.freeze([
  '.ssh',
  '.aws',
  '.gnupg',
  '.netrc',
  '.docker',
  '.kube',
  '.npmrc',
  '.git-credentials',
  '.password-store',
  '.config/gh',
  '.config/gcloud',
]);

/** Variables of a sandboxed run besides the isolation ones: locale and terminal only. */
export const BASE_ENV_NAMES = Object.freeze([
  'PATH',
  'HOME',
  'TMPDIR',
  'USER',
  'LOGNAME',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TERM',
  'TZ',
]);

const SECRET_NAME = /(KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL|AUTH|COOKIE|SESSION)/i;
const MCP_NAME = /^(MCP_|AGENT_PORTAL_PORT$|AGENT_PORTAL_URL$|PORTAL_MCP_)/;
const WRITE_NAME = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const RESERVED_WRITE = new Set([
  'home',
  'tmp',
  'sandbox',
  'bin',
]);

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * @param {unknown} value
 * @returns {string[]}
 */
function pathList(value) {
  let list = Array.isArray(value) ? value : String(value ?? '').split(/[\n,]/);
  return [...new Set(list.map(item => String(item ?? '').trim()).filter(Boolean))];
}

/**
 * The effective policy of a profile: defaults with the configured values on top.
 * @param {unknown} configured
 * @param {SandboxPolicy} [base]
 * @returns {SandboxPolicy}
 */
export function resolveSandboxPolicy(configured, base = DEFAULT_SANDBOX_POLICY) {
  let value = isObject(configured) ? /** @type {Record<string, any>} */ (configured) : {};
  let lifetime = Number(value.lifetimeMs);
  return {
    network: NETWORK_MODES.includes(value.network) ? value.network : base.network,
    readPaths: value.readPaths === undefined ? [...base.readPaths] : pathList(value.readPaths),
    writePaths: value.writePaths === undefined ? [...base.writePaths] : pathList(value.writePaths),
    mcp: MCP_MODES.includes(value.mcp) ? value.mcp : base.mcp,
    secrets: SECRET_MODES.includes(value.secrets) ? value.secrets : base.secrets,
    lifetimeMs: value.lifetimeMs === null ? null : Number.isFinite(lifetime) && lifetime > 0 ? lifetime : base.lifetimeMs,
    cleanup: CLEANUP_MODES.includes(value.cleanup) ? value.cleanup : base.cleanup,
  };
}

/**
 * Problems of a configured policy, for the editor's validation (`label` prefixes each message).
 * @param {unknown} configured
 * @param {string} label
 * @returns {string[]}
 */
export function sandboxPolicyErrors(configured, label) {
  if (configured === undefined) return [];
  if (!isObject(configured)) return [`${label}: must be an object`];
  let value = /** @type {Record<string, any>} */ (configured);
  let errors = [];
  let oneOf = (field, list) => {
    if (value[field] !== undefined && !list.includes(value[field])) errors.push(`${label}.${field}: must be one of ${list.join(', ')}`);
  };
  oneOf('network', NETWORK_MODES);
  oneOf('mcp', MCP_MODES);
  oneOf('secrets', SECRET_MODES);
  oneOf('cleanup', CLEANUP_MODES);
  for (let item of value.readPaths === undefined ? [] : pathList(value.readPaths)) {
    if (!path.isAbsolute(item) || item.includes('..')) errors.push(`${label}.readPaths: "${item}" must be an absolute path without ..`);
  }
  for (let item of value.writePaths === undefined ? [] : pathList(value.writePaths)) {
    if (!WRITE_NAME.test(item) || RESERVED_WRITE.has(item)) errors.push(`${label}.writePaths: "${item}" must be a folder name inside the run root (not ${[...RESERVED_WRITE].join(', ')})`);
  }
  if (value.lifetimeMs !== undefined && value.lifetimeMs !== null) {
    let lifetime = Number(value.lifetimeMs);
    if (!Number.isInteger(lifetime) || lifetime < 1000) errors.push(`${label}.lifetimeMs: must be a whole number of at least 1000`);
  }
  return errors;
}

/**
 * @param {string} name
 * @returns {boolean}
 */
export function isSecretName(name) {
  return SECRET_NAME.test(name);
}

/**
 * The environment of a sandboxed run: the base names, the isolation and product variables the caller set
 * under the run root, and the names the caller passes explicitly. Everything else is dropped.
 * @param {object} input
 * @param {NodeJS.ProcessEnv} input.env the isolated child environment (isolated-run.js)
 * @param {string[]} input.isolationNames variables the isolation layer set (markers, XDG, product paths)
 * @param {string[]} [input.passEnv] further names the caller passes
 * @param {SandboxPolicy} input.policy
 * @returns {{ok: true, env: NodeJS.ProcessEnv} | {ok: false, reason: string, detail: string}}
 */
export function sandboxEnv({ env, isolationNames, passEnv = [], policy }) {
  let secret = passEnv.filter(name => isSecretName(name));
  if (secret.length && policy.secrets === 'none') {
    return {
      ok: false,
      reason: 'secret-env-refused',
      detail: `The profile allows no secrets, but the run passes ${secret.join(', ')}.`,
    };
  }
  let mcp = passEnv.filter(name => MCP_NAME.test(name));
  if (mcp.length && policy.mcp === 'none') {
    return {
      ok: false,
      reason: 'mcp-env-refused',
      detail: `The profile allows no MCP endpoints, but the run passes ${mcp.join(', ')}.`,
    };
  }
  let kept = {};
  for (let name of [...BASE_ENV_NAMES, ...isolationNames, ...passEnv]) {
    if (env[name] !== undefined) kept[name] = env[name];
  }
  return {
    ok: true,
    env: kept,
  };
}

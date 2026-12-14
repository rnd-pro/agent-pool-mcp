/**
 * In-process write guard for isolation mode (see path-guard.js). Once installed, every mutating `node:fs`
 * call (sync, callback and promise forms, including named ESM imports) whose destination is inside a real
 * profile, directly or through a symlink, throws a PathGuardError before anything is written. Test code
 * that writes with raw `fs` (the class of the original incident) is covered, not only the product's stores.
 *
 * Installed only in isolation mode, so normal runs never pay for or depend on it. Product modules install it
 * as a side effect of importing their path helpers, which every test reaches before its first write; the
 * isolation marker is then exported to the environment so children inherit the mode.
 *
 * Limits (see README.md in this folder): processes that do not load this module (other runtimes, native
 * code, a child with a scrubbed environment), worker threads that do not import it, and direct syscalls are
 * not covered. Those need OS isolation: a separate account, a sandbox profile or a container.
 *
 * @module agent-pool/isolation/write-guard
 */
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { fileURLToPath } from 'node:url';

import { installKeychainGuard } from './keychain-guard.js';
import { ISOLATION_ENV, PathGuardError, isIsolationMode, protectedHit } from './path-guard.js';

const STATE_KEY = Symbol.for('agent-pool.isolation.write-guard');

/** Mutating functions and the argument positions that hold destinations. */
const PATH_ARGS = {
  writeFile: [0],
  appendFile: [0],
  mkdir: [0],
  mkdtemp: [0],
  rm: [0],
  rmdir: [0],
  unlink: [0],
  rename: [0, 1],
  copyFile: [1],
  cp: [1],
  symlink: [1],
  link: [1],
  truncate: [0],
  chmod: [0],
  chown: [0],
  utimes: [0],
  open: [0],
};

const WRITE_FLAGS = fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND;

/**
 * @param {unknown} flags
 * @returns {boolean}
 */
function opensForWrite(flags) {
  if (flags === undefined || flags === null) return false;
  if (typeof flags === 'number') return (flags & WRITE_FLAGS) !== 0;
  return /[wa+]/.test(String(flags));
}

/**
 * @param {unknown} value
 * @returns {string|null}
 */
function pathOf(value) {
  if (typeof value === 'string') return value;
  if (value instanceof URL) return fileURLToPath(value);
  if (Buffer.isBuffer(value)) return value.toString();
  return null;
}

/**
 * @returns {{profiles: Set<string>, denied: object[]} | undefined}
 */
function guardState() {
  return /** @type {any} */ (globalThis)[STATE_KEY];
}

/**
 * @param {string} operation
 * @param {unknown[]} args
 * @param {number[]} positions
 */
function check(operation, args, positions) {
  let state = guardState();
  if (!state) return;
  for (let position of positions) {
    let target = pathOf(args[position]);
    if (!target) continue;
    let hit = protectedHit(target, [...state.profiles]);
    if (!hit) continue;
    let entry = {
      operation,
      path: target,
      code: hit.code,
      root: hit.root,
      at: Date.now(),
    };
    state.denied.push(entry);
    process.stderr.write(`[isolation] denied ${operation} ${target}: ${hit.code} (${hit.root})\n`);
    throw new PathGuardError(hit.code, `Isolation: ${operation} ${target} refused, inside the real profile ${hit.root}.`, entry);
  }
}

/**
 * @param {Record<string, any>} target
 * @param {string} name
 * @param {string} operation
 * @param {(args: unknown[]) => number[]} positionsOf
 * @param {boolean} promise
 */
function wrap(target, name, operation, positionsOf, promise) {
  let original = target[name];
  if (typeof original !== 'function' || original[STATE_KEY]) return;
  let wrapped = function (...args) {
    if (promise) {
      try {
        check(operation, args, positionsOf(args));
      } catch (error) {
        return Promise.reject(error);
      }
    } else {
      check(operation, args, positionsOf(args));
    }
    return original.apply(this, args);
  };
  Object.defineProperty(wrapped, STATE_KEY, { value: original });
  Object.defineProperty(wrapped, 'name', { value: name });
  target[name] = wrapped;
}

/**
 * Install the guard for these profile folders (idempotent; later calls add profiles), together with the
 * login Keychain guard (keychain-guard.js). Returns false outside isolation mode, where nothing is installed.
 * @param {object} options
 * @param {string[]} options.profiles real-profile folders relative to a home, e.g. `.agent-portal`
 * @param {string[]} [options.keychainPrograms] installed programs that may read the login Keychain themselves
 * @param {NodeJS.ProcessEnv} [options.env]
 * @returns {boolean}
 */
export function installWriteGuard({ profiles, keychainPrograms = [], env = process.env }) {
  if (!isIsolationMode(env)) return false;
  let state = guardState();
  if (state) {
    for (let profile of profiles) state.profiles.add(profile);
    installKeychainGuard(env, { programs: keychainPrograms });
    return true;
  }
  /** @type {any} */ (globalThis)[STATE_KEY] = {
    profiles: new Set(profiles),
    denied: [],
  };
  env[ISOLATION_ENV.marker] = '1';
  for (let [name, positions] of Object.entries(PATH_ARGS)) {
    let positionsOf = name === 'open'
      ? (/** @type {unknown[]} */ args) => (opensForWrite(args[1]) ? positions : [])
      : () => positions;
    wrap(fs, `${name}Sync`, `${name}Sync`, positionsOf, false);
    wrap(fs, name, name, positionsOf, false);
    wrap(fs.promises, name, `promises.${name}`, positionsOf, true);
  }
  wrap(fs, 'createWriteStream', 'createWriteStream', () => [0], false);
  syncBuiltinESMExports();
  installKeychainGuard(env, { programs: keychainPrograms });
  return true;
}

/** @returns {boolean} */
export function writeGuardInstalled() {
  return Boolean(guardState());
}

/**
 * Writes refused in this process so far (for reports; no file contents).
 * @returns {object[]}
 */
export function deniedWrites() {
  return [...(guardState()?.denied ?? [])];
}

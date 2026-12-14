/**
 * Login Keychain guard for isolation mode (see path-guard.js). Keychain items are not files, so the write
 * guard cannot see them: a test that stores a secret through `/usr/bin/security` changes the account's real
 * login Keychain whatever HOME says. In isolation mode this guard refuses that before anything starts:
 *
 * - `assertKeychainAllowed` for product code that is about to use the Keychain (secret stores);
 * - every `node:child_process` launch of `security` (by path or name, or inside a shell command) throws a
 *   PathGuardError with code `login-keychain` before the spawn, including named ESM imports;
 * - so does a launch of an installed program the caller names as one that may read the login Keychain itself
 *   (provider CLIs keep their credentials there), unless it is a fixture of the run (path-guard.js
 *   isFixtureProgram). Real CLIs in tests are end-to-end runs that need the Sandbox mode;
 * - a refusing `security` shim goes first on PATH (`writeKeychainShim`: in the run root for isolated runs and
 *   children, in a per-account temp folder when the guard activates in a direct test run), so a shell script
 *   or another runtime that looks the tool up by name is refused too.
 *
 * Importing this module installs the guard in isolation mode. Children inherit the denial with the isolation
 * variables. Limits: a non-Node child that runs
 * `/usr/bin/security` by absolute path, or calls the Security framework directly, is outside any in-process
 * guard; runs that may do that need OS isolation (the Sandbox mode).
 *
 * @module agent-pool/isolation/keychain-guard
 */
import childProcess from 'node:child_process';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { PathGuardError, isFixtureProgram, isIsolationMode, resolveProgram } from './path-guard.js';

const STATE_KEY = Symbol.for('agent-pool.isolation.keychain-guard');
const KEYCHAIN_TOOL = 'security';
const SHELLS = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'ksh',
  'fish',
]);
// `security` as a command word of a shell line, alone or at the end of a path (`/usr/bin/security`).
const SHELL_WORD = /(^|[\s;&|(`$'"])([^\s;&|()`'"]*\/)?security(?=$|[\s;&|)`'"])/;

/** Exit status of the refusing shim (the shell's "found but cannot execute"). */
export const SHIM_EXIT = 126;

/**
 * Whether a launch would run the Keychain tool: the program itself, or a shell whose command mentions it.
 * @param {unknown} file program path or name, or a shell command line
 * @param {unknown[]} [args]
 * @param {{shell?: unknown}} [options]
 * @returns {boolean}
 */
export function isKeychainCommand(file, args = [], options = {}) {
  let program = String(file ?? '');
  if (options?.shell) return SHELL_WORD.test(program);
  if (path.basename(program) === KEYCHAIN_TOOL) return true;
  if (!SHELLS.has(path.basename(program))) return false;
  return (Array.isArray(args) ? args : []).some(arg => SHELL_WORD.test(String(arg)));
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {boolean} true when this process (an isolated run) must not reach the login Keychain
 */
export function keychainDenied(env = process.env) {
  return isIsolationMode(env);
}

/**
 * @param {string} operation what was about to use the Keychain
 * @returns {PathGuardError}
 */
function denial(operation) {
  let message = `Isolation: ${operation} refused; an isolated run never reaches the login Keychain. Use a file secret store inside the isolation root.`;
  process.stderr.write(`[isolation] denied ${operation}: login-keychain\n`);
  guardState()?.denied.push({
    operation,
    code: 'login-keychain',
    at: Date.now(),
  });
  return new PathGuardError('login-keychain', message, { operation });
}

/**
 * Throw before a Keychain access in isolation mode; returns quietly otherwise.
 * @param {string} operation
 * @param {NodeJS.ProcessEnv} [env]
 */
export function assertKeychainAllowed(operation, env = process.env) {
  if (keychainDenied(env)) throw denial(operation);
}

/**
 * @param {string} name
 * @param {(args: unknown[]) => {file: unknown, args: unknown[], options: any}} launchOf
 */
function wrap(name, launchOf) {
  let original = /** @type {any} */ (childProcess)[name];
  if (typeof original !== 'function' || original[STATE_KEY]) return;
  let check = (args) => {
    let launch = launchOf(args);
    let program = path.basename(String(launch.file));
    if (isKeychainCommand(launch.file, launch.args, launch.options)) throw denial(`child_process.${name} ${program}`);
    if (launch.options?.shell || !guardState().programs.has(program)) return;
    let childEnv = launch.options?.env ?? process.env;
    let resolved = resolveProgram(String(launch.file), childEnv);
    if (resolved && !isFixtureProgram(resolved, childEnv)) throw denial(`child_process.${name} ${program} (an installed CLI that may read the login Keychain; it needs the Sandbox mode)`);
  };
  let wrapped = function (...args) {
    check(args);
    return original.apply(this, args);
  };
  let custom = original[promisify.custom];
  if (typeof custom === 'function') {
    Object.defineProperty(wrapped, promisify.custom, {
      value: (...args) => {
        try {
          check(args);
        } catch (error) {
          return Promise.reject(error);
        }
        return custom(...args);
      },
    });
  }
  Object.defineProperty(wrapped, STATE_KEY, { value: original });
  Object.defineProperty(wrapped, 'name', { value: name });
  /** @type {any} */ (childProcess)[name] = wrapped;
}

/**
 * @param {unknown[]} args `(file, args?, options?)` with optional args
 * @returns {{file: unknown, args: unknown[], options: any}}
 */
function fileLaunch(args) {
  let list = Array.isArray(args[1]) ? args[1] : [];
  let options = Array.isArray(args[1]) ? args[2] : args[1];
  return {
    file: args[0],
    args: list,
    options: options && typeof options === 'object' ? options : {},
  };
}

/**
 * @param {unknown[]} args `(command, options?)` run by a shell
 * @returns {{file: unknown, args: unknown[], options: any}}
 */
function shellLaunch(args) {
  return {
    file: args[0],
    args: [],
    options: {
      shell: true,
    },
  };
}

/** @returns {{denied: object[], programs: Set<string>}} */
function guardState() {
  return /** @type {any} */ (globalThis)[STATE_KEY];
}

/**
 * Install the child-process side of the guard (idempotent; later calls add programs). Returns false outside
 * isolation mode.
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{programs?: string[]}} [options] installed programs that may read the login Keychain themselves
 * @returns {boolean}
 */
export function installKeychainGuard(env = process.env, { programs = [] } = {}) {
  if (!keychainDenied(env)) return false;
  let state = guardState();
  if (state) {
    for (let program of programs) state.programs.add(program);
    return true;
  }
  /** @type {any} */ (globalThis)[STATE_KEY] = {
    denied: [],
    programs: new Set(programs),
  };
  for (let name of ['spawn', 'spawnSync', 'execFile', 'execFileSync']) wrap(name, fileLaunch);
  for (let name of ['exec', 'execSync']) wrap(name, shellLaunch);
  syncBuiltinESMExports();
  // A direct test run has no run root: children still find the refusing shim first on PATH.
  if (!hasKeychainShim(env)) {
    let uid = typeof process.getuid === 'function' ? process.getuid() : 'user';
    let shim = writeKeychainShim(path.join(os.tmpdir(), `test-isolation-keychain-${uid}`));
    env.PATH = [shim, env.PATH].filter(Boolean).join(path.delimiter);
  }
  return true;
}

// Every module that can reach the Keychain imports this one, so in isolation mode the guard is active before
// such a module runs, also in a test file run directly without a preload.
installKeychainGuard();

/**
 * Keychain accesses refused in this process so far (operation names only).
 * @returns {object[]}
 */
export function deniedKeychainAccesses() {
  return [...(guardState()?.denied ?? [])];
}

/**
 * A `security` stand-in that refuses, for the front of an isolated child's PATH.
 * @param {string} root the isolation root
 * @returns {string} the folder to put first on PATH
 */
export function writeKeychainShim(root) {
  let bin = path.join(root, 'bin');
  fs.mkdirSync(bin, { recursive: true, mode: 0o700 });
  let shim = path.join(bin, KEYCHAIN_TOOL);
  let content = `#!/bin/sh\necho "[isolation] login Keychain access refused in an isolated run" >&2\nexit ${SHIM_EXIT}\n`;
  try {
    if (fs.readFileSync(shim, 'utf8') === content) return bin;
  } catch {
    // not written yet
  }
  // Several test processes may share the folder: replace atomically, so none runs a half-written shim.
  let tmp = `${shim}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, content, { mode: 0o700 });
  fs.renameSync(tmp, shim);
  return bin;
}

/**
 * Whether PATH starts with a refusing shim folder written by writeKeychainShim.
 * @param {NodeJS.ProcessEnv} env
 * @returns {boolean}
 */
export function hasKeychainShim(env) {
  let first = String(env.PATH ?? '').split(path.delimiter)[0];
  if (!first) return false;
  try {
    return fs.readFileSync(path.join(first, KEYCHAIN_TOOL), 'utf8').includes('[isolation] login Keychain access refused');
  } catch {
    return false;
  }
}

/**
 * Path guard for isolated runs: decides whether this process may write a resolved destination.
 *
 * Library-style and product-neutral: Node.js built-ins only. The caller names its real-profile folders
 * (for example `.agent-portal`), relative to the account home. The account home comes from the operating
 * system account (`os.userInfo()`), never from HOME, which test setups move.
 *
 * Isolation mode is on when any of these holds (and is inherited by children through the environment):
 * - NODE_TEST_CONTEXT (set by `node --test` in every test process),
 * - TEST_ISOLATION_MARKER=1 or TEST_ISOLATION_ROOT (explicit opt-in for scripts, demos and other runners),
 * - `--test` in the Node.js flags, or an entry script named `*.test.js` / `*.spec.js` (direct runs).
 *
 * In isolation mode a destination is refused when it (or its real path) is inside a real profile, when the
 * isolation root is unsafe, or when it lies in an account home outside the isolation root and the system
 * temp folder (a fallback to the real home).
 * Outside isolation mode only the caller's own `base` containment is checked.
 *
 * @module agent-pool/isolation/path-guard
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const ISOLATION_ENV = Object.freeze({
  root: 'TEST_ISOLATION_ROOT',
  marker: 'TEST_ISOLATION_MARKER',
  runId: 'TEST_ISOLATION_RUN_ID',
  protect: 'TEST_ISOLATION_PROTECT',
  registry: 'TEST_ISOLATION_REGISTRY_DIR',
});

/** @typedef {'real-profile'|'symlink-alias'|'path-escape'|'missing-root'|'unsafe-root'|'outside-isolation'|'login-keychain'} GuardCode */

export class PathGuardError extends Error {
  /**
   * @param {GuardCode} code
   * @param {string} message
   * @param {Record<string, any>} [details]
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'PathGuardError';
    this.code = code;
    this.details = details;
  }
}

const TEST_ENTRY = /\.(test|spec)\.[cm]?[jt]s$/;
const SYSTEM_TEMP = canonicalPath(os.tmpdir());

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{argv?: string[], execArgv?: string[]}} [proc]
 * @returns {boolean}
 */
export function isIsolationMode(env = process.env, proc = process) {
  if (env.NODE_TEST_CONTEXT) return true;
  if (env[ISOLATION_ENV.marker] === '1' || env[ISOLATION_ENV.root]) return true;
  if ((proc.execArgv ?? []).includes('--test')) return true;
  return TEST_ENTRY.test(proc.argv?.[1] ?? '');
}

/** @returns {string|null} */
export function accountHome() {
  try {
    return canonicalPath(os.userInfo().homedir);
  } catch {
    return null;
  }
}

/**
 * Absolute path with every existing ancestor resolved through symlinks; the missing tail is appended as is.
 * @param {string} target
 * @returns {string}
 */
export function canonicalPath(target) {
  let resolved = path.resolve(target);
  let tail = [];
  let current = resolved;
  for (;;) {
    try {
      return path.join(fs.realpathSync.native(current), ...tail);
    } catch (error) {
      let parent = path.dirname(current);
      if (parent === current || !['ENOENT', 'ENOTDIR'].includes(error.code)) return resolved;
      tail.unshift(path.basename(current));
      current = parent;
    }
  }
}

/**
 * @param {string} child
 * @param {string} parent
 * @returns {boolean}
 */
export function isInside(child, parent) {
  let relative = path.relative(parent, child);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

/**
 * The account home plus every extra home listed in TEST_ISOLATION_PROTECT (sentinel homes of a proof run).
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string[]}
 */
export function protectedHomes(env = process.env) {
  return [accountHome(), ...String(env[ISOLATION_ENV.protect] || '').split(path.delimiter)]
    .filter(Boolean)
    .map(home => canonicalPath(home));
}

/**
 * Real-profile folders: each profile under the account home, plus under every extra home listed in
 * TEST_ISOLATION_PROTECT (sentinel homes of a proof run). The list only adds homes; it never removes the
 * account home.
 * @param {string[]} profiles folder or file names relative to a home, e.g. `.agent-portal`
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string[]}
 */
export function protectedRoots(profiles, env = process.env) {
  let roots = new Set();
  for (let home of protectedHomes(env)) {
    for (let profile of profiles) roots.add(path.join(home, profile));
  }
  return [...roots];
}

/**
 * The protected root that holds `target` (lexically or through symlinks), or null.
 * @param {string} target
 * @param {string[]} profiles
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{root: string, code: GuardCode}|null}
 */
export function protectedHit(target, profiles, env = process.env) {
  let lexical = path.resolve(target);
  let real = canonicalPath(lexical);
  for (let root of protectedRoots(profiles, env)) {
    if (isInside(lexical, root)) return { root, code: 'real-profile' };
    if (isInside(real, root)) return { root, code: 'symlink-alias' };
  }
  return null;
}

/**
 * Validate an isolation root: an existing, private directory of this account that is not a symlink, not a
 * filesystem root, and neither inside nor around the account home or a real profile.
 * @param {string} root
 * @param {string[]} profiles
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string} the canonical root
 */
export function validateIsolationRoot(root, profiles, env = process.env) {
  let unsafe = (reason) => new PathGuardError('unsafe-root', `Isolation root ${root} is unsafe: ${reason}.`, { root });
  if (!root || !path.isAbsolute(root)) throw unsafe('not an absolute path');
  let stat;
  try {
    stat = fs.lstatSync(root);
  } catch {
    throw new PathGuardError('missing-root', `Isolation root ${root} does not exist.`, { root });
  }
  if (stat.isSymbolicLink()) throw unsafe('it is a symlink');
  if (!stat.isDirectory()) throw unsafe('not a directory');
  if (typeof process.getuid === 'function' && stat.uid !== process.getuid()) throw unsafe('owned by another user');
  if (stat.mode & 0o022) throw unsafe('writable by group or others');
  let real = canonicalPath(root);
  if (path.parse(real).root === real) throw unsafe('a filesystem root');
  let home = accountHome();
  if (home && (isInside(home, real) || real === home)) throw unsafe('it contains the account home');
  for (let profileRoot of protectedRoots(profiles, env)) {
    if (isInside(real, profileRoot) || isInside(profileRoot, real)) throw unsafe(`it overlaps ${profileRoot}`);
  }
  return real;
}

/**
 * Check a destination before writing it.
 * @param {string} target
 * @param {object} options
 * @param {string[]} options.profiles real-profile folders (see protectedRoots)
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {string} [options.base] the destination must stay inside this folder (lexically and for real)
 * @param {boolean} [options.allowTemp=true] in isolation mode, also allow the system temp folder
 * @param {{argv?: string[], execArgv?: string[]}} [options.proc] process flags for the mode check
 * @returns {{ok: true, path: string, real: string, mode: 'isolation'|'normal'} | {ok: false, code: GuardCode, path: string, real: string, mode: 'isolation'|'normal', message: string}}
 */
export function checkDestination(target, { profiles, env = process.env, base, allowTemp = true, proc = process }) {
  let lexical = path.resolve(target);
  let real = canonicalPath(lexical);
  let mode = isIsolationMode(env, proc) ? 'isolation' : 'normal';
  let deny = (code, message) => ({
    ok: /** @type {false} */ (false),
    code,
    path: lexical,
    real,
    mode,
    message,
  });
  if (base) {
    if (!isInside(lexical, path.resolve(base))) return deny('path-escape', `${lexical} escapes ${base}.`);
    if (!isInside(real, canonicalPath(base))) return deny('symlink-alias', `${lexical} resolves to ${real}, outside ${base}.`);
  }
  if (mode === 'normal') {
    return {
      ok: true,
      path: lexical,
      real,
      mode,
    };
  }
  let hit = protectedHit(lexical, profiles, env);
  if (hit) return deny(hit.code, `Isolation: ${lexical} ${hit.code === 'symlink-alias' ? `resolves into` : 'is inside'} the real profile ${hit.root}.`);
  let rootValue = env[ISOLATION_ENV.root];
  let root = null;
  if (rootValue) {
    try {
      root = validateIsolationRoot(rootValue, profiles, env);
    } catch (error) {
      return deny(error.code, error.message);
    }
  }
  let allowed = [root, allowTemp ? SYSTEM_TEMP : null].filter(Boolean);
  let homes = protectedHomes(env);
  if (allowed.some(dir => isInside(real, dir)) || !homes.some(home => isInside(real, home) || isInside(lexical, home))) {
    return {
      ok: true,
      path: lexical,
      real,
      mode,
    };
  }
  if (!root) return deny('missing-root', `Isolation: ${lexical} is in the account home, outside the system temp folder, and no ${ISOLATION_ENV.root} is set.`);
  return deny('outside-isolation', `Isolation: ${lexical} is in the account home, outside the isolation root ${root}.`);
}

/**
 * `checkDestination` that throws a PathGuardError on refusal and returns the resolved path otherwise.
 * @param {string} target
 * @param {Parameters<typeof checkDestination>[1]} options
 * @returns {string}
 */
export function assertDestination(target, options) {
  let result = checkDestination(target, options);
  if (!result.ok) throw new PathGuardError(result.code, result.message, { path: result.path, real: result.real });
  return result.path;
}

/**
 * Environment for a child process of an isolated run: HOME, the XDG folders and the isolation variables
 * all point inside `root`, so the child and its own children resolve the same isolated destinations.
 * @param {object} options
 * @param {string} options.root canonical isolation root
 * @param {string} [options.runId]
 * @param {NodeJS.ProcessEnv} [options.base]
 * @param {Record<string, string>} [options.extra] product variables (also inside the root)
 * @returns {NodeJS.ProcessEnv}
 */
export function isolatedChildEnv({ root, runId, base = process.env, extra = {} }) {
  let home = path.join(root, 'home');
  return {
    ...base,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_STATE_HOME: path.join(home, '.local', 'state'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    [ISOLATION_ENV.root]: root,
    [ISOLATION_ENV.marker]: '1',
    ...(runId ? { [ISOLATION_ENV.runId]: runId } : {}),
    ...extra,
  };
}

/**
 * Problems of a child environment that would leave isolation: lost markers, a HOME that is the account
 * home or a real profile, and path variables pointing into a real profile.
 * @param {NodeJS.ProcessEnv} childEnv
 * @param {object} options
 * @param {string[]} options.profiles
 * @param {string[]} [options.pathVariables] product variables that hold paths
 * @param {NodeJS.ProcessEnv} [options.parentEnv]
 * @returns {string[]}
 */
export function childEnvProblems(childEnv, { profiles, pathVariables = [], parentEnv = process.env }) {
  let problems = [];
  if (isIsolationMode(parentEnv) && !isIsolationMode(childEnv, { argv: [], execArgv: [] })) problems.push('isolation markers are not inherited');
  let home = childEnv.HOME ? canonicalPath(childEnv.HOME) : null;
  if (!home) problems.push('HOME is unset (Node.js then falls back to the account home)');
  else if (home === accountHome()) problems.push('HOME is the account home');
  for (let name of ['HOME', ...pathVariables]) {
    let value = childEnv[name];
    if (value && protectedHit(value, profiles, childEnv)) problems.push(`${name} points into a real profile`);
  }
  return problems;
}

/**
 * The executable a launch of `program` would run: the path itself, or the first match on PATH.
 * @param {string} program
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string|null}
 */
export function resolveProgram(program, env = process.env) {
  let candidates = path.isAbsolute(program) || program.includes(path.sep)
    ? [path.resolve(program)]
    : String(env.PATH ?? '').split(path.delimiter).filter(Boolean).map(dir => path.join(dir, program));
  return candidates.find((candidate) => {
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }) ?? null;
}

/**
 * Whether a program is a disposable fixture of the current run (a stub CLI in the system temp folder or the
 * isolation root) rather than a real external CLI installed on the host.
 * @param {string} program a path or a name looked up on PATH
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {boolean}
 */
export function isFixtureProgram(program, env = process.env) {
  let found = resolveProgram(program, env);
  if (!found) return false;
  let real = canonicalPath(found);
  return [os.tmpdir(), env[ISOLATION_ENV.root]].filter(Boolean).some(dir => isInside(real, canonicalPath(String(dir))));
}

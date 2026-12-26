/**
 * What the shell commands of an agent run see of the installation that started it. A provider CLI needs the
 * installation's paths (its profile, and the state its hooks and MCP servers read), but it hands its whole
 * environment on to its shells, where a script or a test would work on the live state. So the paths are taken out
 * between the CLI and its shell, by the CLI's own means:
 * - Claude Code runs the script `CLAUDE_ENV_FILE` names before each shell command, and for nothing else. The script
 *   (claude-shell.sh) is a file of this package, trusted like the hook beside it; the names come in a variable.
 * - Codex sets `shell_environment_policy.set` for its shell commands, and for nothing else. The paths become empty
 *   there, which reads as unset. Filters would remove them, but they replace the `exclude` and `include_only` lists
 *   of the user's own configuration.
 * - Kimi Code has no such means, but its run needs none of the paths: it gets a home of its own, and the Portal's
 *   MCP server by URL.
 * OpenCode (its shells belong to a background service shared by all runs) and Antigravity have no means that holds
 * for one run and are left as they are. A provider CLI that an agent calls from its shell uses the user's default home.
 *
 * `agent-pool op` in such a shell must still use the ledger of the installation. RUN_HOST_ENV names a file with
 * the paths for it, in a private folder no sandboxed run may write to; only `adoptRunHost` reads that file.
 *
 * @module agent-pool/runner/shell-environment
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { isIsolationMode } from '../isolation/path-guard.js';
import { HARNESS_PATH_VARIABLES, RUN_HOST_ENV } from '../runtime/harness-isolation.js';

/** The variables that decide which ledger and which settings `agent-pool op` uses. */
const LEDGER_VARIABLES = Object.freeze([
  'AGENT_PORTAL_CONFIG_DIR',
  'PORTAL_CONFIG_PATH',
  'PORTAL_STATE_DIR',
  'AGENT_POOL_LEDGER_DIR',
]);

/** The homes of other CLIs: Codex and what it starts need none of them, and an empty one is no default to every CLI. */
const FOREIGN_HOMES = Object.freeze([
  'CLAUDE_CONFIG_DIR',
  'KIMI_CODE_HOME',
]);

const CLAUDE_SCRIPT = fileURLToPath(new URL('./claude-shell.sh', import.meta.url));

/**
 * The folder of the references, beside the global settings of the pool: outside the temporary folders and the
 * working directory, where a sandboxed run may write.
 */
function referenceDir() {
  return path.join(os.homedir(), '.config', 'agent-pool', 'run-host');
}

/**
 * Refuses anything another account or a link could have put in place.
 *
 * @param {string} target
 * @param {'isDirectory'|'isFile'} kind
 */
function assertPrivate(target, kind) {
  let stat = fs.lstatSync(target);
  let own = process.getuid === undefined || (stat.uid === process.getuid() && (stat.mode & 0o022) === 0);
  if (!stat[kind]() || !own) throw new Error(`${target} must be a real ${kind === 'isFile' ? 'file' : 'folder'} of this user that no one else can write to`);
}

function assertPrivateDir() {
  assertPrivate(path.dirname(referenceDir()), 'isDirectory');
  assertPrivate(referenceDir(), 'isDirectory');
}

/** @param {string} content */
function referenceFile(content) {
  return path.join(referenceDir(), `${crypto.createHash('sha256').update(content).digest('hex')}.json`);
}

/**
 * The content of a reference; its name is the hash of what the launch wrote, so a changed file is refused.
 *
 * @param {string} file
 * @returns {string}
 */
function readReference(file) {
  assertPrivateDir();
  assertPrivate(file, 'isFile');
  let content = fs.readFileSync(file, 'utf8');
  if (file !== referenceFile(content)) throw new Error(`${file} is not the file the launch wrote`);
  return content;
}

/** @param {string} content */
function writeReference(content) {
  let file = referenceFile(content);
  fs.mkdirSync(referenceDir(), {
    recursive: true,
    mode: 0o700,
  });
  assertPrivateDir();
  try {
    readReference(file);
  } catch {
    let draft = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}`;
    fs.writeFileSync(draft, content, {
      mode: 0o600,
      flag: 'wx',
    });
    fs.renameSync(draft, file);
  }
}

/**
 * The reference to the installation's paths for `agent-pool op`; nothing when they are the default ones. A run whose
 * reference cannot be written still starts, without the paths: `agent-pool op` then stops at the missing reference
 * and says why.
 *
 * @param {NodeJS.ProcessEnv} env
 * @returns {Record<string, string>}
 */
function runHostEnv(env) {
  let paths = Object.fromEntries(LEDGER_VARIABLES.filter(name => env[name]).map(name => [name, path.resolve(env[name])]));
  if (!Object.keys(paths).length) return {};
  let content = JSON.stringify(paths);
  try {
    writeReference(content);
  } catch (error) {
    console.error(`[agent-pool] agent-pool op will not work in the shells of this run: ${error.message}`);
  }
  return {
    [RUN_HOST_ENV]: referenceFile(content),
  };
}

/**
 * Environment of a Claude Code process whose shell commands do not see the installation's paths. Claude Code goes on
 * without a script it cannot read, so an unreadable one stops the launch here.
 *
 * @param {string[]} [names] further variables only the process itself needs
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Record<string, string>}
 */
export function claudeShellEnv(names = [], env = process.env) {
  fs.accessSync(CLAUDE_SCRIPT, fs.constants.R_OK);
  return {
    ...runHostEnv(env),
    CLAUDE_ENV_FILE: CLAUDE_SCRIPT,
    AGENT_POOL_SHELL_HIDDEN: [...HARNESS_PATH_VARIABLES, ...names].join(' '),
    ...(env.CLAUDE_ENV_FILE && env.CLAUDE_ENV_FILE !== CLAUDE_SCRIPT ? {
      AGENT_POOL_USER_ENV_FILE: env.CLAUDE_ENV_FILE,
    } : {}),
  };
}

/**
 * Environment and arguments of a Codex process whose shell commands do not see the installation's paths.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{env: Record<string, string|undefined>, args: string[]}}
 */
export function codexShellControls(env = process.env) {
  return {
    env: {
      ...runHostEnv(env),
      ...Object.fromEntries(FOREIGN_HOMES.map(name => [name, undefined])),
    },
    args: HARNESS_PATH_VARIABLES.filter(name => env[name] && !FOREIGN_HOMES.includes(name))
      .flatMap(name => ['-c', `shell_environment_policy.set.${name}=""`]),
  };
}

/**
 * The environment without the installation's paths, for a process that needs none of them itself.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {NodeJS.ProcessEnv}
 */
export function shellEnvironment(env = process.env) {
  let kept = {
    ...env,
    ...runHostEnv(env),
  };
  for (let name of HARNESS_PATH_VARIABLES) delete kept[name];
  return kept;
}

/**
 * Gives `agent-pool op` the ledger and settings of the installation that started the run. A test, a command with a
 * home of its own and one that names any of the paths itself keep theirs.
 *
 * @param {NodeJS.ProcessEnv} [env] changed in place
 * @returns {() => void} takes the paths out again, for a caller that goes on after the operation
 */
export function adoptRunHost(env = process.env) {
  let file = env[RUN_HOST_ENV];
  let ownPaths = LEDGER_VARIABLES.some(name => env[name]);
  if (!file || isIsolationMode(env) || ownPaths || path.dirname(file) !== referenceDir()) return () => {};
  let paths;
  try {
    paths = JSON.parse(readReference(file));
  } catch (error) {
    // Going on would use a second ledger, beside the one the other runs reserve in.
    throw new Error(`The paths of the Agent Pool that started this run cannot be read: ${error.message}`);
  }
  let names = LEDGER_VARIABLES.filter(name => typeof paths?.[name] === 'string' && path.isAbsolute(paths[name]));
  for (let name of names) env[name] = paths[name];
  return () => {
    for (let name of names) delete env[name];
  };
}

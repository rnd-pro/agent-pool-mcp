/**
 * What the shell commands of an agent run see of the installation that started it. A provider CLI needs the
 * installation's paths (its profile, and the state its hooks and MCP servers read), but it hands its whole
 * environment on to its shells, where a script or a test would work on the live state. So the paths are taken out
 * between the CLI and its shell, by the CLI's own means:
 * - Claude Code runs the script `CLAUDE_ENV_FILE` names before each shell command, and for nothing else;
 * - Codex applies `shell_environment_policy.filters` to its shell commands, and for nothing else;
 * - Kimi Code has no such means, but its run needs none of the paths: it gets a home of its own, and the Portal's
 *   MCP server by URL.
 * OpenCode (its shells belong to a background service shared by all runs) and Antigravity have no means that holds
 * for one run and are left as they are.
 *
 * `agent-pool op` in such a shell must still use the ledger of the installation. RUN_HOST_ENV names a file with
 * the paths for it: only `adoptRunHost` reads that file, and it is no path anything else could work on.
 *
 * @module agent-pool/runner/shell-environment
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { isIsolationMode } from '../isolation/path-guard.js';
import { HARNESS_PATH_VARIABLES, RUN_HOST_ENV } from '../runtime/harness-isolation.js';
import { escapeShellArg } from './ssh.js';

/** The variables that decide which ledger and which settings `agent-pool op` uses. */
const LEDGER_VARIABLES = Object.freeze([
  'AGENT_PORTAL_CONFIG_DIR',
  'PORTAL_CONFIG_PATH',
  'PORTAL_STATE_DIR',
  'AGENT_POOL_LEDGER_DIR',
]);

/**
 * A private file named by its content: every run of the installation shares it, so it needs no removal with a run
 * and outlives a background command.
 *
 * @param {string} extension
 * @param {string} content
 * @returns {string}
 */
function sharedFile(extension, content) {
  let dir = sharedDir();
  fs.mkdirSync(dir, {
    recursive: true,
    mode: 0o700,
  });
  let file = path.join(dir, `${crypto.createHash('sha256').update(content).digest('hex').slice(0, 16)}${extension}`);
  // Written again for every run, so that a cleaner of old temporary files leaves it alone.
  let draft = `${file}.${process.pid}.${crypto.randomBytes(3).toString('hex')}`;
  fs.writeFileSync(draft, content, {
    mode: 0o600,
  });
  fs.renameSync(draft, file);
  return file;
}

function sharedDir() {
  return path.join(os.tmpdir(), `agent-pool-run-host-${process.getuid?.() ?? 'user'}`);
}

/**
 * The reference to the installation's paths for `agent-pool op`; nothing when they are the default ones.
 *
 * @param {NodeJS.ProcessEnv} env
 * @returns {Record<string, string>}
 */
function runHostEnv(env) {
  let paths = Object.fromEntries(LEDGER_VARIABLES.filter(name => env[name]).map(name => [name, env[name]]));
  if (!Object.keys(paths).length) return {};
  return {
    [RUN_HOST_ENV]: sharedFile('.json', JSON.stringify({
      home: os.homedir(),
      paths,
    })),
  };
}

/**
 * Environment of a Claude Code process whose shell commands do not see the installation's paths.
 *
 * @param {string[]} [names] further variables only the process itself needs
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Record<string, string>}
 */
export function claudeShellEnv(names = [], env = process.env) {
  let own = env.CLAUDE_ENV_FILE;
  let lines = [`unset ${[...HARNESS_PATH_VARIABLES, ...names].join(' ')}`];
  if (own && path.dirname(own) !== sharedDir()) lines.unshift(`. ${escapeShellArg(own)}`);
  return {
    ...runHostEnv(env),
    CLAUDE_ENV_FILE: sharedFile('.sh', `${lines.join('\n')}\n`),
  };
}

/**
 * Environment and arguments of a Codex process whose shell commands do not see the installation's paths.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{env: Record<string, string>, args: string[]}}
 */
export function codexShellControls(env = process.env) {
  return {
    env: runHostEnv(env),
    args: HARNESS_PATH_VARIABLES.filter(name => env[name])
      .flatMap(name => ['-c', `shell_environment_policy.filters.${name}="exclude"`]),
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
  if (!file || isIsolationMode(env) || LEDGER_VARIABLES.some(name => env[name])) return () => {};
  let host;
  try {
    host = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    // Going on would use a second ledger, beside the one the other runs reserve in.
    throw new Error(`The paths of the Agent Pool that started this run cannot be read: ${error.message}`);
  }
  if (host.home !== os.homedir()) return () => {};
  Object.assign(env, host.paths);
  return () => {
    for (let name of Object.keys(host.paths)) delete env[name];
  };
}

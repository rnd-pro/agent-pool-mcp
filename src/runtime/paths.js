import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { assertDestination } from '../isolation/path-guard.js';
import { readStateJson } from '../isolation/state-file.js';
import { installWriteGuard } from '../isolation/write-guard.js';

/**
 * Real-profile folders of the harness on this account: the Portal settings and state, the local gateway and
 * the provider CLI homes. In isolation mode (tests, see isolation/path-guard.js) nothing may write there.
 */
export const HARNESS_PROFILES = Object.freeze([
  '.agent-portal',
  '.local-gateway',
  '.claude',
  '.claude.json',
  '.codex',
  '.kimi-code',
  '.config/agent-pool',
  '.config/opencode',
  '.local/share/opencode',
]);

/** Provider CLIs that keep credentials in the login Keychain: an isolated run never starts an installed one. */
export const HARNESS_KEYCHAIN_PROGRAMS = Object.freeze([
  'claude',
  'codex',
  'kimi',
  'opencode',
  'agy',
  'gemini',
  'gcloud',
]);

installWriteGuard({
  profiles: [...HARNESS_PROFILES],
  keychainPrograms: [...HARNESS_KEYCHAIN_PROGRAMS],
});

// Settings (agent-portal.json, resource-groups.json) live in the config home; state (per-project files, the slot
// ledger, cooldowns, group rotation) lives in the state home. A host running its own installation beside the
// shared one (the desktop app) sets PORTAL_STATE_DIR and keeps reading the shared settings.
function configHome(env = process.env) {
  return refuseRealHomeUnderTest(path.resolve(env.AGENT_PORTAL_CONFIG_DIR || path.join(os.homedir(), '.agent-portal')), env);
}

function stateHome(env = process.env) {
  return refuseRealHomeUnderTest(path.resolve(env.PORTAL_STATE_DIR || configHome(env)), env);
}

/**
 * In isolation mode (the test runner, an explicit isolation root or marker) a settings or state path inside
 * a real profile, outside the isolation root and the system temp folder, or behind a symlink into a profile,
 * is refused before anything reads or writes it. Normal runs resolve unchanged.
 * @param {string} dir
 * @param {NodeJS.ProcessEnv} env
 * @returns {string}
 */
function refuseRealHomeUnderTest(dir, env) {
  return assertDestination(dir, {
    profiles: [...HARNESS_PROFILES],
    env,
  });
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function getPortalConfigPath(env = process.env) {
  return refuseRealHomeUnderTest(path.resolve(env.PORTAL_CONFIG_PATH || path.join(configHome(env), 'agent-portal.json')), env);
}

/**
 * The Portal settings file, or `{}` when there is none. A damaged file throws a CorruptStateError: its
 * settings (policies, profiles, routing) are never replaced by the defaults of an empty one.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {object}
 */
export function readPortalConfig(env = process.env) {
  return readStateJson(getPortalConfigPath(env), {
    empty: () => ({}),
    valid: value => value !== null && typeof value === 'object' && !Array.isArray(value),
    label: 'Portal settings',
  });
}

/**
 * Resolve the team-memory content directory as an absolute path, used directly.
 *
 * Single source of truth, no cwd-relative fallback:
 *   1. AGENT_PORTAL_MEMORY_ROOT env (tests / CI / headless override)
 *   2. config-store `agentPortal.teamMemoryRoot` (the Agent Portal setting)
 *   3. null when unconfigured — callers degrade to an empty memory and the UI
 *      surfaces the "configure team memory" state.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string|null}
 */
export function getTeamMemoryRoot(env = process.env) {
  if (env.AGENT_PORTAL_MEMORY_ROOT) return path.resolve(env.AGENT_PORTAL_MEMORY_ROOT);
  let configured = readPortalConfig(env)?.agentPortal?.teamMemoryRoot;
  return configured ? path.resolve(configured) : null;
}

/**
 * The projects root of the Portal's settings (Settings, Projects Root). The Portal keeps it in its state snapshot
 * and the change log beside it, which this only reads.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string|null} null when it is not set or cannot be read
 */
export function readProjectsRoot(env = process.env) {
  let root = null;
  readPortalState('projectsRoot', env, (snapshot) => {
    root = snapshot.settings?.projectsRoot;
  }, ({ path: changed, value }) => {
    if (changed === 'settings' && value && Object.hasOwn(value, 'projectsRoot')) root = value.projectsRoot;
    else if (changed === 'settings/projectsRoot') root = value;
  });
  return typeof root === 'string' && path.isAbsolute(root) ? root : null;
}

/**
 * The folders of the projects registered in the Portal.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string[]} empty when there are none or the state cannot be read
 */
export function readProjectPaths(env = process.env) {
  /** @type {Map<string, unknown>} */
  let folders = new Map();
  let register = (projects) => {
    for (let [id, project] of Object.entries(projects ?? {})) {
      if (project && Object.hasOwn(project, 'path')) folders.set(id, project.path);
    }
  };
  readPortalState('projects', env, (snapshot) => {
    register(snapshot.projects);
  }, ({ op, path: changed, value }) => {
    let [collection, id, field, ...deeper] = String(changed).split('/');
    if (collection !== 'projects') return;
    if (!id) {
      if (op !== 'merge') folders.clear();
      register(value);
    } else if (!field) {
      if (op !== 'merge') folders.delete(id);
      register({
        [id]: value,
      });
    } else if (field === 'path' && !deeper.length) {
      folders.set(id, value);
    }
  });
  return [...folders.values()].filter(folder => typeof folder === 'string' && path.isAbsolute(folder));
}

/**
 * Reads the Portal's state snapshot, then the operations logged after it that mention a word.
 *
 * @param {string} word
 * @param {NodeJS.ProcessEnv} env
 * @param {(snapshot: object) => void} readSnapshot
 * @param {(operation: { op: string, path: string, value: any }) => void} readOperation
 */
function readPortalState(word, env, readSnapshot, readOperation) {
  let state = stateHome(env);
  let version = 0;
  try {
    let snapshot = JSON.parse(readFileSync(env.PORTAL_STATE_PATH || path.join(state, 'agent-portal-state.json'), 'utf8'));
    readSnapshot(snapshot);
    version = snapshot._v || 0;
  } catch { /* no snapshot yet */ }
  try {
    for (let line of readFileSync(env.PORTAL_WAL_PATH || path.join(state, 'agent-portal.wal'), 'utf8').split('\n')) {
      if (!line.includes(word)) continue;
      let entry = parseLine(line);
      if (!(entry?.v > version)) continue;
      for (let operation of entry.ops ?? []) readOperation(operation);
    }
  } catch { /* no change since the snapshot */ }
}

function parseLine(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

/**
 * Resolve the shared global skills directory.
 *
 * Global skills can be split from the team-memory content root when the Portal
 * config points agentPool at a dedicated skills checkout. The default remains
 * `<teamMemoryRoot>/skills` so existing team-memory layouts keep working.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string|null}
 */
export function getSkillsRoot(env = process.env) {
  if (env.AGENT_PORTAL_SKILLS_ROOT) return path.resolve(env.AGENT_PORTAL_SKILLS_ROOT);
  let config = readPortalConfig(env)?.agentPortal || {};
  if (config.skillsRoot) return path.resolve(config.skillsRoot);
  let teamMemoryRoot = getTeamMemoryRoot(env);
  return teamMemoryRoot ? path.join(teamMemoryRoot, 'skills') : null;
}

/**
 * Join parts onto the team-memory root, or null when unconfigured.
 * @param {...string} parts
 * @returns {string|null}
 */
export function getTeamMemoryPath(...parts) {
  let root = getTeamMemoryRoot();
  return root ? path.join(root, ...parts) : null;
}

function projectKey(cwd = process.cwd()) {
  const root = path.resolve(cwd || process.cwd());
  const hash = createHash('sha1').update(root).digest('hex').slice(0, 12);
  const name = path.basename(root).replace(/[^a-zA-Z0-9._-]+/g, '-') || 'project';
  return `${name}-${hash}`;
}

export function getGlobalConfigPath(...parts) {
  return path.join(configHome(), ...parts);
}

export function getPortalStatePath(...parts) {
  return path.join(stateHome(), ...parts);
}

export function getProjectStateDir(cwd = process.cwd()) {
  return path.join(stateHome(), 'projects', projectKey(cwd));
}

export function getProjectStatePath(cwd = process.cwd(), ...parts) {
  return path.join(getProjectStateDir(cwd), ...parts);
}

export function ensureDirFor(filePath) {
  mkdirSync(path.dirname(filePath), { recursive: true });
}

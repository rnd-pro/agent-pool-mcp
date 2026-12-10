/**
 * Installation profiles: each installation of the harness (a worker identity
 * with its own task source, credentials, skills and sessions) keeps every CLI
 * home apart from the others and from the user's own interactive CLIs.
 *
 * AGENT_POOL_PROFILE_DIR=<root> points Claude Code (CLAUDE_CONFIG_DIR), Codex
 * (CODEX_HOME) and Kimi Code (KIMI_CODE_HOME) at folders under <root>. A
 * variable already set explicitly wins. Portal state (board, ledger,
 * cooldowns) is not moved here: the Agent Portal process that hosts the pool
 * reads the same state, so its host moves both together (AGENT_PORTAL_CONFIG_DIR). Credentials are never copied
 * between homes: each profile signs in to each CLI through that CLI's own
 * login, under the account the user chooses.
 *
 * @module agent-pool/runner/installation-profile
 */

import fs from 'node:fs';
import path from 'node:path';

/** CLI -> the variable that moves its home, and the sign-in command to run with it. */
export const PROFILE_HOMES = Object.freeze({
  claude: { variable: 'CLAUDE_CONFIG_DIR', folder: 'claude', login: 'claude  (then /login)' },
  codex: { variable: 'CODEX_HOME', folder: 'codex', login: 'codex login' },
  kimi: { variable: 'KIMI_CODE_HOME', folder: 'kimi', login: 'kimi login' },
});

/**
 * The environment overrides of a profile root (nothing for an unset root).
 *
 * @param {string|null|undefined} root
 * @returns {Record<string, string>}
 */
export function profileEnv(root) {
  if (!root) return {};
  const absolute = path.resolve(root);
  return Object.fromEntries(Object.values(PROFILE_HOMES).map(({ variable, folder }) => [variable, path.join(absolute, folder)]));
}

/**
 * Applies AGENT_POOL_PROFILE_DIR to an environment in place, creating the
 * folders. Explicit variables are kept. Returns what was applied.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{root: string|null, applied: Record<string, string>}}
 */
export function applyInstallationProfile(env = process.env) {
  const root = env.AGENT_POOL_PROFILE_DIR || null;
  const applied = {};
  for (const [variable, folder] of Object.entries(profileEnv(root))) {
    if (env[variable]) continue;
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    env[variable] = folder;
    applied[variable] = folder;
  }
  return { root, applied };
}

/**
 * What a profile looks like, for a settings screen: each CLI home and the
 * command that signs it in. It reads no credential.
 *
 * @param {NodeJS.ProcessEnv} [env]
 */
export function describeInstallationProfile(env = process.env) {
  return {
    root: env.AGENT_POOL_PROFILE_DIR || null,
    homes: Object.fromEntries(Object.entries(PROFILE_HOMES).map(([cli, { variable, login }]) => [cli, {
      variable,
      path: env[variable] || null,
      exists: Boolean(env[variable] && fs.existsSync(env[variable])),
      signIn: login && env[variable] ? `${variable}=${JSON.stringify(env[variable])} ${login}` : null,
    }])),
  };
}

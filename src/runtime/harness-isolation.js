/**
 * What an isolated run of the harness (Agent Pool and Agent Portal) changes in a child's environment: the
 * path variables it drops (an inherited value could point anywhere, also into a real profile) and the
 * variables it sets under the isolated home. Both test preloads and `agent-pool op run` use these lists, so
 * a test started by any of them resolves the same isolated destinations.
 *
 * @module agent-pool/runtime/harness-isolation
 */
import path from 'node:path';

export { HARNESS_PROFILES } from './paths.js';

/** Variables that hold settings, state, profile or secret paths of the harness and its provider CLIs. */
export const HARNESS_PATH_VARIABLES = Object.freeze([
  'AGENT_PORTAL_CONFIG_DIR',
  'PORTAL_STATE_DIR',
  'PORTAL_CONFIG_PATH',
  'PORTAL_CONFIG_DIR',
  'PORTAL_STATE_PATH',
  'PORTAL_WAL_PATH',
  'PORTAL_CHATS_DIR',
  'PORTAL_LOCAL_GATEWAY_DIR',
  'PORTAL_MEMORY_PATH',
  'PORTAL_FLYWHEEL_PATH',
  'AGENT_PORTAL_RUNTIME_DIR',
  'AGENT_PORTAL_TMP_DIR',
  'AGENT_PORTAL_MEMORY_ROOT',
  'AGENT_PORTAL_SKILLS_ROOT',
  'AGENT_PORTAL_OPEN_LIBRARY_DIR',
  'AGENT_POOL_LEDGER_DIR',
  'AGENT_POOL_SESSION_USAGE_DIR',
  'AGENT_POOL_AVAILABILITY_FILE',
  'AGENT_POOL_PROFILE_DIR',
  'AGENT_POOL_ARTIFACTS_DIR',
  'AGENT_POOL_SECRET_FILE',
  'KIMI_CODE_HOME',
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
]);

/** Names the file with the paths of the installation that started an agent run (runner/shell-environment.js). */
export const RUN_HOST_ENV = 'AGENT_POOL_RUN_HOST';

/**
 * Dropped from an isolated child besides the paths: the reference to those of the installation, a backend role it must
 * not take over, and the port of the Portal that started it, so a server under test listens on a free port.
 */
export const HARNESS_CLEAR_VARIABLES = Object.freeze([
  ...HARNESS_PATH_VARIABLES,
  RUN_HOST_ENV,
  'PORTAL_BACKEND',
  'AGENT_PORTAL_PORT',
  'PORTAL_PORT',
]);

/**
 * Variables of an isolated run under its home: state and ledgers inside it, no built-in local gateway (no
 * port 80, no mDNS announcement), core MCP servers from the checkout, and secrets in a file store instead of
 * the login Keychain.
 * @param {string} home the isolated HOME
 * @returns {Record<string, string>}
 */
export function harnessIsolatedEnv(home) {
  let portalHome = path.join(home, '.agent-portal');
  return {
    AGENT_POOL_LEDGER_DIR: path.join(portalHome, 'agent-pool-ledger'),
    AGENT_POOL_SESSION_USAGE_DIR: path.join(portalHome, 'claude-session-usage'),
    AGENT_POOL_AVAILABILITY_FILE: path.join(portalHome, 'provider-availability.json'),
    PORTAL_LOCAL_GATEWAY: 'off',
    AGENT_PORTAL_BUNDLED_SERVERS: '1',
    PORTAL_SECRET_STORE: 'file',
  };
}

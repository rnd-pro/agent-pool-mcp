// @ctx provider-config.ctx
//
// Provider Config Manager — pass portal URL without project file pollution.
//
// Some providers support explicit config injection:
//   - OpenCode: OPENCODE_CONFIG -> temp config file
//   - Claude Code: --mcp-config → temp JSON file with config
//
// Pattern: pass process-local config → cleanup temp files when the provider requires files

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

import { isIsolationMode, protectedHit } from '../isolation/path-guard.js';
import { HARNESS_PROFILES } from '../runtime/paths.js';

// Header carrying the per-task secret on the spawned agent's MCP HTTP requests.
// The portal resolves it to a server-verified slug; a body-supplied agent_slug is
// never trusted as identity. Must match the portal handler that reads it.
const TASK_SECRET_HEADER = 'X-Agent-Portal-Task-Secret';

const ANTIGRAVITY_EAGER_PORTAL_TOOLS = Object.freeze([
  'workflow_board',
  'call_tool',
  'discover_tools',
  'get_portal_status',
]);

/**
 * Build a process-local Antigravity workspace hub directory loaded via `--add-dir`.
 * Writes `.agents/mcp_config.json` (Streamable HTTP with optional per-task secret header)
 * and/or `.agents/hooks.json` without touching the target workspace or global CLI config.
 *
 * @param {string|null} [portalUrl] - Portal MCP URL (e.g. "http://portal.local/mcp")
 * @param {string|null} [taskSecret] - Per-task secret for verified identity
 * @param {object} [options]
 * @param {object|null} [options.hooksConfig] - Per-run `.agents/hooks.json` payload
 * @param {number} [options.timeoutSeconds=15] - MCP client request timeout
 * @returns {{ envOverrides: Record<string, string>, tmpDir: string|null, mcpConfigPath: string|null, hooksConfigPath: string|null }}
 */
export function createAntigravityEnv(portalUrl = null, taskSecret = null, options = {}) {
  let hooksConfig = options?.hooksConfig && typeof options.hooksConfig === 'object' ? options.hooksConfig : null;
  if (!portalUrl && !hooksConfig) {
    return {
      tmpDir: null,
      mcpConfigPath: null,
      hooksConfigPath: null,
      envOverrides: {},
    };
  }

  let tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-hub-'));
  fs.chmodSync(tmpDir, 0o700);
  let agentsDir = path.join(tmpDir, '.agents');
  fs.mkdirSync(agentsDir, { recursive: true, mode: 0o700 });

  let mcpConfigPath = null;
  if (portalUrl) {
    let eagerTools = Object.fromEntries(ANTIGRAVITY_EAGER_PORTAL_TOOLS.map(name => [name, { eager: true }]));
    let mcpConfig = {
      mcpServers: {
        'agent-portal': {
          serverUrl: portalUrl,
          timeoutSeconds: Number.isFinite(options.timeoutSeconds) ? options.timeoutSeconds : 15,
          ...(taskSecret ? { headers: { [TASK_SECRET_HEADER]: taskSecret } } : {}),
          tools: eagerTools,
        },
      },
    };
    mcpConfigPath = path.join(agentsDir, 'mcp_config.json');
    fs.writeFileSync(mcpConfigPath, JSON.stringify(mcpConfig, null, 2), { mode: 0o600 });
  }

  let hooksConfigPath = null;
  if (hooksConfig) {
    hooksConfigPath = path.join(agentsDir, 'hooks.json');
    fs.writeFileSync(hooksConfigPath, JSON.stringify(hooksConfig, null, 2), { mode: 0o600 });
  }

  return {
    tmpDir,
    mcpConfigPath,
    hooksConfigPath,
    envOverrides: portalUrl ? { PORTAL_MCP_URL: portalUrl } : {},
  };
}

function isWritableDirectory(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    let probe = path.join(dir, '.agent-pool-write-test');
    fs.writeFileSync(probe, '');
    fs.rmSync(probe, { force: true });
    return true;
  } catch {
    return false;
  }
}

function defaultNpmCacheDir() {
  let userPart = typeof process.getuid === 'function'
    ? `uid-${process.getuid()}`
    : 'user';
  return path.join(os.tmpdir(), 'agent-pool-npm-cache', userPart);
}

/**
 * @param {object} baseEnv
 * @returns {object}
 */
export function createProviderRuntimeEnv(baseEnv = process.env) {
  let candidate = baseEnv.AGENT_POOL_NPM_CACHE
    || baseEnv.NPM_CONFIG_CACHE
    || baseEnv.npm_config_cache
    || null;
  let npmCache = candidate && isWritableDirectory(candidate)
    ? candidate
    : defaultNpmCacheDir();

  if (!isWritableDirectory(npmCache)) {
    return { ...baseEnv };
  }

  return {
    ...baseEnv,
    NPM_CONFIG_CACHE: npmCache,
    npm_config_cache: npmCache,
  };
}

/**
 * Create a process-local OpenCode config file with the portal URL.
 * This preserves the user's OpenCode auth store while adding the portal MCP.
 * When a per-task secret is supplied it is attached as a request header so the
 * portal can verify the agent's identity; absent it, no headers are written and
 * the connection resolves to the anonymous read-only principal.
 *
 * @param {string|null} portalUrl - Portal MCP URL; the MCP entry is written only when set
 * @param {string} [taskSecret] - Per-task secret for verified identity
 * @param {object} [options]
 * @param {string} [options.model] - Exact OpenCode provider/model identifier
 * @param {boolean} [options.modelCatalogOverride=false] - Declare the exact model in the process-local OpenCode catalog
 * @param {Record<string, object>} [options.providers] - Complete OpenCode provider entries to declare (no key values)
 * @returns {{ envOverrides: object, tmpDir: string }}
 */
export function createOpenCodeEnv(portalUrl, taskSecret, options = {}) {
  let tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'opencode-hub-'));
  let configPath = path.join(tmpDir, 'opencode.json');
  /** @type {Record<string, any>} */
  let config = {
    $schema: 'https://opencode.ai/config.json',
  };
  if (portalUrl) {
    config.mcp = {
      'agent-portal': {
        type: 'remote',
        url: portalUrl,
        enabled: true,
        oauth: false,
        ...(taskSecret ? { headers: { [TASK_SECRET_HEADER]: taskSecret } } : {}),
      },
    };
  }
  if (options.providers) {
    config.provider = {
      ...options.providers,
    };
  }
  if (options.permission && typeof options.permission === 'object') {
    config.permission = options.permission;
  }

  if (options.modelCatalogOverride === true) {
    let model = typeof options.model === 'string' ? options.model.trim() : '';
    let separator = model.indexOf('/');
    let providerId = separator > 0 ? model.slice(0, separator) : '';
    let providerModelId = separator > 0 ? model.slice(separator + 1) : '';
    let validProvider = /^[a-z0-9][a-z0-9_-]*$/i.test(providerId);
    let validModel = /^[a-z0-9][a-z0-9._:/-]*$/i.test(providerModelId);
    if (!validProvider || !validModel) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      throw new Error(`Invalid OpenCode model catalog override: ${model || '(empty)'}`);
    }
    if (!config.provider?.[providerId]) {
      config.provider = {
        ...config.provider,
        [providerId]: {
          models: {
            [providerModelId]: { name: providerModelId },
          },
        },
      };
    }
  }

  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));

  return {
    tmpDir,
    envOverrides: {
      OPENCODE_CONFIG: configPath,
    },
  };
}

/**
 * Create an isolated Claude Code MCP config with portal URL.
 * Claude Code loads explicit config files with --mcp-config.
 * When a per-task secret is supplied it is attached as a request header so the
 * portal can verify the agent's identity; absent it, no headers are written and
 * the connection resolves to the anonymous read-only principal.
 *
 * @param {string} portalUrl - Portal MCP URL
 * @param {string} [taskSecret] - Per-task secret for verified identity
 * @returns {{ configPath: string, tmpDir: string }}
 */
export function createClaudeMcpConfig(portalUrl, taskSecret) {
  let tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-hub-'));
  let configPath = path.join(tmpDir, 'mcp.json');

  let config = {
    mcpServers: {
      'agent-portal': {
        type: 'http',
        url: portalUrl,
        ...(taskSecret ? { headers: { [TASK_SECRET_HEADER]: taskSecret } } : {}),
      },
    },
  };

  fs.writeFileSync(configPath, JSON.stringify(config, null, 2));

  return { configPath, tmpDir };
}

/**
 * Create an isolated Kimi Code home directory with portal MCP injection.
 * Kimi Code reads all runtime data from KIMI_CODE_HOME: config.toml holds
 * permission rules, mcp.json holds MCP server declarations, credentials/
 * holds OAuth login state. The runner points KIMI_CODE_HOME at this directory
 * so worker agents inherit the user's login but not their full config.
 * Sub-agent tools (Agent/AgentSwarm) are denied so pool workers cannot spawn
 * unmanaged nested agents.
 * When a per-task secret is supplied it is attached as a request header so the
 * portal can verify the agent's identity; absent it, no headers are written and
 * the connection resolves to the anonymous read-only principal.
 *
 * @param {string} [portalUrl] - Portal MCP URL; mcp.json is only written when set
 * @param {string} [taskSecret] - Per-task secret for verified identity
 * @param {string} [chatId] - Chat id (reserved for future use)
 * @returns {{ kimiHomeDir: string, tmpDir: string }}
 */
export function createKimiHomeDir(portalUrl, taskSecret, chatId) {
  let tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-hub-'));

  // Base the isolated config on the user's own config.toml (provider/oauth
  // references live there), then append the pool's permission rules.
  let userHome = process.env.KIMI_CODE_HOME || path.join(os.homedir(), '.kimi-code');
  // An isolated run (tests) never copies a real profile's config or login state.
  let realProfile = isIsolationMode() && Boolean(protectedHit(userHome, [...HARNESS_PROFILES]));
  let baseConfig = '';
  try {
    if (!realProfile) baseConfig = fs.readFileSync(path.join(userHome, 'config.toml'), 'utf8').trimEnd();
  } catch { /* no user config — start empty */ }

  let permissionBlock = [
    '',
    '# Agent Portal pool rules: pool workers must not spawn unmanaged nested agents.',
    '[[permission.rules]]',
    'decision = "deny"',
    'pattern = "Agent"',
    '',
    '[[permission.rules]]',
    'decision = "deny"',
    'pattern = "AgentSwarm"',
    '',
  ].join('\n');

  fs.writeFileSync(path.join(tmpDir, 'config.toml'), (baseConfig ? baseConfig + '\n' : '') + permissionBlock);

  if (portalUrl) {
    let mcpConfig = {
      mcpServers: {
        'agent-portal-chat': {
          url: portalUrl,
          ...(taskSecret ? { headers: { [TASK_SECRET_HEADER]: taskSecret } } : {}),
        },
      },
    };
    fs.writeFileSync(path.join(tmpDir, 'mcp.json'), JSON.stringify(mcpConfig, null, 2));
  }

  // Carry over OAuth login state so the isolated home stays authenticated.
  let credentialsSrc = path.join(userHome, 'credentials');
  if (!realProfile && fs.existsSync(credentialsSrc)) {
    try {
      fs.cpSync(credentialsSrc, path.join(tmpDir, 'credentials'), { recursive: true });
    } catch { /* non-critical — the run falls back to whatever auth remains */ }
  }

  return { kimiHomeDir: tmpDir, tmpDir };
}

/**
 * Inherited variables that would take a Claude Code run off the subscription login: another endpoint, a key or
 * token, a cloud provider, or an Anthropic profile or federation credential (which rank above that login).
 */
export const CLAUDE_DIRECT_ENV_KEYS = Object.freeze([
  'ANTHROPIC_BASE_URL',
  'ANTHROPIC_AUTH_TOKEN',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_CUSTOM_HEADERS',
  'ANTHROPIC_VERTEX_BASE_URL',
  'ANTHROPIC_BEDROCK_BASE_URL',
  'CLAUDE_CODE_USE_BEDROCK',
  'CLAUDE_CODE_USE_VERTEX',
  'CLAUDE_CODE_USE_FOUNDRY',
  'CLAUDE_CODE_USE_MANTLE',
  'CLAUDE_CODE_USE_ANTHROPIC_AWS',
  'CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD',
  'CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY',
  'ANTHROPIC_PROFILE',
  'ANTHROPIC_CONFIG_DIR',
  'ANTHROPIC_FEDERATION_RULE_ID',
  'ANTHROPIC_ORGANIZATION_ID',
  'ANTHROPIC_SERVICE_ACCOUNT_ID',
  'ANTHROPIC_WORKSPACE_ID',
  'ANTHROPIC_IDENTITY_TOKEN',
  'ANTHROPIC_IDENTITY_TOKEN_FILE',
]);

/** Set on every Claude Code run: fast mode bills usage credits even while the plan has quota left. */
export const CLAUDE_DIRECT_ENV = Object.freeze({
  CLAUDE_CODE_DISABLE_FAST_MODE: '1',
});

/**
 * The environment of a local Claude Code process. A remote one gets the same through buildSshSpawn (ssh.js).
 *
 * @param {object} [baseEnv]
 * @returns {object}
 */
export function createClaudeDirectEnv(baseEnv = process.env) {
  let env = { ...baseEnv };
  for (let key of CLAUDE_DIRECT_ENV_KEYS) {
    delete env[key];
  }
  return Object.assign(env, CLAUDE_DIRECT_ENV);
}

/**
 * Remove temp config directory.
 * @param {string} tmpDir
 */
export function cleanupTmpConfig(tmpDir) {
  if (!tmpDir || !tmpDir.includes('hub-')) return; // safety guard
  try {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  } catch { /* non-critical */ }
}

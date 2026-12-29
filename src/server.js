/**
 * MCP Server setup — tool registry and call handler.
 * Connects tool definitions to their implementations.
 *
 * @module agent-pool/server
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import {
  ListToolsRequestSchema,
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { createHash, randomUUID } from 'node:crypto';

import { findBinary } from './capabilities/adapters/probe.js';
import { listAntigravitySessions } from './runner/antigravity-runner.js';
import { modelPoolModelIds } from './runner/model-pool-provider.js';
import { selectStreamingRunner } from './runner/provider-runners.js';
import { loadConfig } from './runner/config.js';
import { runHistoryCleanup } from './runner/history-cleanup.js';
import { getSystemLoad, isShuttingDown, listChildrenForTask, recordRateLimitFromResult } from './runner/process-manager.js';
import { VALID_PROVIDERS, isValidProvider, unknownProviderMessage } from './runner/provider-registry.js';
import { defaultProvider, isProviderEnabled, resolveProvider } from './runner/provider-policy.js';
import { resolveExecutionRoute, routeRefusalResult } from './runner/execution-route.js';
import { explicitModel, readModelRouting } from './runner/model-routing.js';
import { CLAUDE_REASONING_EFFORTS, boundedEffort, reasoningEffortSource } from './runner/reasoning-effort.js';
import { checkAttemptRoute, preflightAttempt } from './runner/launch-preflight.js';
import { effortCheck } from './runner/codex-effective-effort.js';
import { claudeRunGuard, isAuditGuard } from './runner/claude-run-guard.js';
import { accessOfTaskScope, taskScopeOf } from './runner/agent-access.js';
import { READ_DIRS_PROVIDER, readDirRefusal, readDirsIgnored, readDirsNotice } from './runner/read-dirs.js';
import { mergeStringLists, runApprovalMode } from './runner/run-profile.js';
import { narrowedToolList } from './runner/tool-record.js';
import { isFailedRunResult, resultFailureReason } from './runner/run-result.js';
import { unguardedWorkerRefusal } from './runner/worker-guard.js';
import { getSlotLedger } from './runner/slot-ledger.js';
import { getTaskSecretStore } from './runner/task-secret-store.js';
import { createTask, completeTask, failTask, formatTaskResult, getActiveTasks, getTask, listTaskState, cancelTask, finishTask, setNotifyCallback, pushTaskEvent } from './tools/results.js';
import { releaseSuspend, requestSuspend, runControlFile } from './runner/run-controls.js';
import { requestWake } from './runner/run-wakes.js';
import { admissionRefusal, admissionRefusalResult } from './runner/host-admission.js';
import { availabilityRefusal } from './runner/provider-availability.js';
import {
  admitAgent, adoptOrphanWaiters, admissionQueueSnapshot, registerAdmission, releaseUnstarted,
  removeWaiterSpec, withdrawWaiter, writeWaiterSpec,
} from './runner/admission-queue.js';
import { startWhenAdmitted } from './tools/task-admission.js';
import { listSkills, getSkillContent, createSkill, deleteSkill, provisionSkill } from './tools/skills.js';
import { consultPeer } from './tools/consult.js';
import { addSchedule, listSchedules, removeSchedule, getScheduledResults, getDaemonStatus } from './scheduler/scheduler.js';
import { createPipeline, listPipelines, runPipeline, getRun, listRuns, cancelRun, signalStepComplete, bounceBack } from './scheduler/pipeline.js';
import {
  boundRoleProfiles, createGroup, listGroups, getGroup, deleteGroup, getGroupNextProfile,
  groupProfileEffort, resolveRunGroup, roleFallbackProfiles,
} from './tools/groups.js';
import { sendMessage, getMessages } from './tools/messaging.js';
import { saveScript, listScripts } from './tools/scripts.js';
import { getBoardStore } from './tools/board-store.js';
import { resolveAgent, buildAgentCatalog } from './agents/agent-resolver.js';
import { trackFiles, untrackFiles } from './tools/file-tracker.js';
import { handleGetTrackedFiles, handleListWorkflows, handleSearchByTags, handleGetWorkflowContent } from './tools/workflow-tools.js';
import { handleResolveContext } from './tools/context-resolver.js';
import { buildResolvedContextPackage } from './tools/context-package.js';
import { buildDelegatePrompt } from './tools/delegate-prompt.js';
import { createToolRouter } from './tools/toolRouter.js';
import { stopTaskWithProof } from './tools/task-stop.js';
import { getPortalConfigPath } from './runtime/paths.js';

import { getToolDefinitions } from './tool-definitions.js';

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile } from 'node:child_process';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

const defaultCwd = process.cwd();
// The version the MCP server reports is the package's own, so a caller sees which build it runs.
const PACKAGE_VERSION = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'package.json'), 'utf8')).version;

// Canonical provider allow-list (src/runner/provider-registry.js). Anything else
// is rejected before a slot, board node or child process is created.
export { VALID_PROVIDERS, isValidProvider };

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function preview(value, limit) {
  return typeof value === 'string' ? value.substring(0, limit) : '';
}

function diagnosticLine(value, limit = 500) {
  return typeof value === 'string'
    ? value.replace(/\s+/g, ' ').trim().replaceAll('`', '\\`').substring(0, limit)
    : '';
}

function sha256(value) {
  return createHash('sha256').update(String(value ?? '')).digest('hex');
}

function stableJson(value) {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${stableJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

function normalizeFileHints(files) {
  if (!Array.isArray(files)) return [];
  return [...new Set(files.map(file => String(file || '').trim()).filter(Boolean))];
}

function isBlockedWorkspacePath(config, dir) {
  let resolved = path.resolve(dir);
  return config.safety.badCwdList.some((bad) => resolved === bad || resolved.startsWith(bad + path.sep));
}

function resolveWorkspaceDirs(config, cwd, includeDirs = []) {
  let resolvedCwd = path.resolve(cwd);
  if (isBlockedWorkspacePath(config, resolvedCwd)) {
    return {
      error: `❌ Refusing to delegate: cwd="${resolvedCwd}" looks like a system directory, not a project workspace. Please provide an explicit cwd pointing to your project.`,
    };
  }

  let dirs = [resolvedCwd];
  for (let dir of includeDirs) {
    if (!isNonEmptyString(dir)) continue;
    let resolved = path.resolve(resolvedCwd, dir);
    if (isBlockedWorkspacePath(config, resolved)) {
      return {
        error: `❌ Refusing to delegate: include_dirs contains "${resolved}", which looks like a system directory.`,
      };
    }
    dirs.push(resolved);
  }

  return { cwd: resolvedCwd, dirs };
}

/**
 * @param {import('./runner/config.js').AgentPoolConfig} config
 * @param {unknown} value the `read_dirs` argument
 * @returns {{ dirs: string[], error?: string }}
 */
function resolveReadDirs(config, value) {
  if (value === undefined || value === null) return { dirs: [] };
  if (!Array.isArray(value)) return { dirs: [], error: '❌ Refusing to delegate: read_dirs must be a list of absolute paths.' };
  for (let dir of value) {
    let reason = readDirRefusal(dir) ?? (isBlockedWorkspacePath(config, dir) ? 'it looks like a system directory' : null);
    if (reason) return { dirs: [], error: `❌ Refusing to delegate: read_dirs contains "${dir}": ${reason}.` };
  }
  return { dirs: value };
}

// ─── Prerequisite check ──────────────────────────────────────

const foundClis = new Set();

/**
 * A found CLI stays found: an update may replace its file for a moment. A missing one is looked up again on
 * the next request, so a CLI installed later works without a restart.
 * @param {string} binary
 * @returns {boolean}
 */
function isCliInstalled(binary) {
  if (!foundClis.has(binary) && findBinary(binary)) foundClis.add(binary);
  return foundClis.has(binary);
}

// ─── Dynamic model discovery (cached) ────────────────────────

let _cachedModels = [];

/**
 * Discovered OpenCode models plus the model pool's virtual models, read live because the portal plugin
 * writes its descriptor after this server may have started.
 * @returns {Array<string|{ id: string }>}
 */
function knownOpenCodeModels() {
  let ids = new Set(_cachedModels.map(model => typeof model === 'string' ? model : model?.id));
  return [
    ..._cachedModels,
    ...modelPoolModelIds().filter(id => !ids.has(id)),
  ];
}

/**
 * Discover available models from OpenCode CLI + user config.
 * Non-blocking, caches results.
 * @returns {Promise<string[]>}
 */
function discoverModels() {
  return new Promise((resolve) => {
    // 1. Try user config first
    try {
      let configPath = getPortalConfigPath();
      if (fs.existsSync(configPath)) {
        let config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
        let userModels = config.providerModels?.opencode;
        if (Array.isArray(userModels) && userModels.length > 0) {
          _cachedModels = userModels;
          resolve(userModels);
          return;
        }
      }
    } catch { /* config may not exist yet — continue to CLI discovery */ }

    // 2. Fallback: discover from OpenCode CLI
    if (!isCliInstalled('opencode')) {
      resolve([]);
      return;
    }
    execFile('opencode', ['models'], { timeout: 10000 }, (err, stdout) => {
      if (err) {
        resolve([]);
        return;
      }
      let models = stdout.split('\n')
        .map(l => l.trim())
        .filter(l => l && !l.startsWith('INFO') && !l.startsWith('WARN'));
      _cachedModels = models;
      resolve(models);
    });
  });
}

const PROVIDER_CLIS = {
  antigravity: {
    binary: 'agy',
    missing: `❌ Antigravity CLI is not installed or not in PATH.

**To fix:**
1. Install: \`curl -fsSL https://antigravity.google/cli/install.sh | bash\`
2. Authenticate: run \`agy\` (opens browser for OAuth)
3. Verify: \`agy --version\`
4. Restart your IDE to reload the MCP server.

Docs: https://antigravity.google/docs/cli`,
  },
  claude: {
    binary: 'claude',
    missing: `❌ Claude Code CLI is not installed or not in PATH.

**To fix:**
1. Install Claude Code CLI.
2. Authenticate: run \`claude auth login\`.
3. Verify: \`claude --version\`.
4. Restart your IDE to reload the MCP server.

Docs: https://code.claude.com/docs/en/cli-reference`,
  },
  codex: {
    binary: 'codex',
    missing: '❌ Codex CLI is not installed or not in PATH.',
  },
  kimi: {
    binary: 'kimi',
    missing: '❌ Kimi Code CLI is not installed or not in PATH.',
  },
  opencode: {
    binary: 'opencode',
    missing: '❌ OpenCode CLI is not installed or not in PATH.',
  },
};

/**
 * @param {string|null} provider
 * @returns {object|null} the "not started" refusal of a provider whose CLI is missing: a caller with its own queue waits
 */
function missingCliRefusal(provider) {
  let cli = Object.hasOwn(PROVIDER_CLIS, provider ?? '') ? PROVIDER_CLIS[provider] : null;
  if (!cli || isCliInstalled(cli.binary)) return null;
  return admissionRefusalResult({
    ...admissionRefusal('cli_missing', cli.missing),
    provider,
  });
}

/** Tools that can require a local CLI provider to be installed */
const PROVIDER_TOOLS = new Set([
  'delegate_task', 'delegate_task_readonly', 'consult_peer', 'list_sessions',
  'delegate_to_group',
]);

// ─── Depth tracking (for nested orchestration) ──────────────

const CURRENT_DEPTH = parseInt(process.env.AGENT_POOL_DEPTH ?? '0');

function isDepthExceeded() {
  const config = loadConfig();
  return CURRENT_DEPTH >= config.limits.maxDepth;
}

function getMaxDepth() {
  return loadConfig().limits.maxDepth;
}

function resolveDelegateProviderForGuard(toolName, args = {}) {
  if (args.provider) return args.provider;
  if (toolName === 'delegate_to_group' && args.group) {
    let cwd = args.cwd ?? defaultCwd;
    let group = getGroup(cwd, args.group);
    let firstProfile = Array.isArray(group?.profiles) ? group.profiles[0] : null;
    return firstProfile?.provider || group?.provider || defaultProvider();
  }
  return defaultProvider();
}

function requiresDepthBlock(toolName, args = {}) {
  if (!isDepthExceeded()) return false;
  let isDelegateTool = ['delegate_task', 'delegate_task_readonly', 'delegate_to_group'].includes(toolName);
  if (!isDelegateTool) return true;
  return resolveDelegateProviderForGuard(toolName, args) === 'antigravity';
}

function guardToolCall(name, args = {}) {
  if (!PROVIDER_TOOLS.has(name)) return null;
  if (requiresDepthBlock(name, args)) return DEPTH_EXCEEDED_ERROR;

  const isDelegateTool = ['delegate_task', 'delegate_task_readonly', 'delegate_to_group'].includes(name);
  // Consultation selects its role profile once and checks that provider before admission.
  if (name === 'consult_peer') return null;
  if (!isDelegateTool) {
    let antigravity = resolveProvider('antigravity', { source: name });
    if (!antigravity.ok) return routeRefusalResult({ kind: 'provider', ...antigravity });
    return missingCliRefusal('antigravity');
  }

  const provider = args.provider || null;
  // A disabled provider is refused with its policy reason by the handler, not as a missing CLI.
  if (provider && !isProviderEnabled(provider)) return null;
  return missingCliRefusal(provider);
}

function providerRequirementError(provider) {
  if (!isValidProvider(provider)) {
    return { content: [{ type: 'text', text: unknownProviderMessage(provider, 'run profile') }], isError: true };
  }
  if (isDepthExceeded() && provider === 'antigravity') return DEPTH_EXCEEDED_ERROR;
  return missingCliRefusal(provider);
}

function errorResponseText(response) {
  return response?.content?.map((item) => item.text).filter(Boolean).join('\n') || 'Provider is unavailable';
}

/**
 * Keep the limit a failed attempt ended on, and leave it on the result for the caller's retry cap: only one the provider
 * reported itself. A limit of a window is kept already, for its own window and models only.
 *
 * @param {object|null} result
 * @param {{provider: string, model?: string|null}} profile
 * @param {boolean} [isRecorded] whether the attempt can hold back its provider
 */
function settleProviderLimit(result, { provider, model }, isRecorded = true) {
  if (!result) return;
  let limit = () => availabilityRefusal(provider, { model });
  if (isRecorded && limit()?.reason !== 'quota') recordRateLimitFromResult(result, provider, model);
  let isFailed = isFailedRunResult(result);
  let isReported = Boolean(result.providerLimit);
  if (isFailed && result.providerLimit?.kind === 'credits') return;
  let refusal = isFailed ? limit() : null;
  result.providerLimit = refusal?.terminal === false && (refusal.reported || isReported) ? { until: refusal.until } : undefined;
}

/**
 * @param {object} result of a run that ended on a limit
 * @returns {boolean} whether it answered more than the text of that limit
 */
function hasOwnAnswer({ response, errors }) {
  return Boolean(response?.trim()) && !errors?.some(error => String(error).includes(response.trim()));
}

function makeProviderFailureResult(reason) {
  return {
    exitCode: -1,
    response: '',
    stats: null,
    toolCalls: [],
    toolResults: [],
    errors: [reason],
    totalEvents: 0,
    softTimeout: false,
  };
}

function isUnknownOpenCodeModel(provider, effectiveModel, knownIds) {
  return provider === 'opencode' && effectiveModel
    && effectiveModel !== 'default'
    && !knownIds.includes(effectiveModel);
}

const PROVIDER_REASONING_EFFORTS = {
  claude: new Set(CLAUDE_REASONING_EFFORTS),
};

function normalizeReasoningEffort(value, provider = 'codex') {
  if (value !== undefined && value !== null) {
    if (typeof value !== 'string') {
      throw new Error('Invalid reasoningEffort: must be a string');
    }
    if (value.trim() === '') {
      throw new Error('Invalid reasoningEffort: must be a non-empty string');
    }
  }
  let normalized = typeof value === 'string' ? value.trim() : '';
  if (!normalized || normalized === 'default') return null;
  if (provider === 'codex') return normalized;
  let supported = PROVIDER_REASONING_EFFORTS[provider] || null;
  if (provider === 'claude' && !supported?.has(normalized)) {
    throw new Error(`Invalid reasoningEffort for Claude: ${normalized}`);
  }
  if (provider === 'claude') return normalized;
  throw new Error(`reasoningEffort is only supported by Codex and Claude, not ${provider}`);
}

function normalizeServiceTier(value, provider = 'codex') {
  if (value !== undefined && value !== null) {
    if (typeof value !== 'string') {
      throw new Error('Invalid serviceTier: must be a string');
    }
    if (value.trim() === '') {
      throw new Error('Invalid serviceTier: must be a non-empty string');
    }
  }
  let normalized = typeof value === 'string' ? value.trim() : '';
  if (!normalized || normalized === 'default') return null;
  if (provider === 'codex') return normalized;
  throw new Error(`serviceTier is only supported by Codex, not ${provider}`);
}

function profileOption(profile, camelName, snakeName) {
  return profile?.[camelName] ?? profile?.[snakeName] ?? profile?.profile?.[camelName] ?? profile?.profile?.[snakeName] ?? null;
}

function resolveRunProfile(profile, resourceGroup, agentDef) {
  let provider = profile?.provider || resourceGroup?.provider || agentDef?.provider || defaultProvider();
  let reasoningEffort = resourceGroup && !['claude', 'codex'].includes(provider) ? null : normalizeReasoningEffort(
    profileOption(profile, 'reasoningEffort', 'reasoning_effort')
    ?? resourceGroup?.reasoningEffort
    ?? resourceGroup?.reasoning_effort
    ?? agentDef?.reasoningEffort
    ?? agentDef?.reasoning_effort,
    provider
  );
  let serviceTier = normalizeServiceTier(
    profileOption(profile, 'serviceTier', 'service_tier')
    ?? resourceGroup?.serviceTier
    ?? resourceGroup?.service_tier
    ?? agentDef?.serviceTier
    ?? agentDef?.service_tier,
    provider
  );
  return {
    provider,
    model: profile?.model ?? resourceGroup?.model ?? agentDef?.model ?? agentDef?.models?.[0] ?? null,
    reasoningEffort,
    serviceTier,
    allowedTools: mergeStringLists(
      profileOption(profile, 'allowedTools', 'allowed_tools'),
      resourceGroup?.allowedTools,
      resourceGroup?.allowed_tools,
      agentDef?.allowedTools,
      agentDef?.allowed_tools
    ),
    label: profile?.label || null,
  };
}

/**
 * The checked route of every runtime profile (src/runner/execution-route.js). A route resolved by the
 * Portal (`request.route`) is the primary profile's route and is only checked; a profile of a resource
 * group or a direct call gets the global stage route of the same policy source. A profile on a
 * disabled provider or with a refused model is dropped from the chain (the run never falls back to it);
 * when none is left the first refusal is returned.
 *
 * @param {object[]} runtimeProfiles
 * @param {object|null} resourceGroup
 * @param {object|null} agentDef
 * @param {object} request route, stage, permission mode and authorization of the run
 * @returns {{ok: true, profiles: object[], skipped: object[]} | {ok: false, refusal: object}}
 */
function routeRuntimeProfiles(runtimeProfiles, resourceGroup, agentDef, request) {
  let profiles = [];
  let skipped = [];
  for (let [index, runtimeProfile] of runtimeProfiles.entries()) {
    let profile = resolveRunProfile(runtimeProfile, resourceGroup, agentDef);
    let resolved = index === 0 ? request.route : null;
    if (Array.isArray(request.groupRoutes)) {
      let model = explicitModel(profile.model);
      resolved = request.groupRoutes.find(item =>
        item?.provider === profile.provider && explicitModel(item.model) === model)?.route;
      // The Portal can fill in an unspecified model, but cannot replace an explicit binding.
      if (!resolved || (!resolved.refused && (resolved.provider !== profile.provider
        || (model && resolved.model !== model) || (request.stage && resolved.stage !== request.stage)))) {
        skipped.push({ kind: 'routing', reason: 'group_changed', message: 'Resource group changed during admission. Retry with the current bindings.' });
        continue;
      }
    }
    let route = resolveExecutionRoute({
      ...request,
      route: resolved,
      provider: profile.provider,
      model: profile.model,
      source: index === 0 ? request.source : `${request.source} fallback profile ${index + 1}`,
    });
    if (route.ok) {
      profiles.push({
        ...profile,
        provider: route.provider,
        model: route.model,
        routing: route.routing,
      });
    } else {
      skipped.push(route.refusal);
    }
  }
  if (!profiles.length) {
    return {
      ok: false,
      refusal: skipped[0],
    };
  }
  return {
    ok: true,
    profiles,
    skipped,
  };
}

function buildRuntimeFallbackProfiles(args, resourceGroup, resourceProfile) {
  let profiles = Array.isArray(resourceGroup?.profiles)
    ? resourceGroup.profiles.filter(profile => profile && (profile.provider || profile.model))
    : [];
  let rotationMode = resourceGroup?.rotation_mode || 'error_fallback';
  let usesExplicitTarget = Boolean(args.provider || args.model);
  let reasoningOverride = args.reasoningEffort ?? args.reasoning_effort;
  let serviceTierOverride = args.serviceTier ?? args.service_tier;

  function applyOverrides(profile) {
    return {
      ...profile,
      reasoningEffort: reasoningOverride ?? profile?.reasoningEffort ?? profile?.reasoning_effort,
      serviceTier: serviceTierOverride ?? profile?.serviceTier ?? profile?.service_tier,
    };
  }

  if (!usesExplicitTarget && rotationMode === 'error_fallback' && profiles.length > 1) {
    return profiles.map(applyOverrides);
  }

  let primary = applyOverrides({
    provider: args.provider || resourceProfile.provider || resourceGroup?.provider || null,
    model: args.model ?? resourceProfile.model ?? resourceGroup?.model ?? null,
    reasoningEffort: resourceProfile.profile?.reasoningEffort ?? resourceProfile.profile?.reasoning_effort ?? null,
    serviceTier: resourceProfile.profile?.serviceTier ?? resourceProfile.profile?.service_tier ?? null,
    profile: resourceProfile.profile || null,
  });
  return [primary, ...roleFallbackProfiles(primary, resourceGroup)];
}


const DEPTH_EXCEEDED_ERROR = {
  content: [{
    type: 'text',
    text: `⚠️ Orchestration depth limit reached (depth=${CURRENT_DEPTH}, max=${getMaxDepth()}).

This agent-pool instance is running inside a nested Antigravity CLI worker.
Delegation is disabled at this depth to prevent runaway process spawning.

Execute the task directly instead of delegating it.

To increase the limit, set AGENT_POOL_MAX_DEPTH to a higher value.`
  }],
  isError: true,
};

/**
 * Create and configure the MCP server.
 *
 * @returns {Server}
 */
export function createServer() {
  // Remembers the CLIs present at the start.
  isCliInstalled('agy');
  isCliInstalled('codex');
  isCliInstalled('claude');

  // Async model discovery (non-blocking, populates _cachedModels for tools/list)
  discoverModels().then(m => {
    if (m.length > 0) console.error(`[agent-pool] Discovered ${m.length} models for tool schema`);
  }).catch((err) => {
    console.error(`[agent-pool] Model discovery failed: ${err.message}`);
    _cachedModels = [];
  });

  resumeWaitingTasks();

  // Non-blocking history rotation
  runHistoryCleanup().catch((err) => {
    console.error(`[agent-pool] History cleanup failed: ${err.message}`);
  });

  if (CURRENT_DEPTH > 0) {
    console.error(`[agent-pool] Nested orchestration: depth=${CURRENT_DEPTH}, max=${getMaxDepth()}`);
  }

  const server = new Server(
    { name: 'agent-pool', version: PACKAGE_VERSION },
    { capabilities: { tools: {}, resources: {} } },
  );

  // Push task lifecycle events as JSON-RPC notifications via stderr.
  // stdout is owned by MCP SDK's StdioServerTransport — writing there
  // causes message interleaving. stderr is our side-channel: the proxy
  // catches these from child.stderr and routes to WS chat clients.
  setNotifyCallback((taskId, type, data) => {
    const line = JSON.stringify({
      jsonrpc: '2.0',
      method: 'notifications/task/event',
      params: { taskId, type, data },
    });
    process.stderr.write(`__TASK_NOTIFY__${line}\n`);
  });

  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: [{
      uri: 'agent-pool://guide',
      name: 'Usage Guide',
      description: 'Comprehensive guide for agent-pool',
      mimeType: 'text/markdown',
    }],
  }));

  server.setRequestHandler(ReadResourceRequestSchema, async (request) => {
    if (request.params.uri === 'agent-pool://guide') {
      const guidePath = path.resolve(__dirname, '..', 'GUIDE.md');
      const content = fs.readFileSync(guidePath, 'utf-8');
      return {
        contents: [{
          uri: request.params.uri,
          mimeType: 'text/markdown',
          text: content,
        }],
      };
    }
    throw new Error(`Resource not found: ${request.params.uri}`);
  });

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: getToolDefinitions({ openCodeModels: knownOpenCodeModels() }),
  }));

  server.setRequestHandler(CallToolRequestSchema, createToolRouter({
    guardToolCall,
    getActiveTasks,
    handlers: {
      handleDelegateTask,
      handleDelegateReadonly,
      handleGetTaskResult,
      handleCancelTask,
      handleFinishTask,
      handleSuspendTask,
      handleWakeTask,
      handleReleaseSlot,
      handleListTasks,
      handleGetBoardState,
      handleConsultPeer,
      handleListSessions,
      handleListSkills,
      handleGetSkillContent,
      handleResolveContext: (args) => handleResolveContext(args, defaultCwd),
      handleCreateSkill,
      handleDeleteSkill,
      handleInstallSkill,
      handleScheduleTask,
      handleListSchedules,
      handleCancelSchedule,
      handleGetScheduledResults,
      handleGetUsageGuide,
      handleCreatePipeline,
      handleRunPipeline,
      handleListPipelines,
      handleGetPipelineStatus,
      handleCancelPipeline,
      handleSignalStepComplete,
      handleBounceBack,
      handleCreateGroup,
      handleListGroups,
      handleDeleteGroup,
      handleDelegateToGroup,
      handleSendMessage,
      handleGetMessages,
      handleSaveScript,
      handleListScripts,
      handleTrackFiles,
      handleUntrackFiles,
      handleGetTrackedFiles: (args) => handleGetTrackedFiles(args, defaultCwd),
      handleListWorkflows: (args) => handleListWorkflows(args, defaultCwd),
      handleSearchByTags: (args) => handleSearchByTags(args, defaultCwd),
      handleGetWorkflowContent: (args) => handleGetWorkflowContent(args, defaultCwd),
    },
  }));

  return server;
}

// ─── Tool Handlers ──────────────────────────────────────────────────

function handleGetTaskResult(args) {
  return formatTaskResult(args.task_id, { structured: args.format === 'portal-session/v1' });
}

function handleCancelTask(args) {
  return stopTaskWithProof(args.task_id, cancelTask);
}

function handleFinishTask(args) {
  return stopTaskWithProof(args.task_id, finishTask, args);
}

// An owner pause: the task stops at its next safe checkpoint (run-controls.js); a finished task is left as it is.
function handleSuspendTask(args = {}) {
  const taskId = args.task_id;
  if (!isNonEmptyString(taskId)) {
    return { content: [{ type: 'text', text: '❌ Missing required `task_id` argument for suspend_task.' }], isError: true };
  }
  if (args.release === true) {
    const released = releaseSuspend(taskId);
    return { content: [{ type: 'text', text: JSON.stringify({ ok: true, taskId, released }) }] };
  }
  const status = getTask(taskId)?.status ?? null;
  const running = status === 'running' || status === 'queued';
  if (running) requestSuspend(taskId, typeof args.reason === 'string' ? args.reason : null);
  return { content: [{ type: 'text', text: JSON.stringify({ ok: true, taskId, requested: running, status }) }] };
}

// A Portal wake: the message reaches the running task's main agent at its next tool call (run-wakes.js).
function handleWakeTask(args = {}) {
  const taskId = args.task_id;
  if (!isNonEmptyString(taskId)) {
    return { content: [{ type: 'text', text: '❌ Missing required `task_id` argument for wake_task.' }], isError: true };
  }
  if (!isNonEmptyString(args.wake_id) || !isNonEmptyString(args.message)) {
    return { content: [{ type: 'text', text: '❌ Missing required `wake_id` or `message` argument for wake_task.' }], isError: true };
  }
  let task = getTask(taskId);
  let status = task?.status ?? null;
  // Only Claude's main-agent PreToolUse hook takes live messages. Other runners
  // leave the original event on the card for its next turn.
  if (status !== 'running' || task.provider !== 'claude'
    || !listChildrenForTask(taskId).some(child => child.pid > 0 && child.pid === task.pid)) {
    return { content: [{ type: 'text', text: JSON.stringify({ ok: true, taskId, requested: false, delivered: false, status }) }] };
  }
  const { delivered } = requestWake(runControlFile(taskId), { wakeId: args.wake_id, message: args.message });
  return { content: [{ type: 'text', text: JSON.stringify({ ok: true, taskId, requested: true, delivered, status }) }] };
}

async function handleReleaseSlot(args = {}) {
  const admissionId = args.admission_id;
  if (!isNonEmptyString(admissionId)) {
    return {
      content: [{ type: 'text', text: '❌ Missing required `admission_id` argument for release_slot.' }],
      isError: true,
    };
  }
  let released = false;
  try {
    const result = await getSlotLedger().release({ admissionId });
    released = Boolean(result?.released);
  } catch {
    // Lock contention or an unavailable ledger is non-fatal: the dead-pid sweep
    // is the safety net. Report idempotent success so the best-effort caller
    // never has to retry or fail over a transient.
    released = false;
  }
  return {
    content: [{ type: 'text', text: JSON.stringify({ ok: true, released }) }],
  };
}

async function handleListTasks() {
  let admissionQueue = await admissionQueueSnapshot().catch(error => ({ error: error.message }));
  return { content: [{ type: 'text', text: JSON.stringify({ ...listTaskState(), admissionQueue }, null, 2) }] };
}

function handleGetBoardState(args) {
  return {
    content: [{
      type: 'text',
      text: JSON.stringify(getBoardStore(args.cwd || defaultCwd).getSnapshot(), null, 2),
    }],
  };
}

function handleConsultPeer(args) {
  return consultPeer(args, defaultCwd, { guardProvider: providerRequirementError });
}

function handleSaveScript(args) {
  return {
    content: [{
      type: 'text',
      text: `Script saved at ${saveScript(args.cwd || defaultCwd, args.name, args.code, args.ext)}`,
    }],
  };
}

function handleListScripts(args) {
  return {
    content: [{
      type: 'text',
      text: JSON.stringify(listScripts(args.cwd || defaultCwd), null, 2),
    }],
  };
}

function handleTrackFiles(args) {
  return {
    content: [{
      type: 'text',
      text: `Tracked files: \n- ${trackFiles(args.cwd || defaultCwd, args.files).join('\n- ')}`,
    }],
  };
}

function handleUntrackFiles(args) {
  return {
    content: [{
      type: 'text',
      text: `Tracked files: \n- ${untrackFiles(args.cwd || defaultCwd, args.files).join('\n- ')}`,
    }],
  };
}

/**
 * Shared handler for delegate_task and delegate_task_readonly.
 *
 * @param {object} args - Tool arguments
 * @param {object} defaults - Override defaults for the mode
 * @param {string} defaults.approvalMode - Approval mode
 * @param {string} defaults.emoji - Status emoji
 * @param {string} defaults.label - Status label
 * @returns {{content: Array<{type: string, text: string}>}}
 */
async function handleDelegate(args = {}, { approvalMode, emoji, label }, { taskId: adoptedTaskId = null, eventSeq = 0 } = {}) {
  if (isShuttingDown()) {
    return { content: [{ type: 'text', text: '❌ Agent Pool is shutting down. No task was created; send it again after the restart.' }], isError: true };
  }
  const config = loadConfig();

  // Pre-dispatch guard: reject an unknown provider before any side effect.
  if (args.provider !== undefined && args.provider !== null && args.provider !== '' && !isValidProvider(args.provider)) {
    return {
      content: [{
        type: 'text',
        text: `❌ Unknown provider "${args.provider}". Allowed providers: ${[...VALID_PROVIDERS].join(', ')}. No task, slot or process was created.`,
      }],
      isError: true,
    };
  }

  const taskId = adoptedTaskId ?? randomUUID();
  const scope = resolveWorkspaceDirs(config, args.cwd ?? defaultCwd, args.include_dirs);
  if (scope.error) {
    return {
      content: [{ type: 'text', text: scope.error }],
      isError: true,
    };
  }
  const cwd = scope.cwd;
  const readDirs = resolveReadDirs(config, args.read_dirs);
  if (readDirs.error) {
    return {
      content: [{ type: 'text', text: readDirs.error }],
      isError: true,
    };
  }

  if (!isNonEmptyString(args.prompt)) {
    return {
      content: [{ type: 'text', text: '❌ Missing required `prompt` argument for delegate_task.' }],
      isError: true,
    };
  }

  // An explicitly named provider must be enabled: refused before anything is resolved or rotated.
  if (isNonEmptyString(args.provider)) {
    let named = resolveProvider(args.provider, { source: 'delegate_task' });
    if (!named.ok) return routeRefusalResult({ kind: 'provider', ...named });
  }

  let prompt = args.prompt;

  // ── Agent context resolution ──────────────────────────────
  // Priority: explicit system_prompt > agent_slug resolution > skill (legacy)
  let agentDef = null;
  let agentContext = '';

  if (args.system_prompt) {
    // Portal-level injection: pre-resolved agent prompt
    agentContext = args.system_prompt;
  } else if (args.agent_slug) {
    // Resolve agent from the team-memory `agents/{slug}.md` (single source of truth).
    agentDef = resolveAgent(cwd, args.agent_slug, {
      stageSkills: Array.isArray(args.stage_skills) ? args.stage_skills.filter(isNonEmptyString) : [],
    });
    if (agentDef) {
      agentContext = agentDef.prompt;
      let groupInfo = agentDef.resourceGroup ? `, group=${agentDef.resourceGroup}` : '';
      console.error(`[agent-pool] Resolved agent '${args.agent_slug}': ${agentDef.skills.length} skills${groupInfo}`);
    } else {
      console.error(`[agent-pool] Agent '${args.agent_slug}' not found in team-memory agents/`);
      return {
        content: [{ type: 'text', text: `❌ Agent '${args.agent_slug}' could not be resolved. Check team-memory \`agents/${args.agent_slug}.md\` (and that team memory is configured) plus its skill references.` }],
        isError: true,
      };
    }
  }

  // For orchestrator role: inject available agent catalog into context
  if (agentDef?.role === 'orchestrator') {
    const catalog = buildAgentCatalog(cwd, { excludeSlug: agentDef.slug });
    if (catalog) {
      agentContext += `\n\n${catalog}`;
    }
  }

  const hasExplicitRuntimeRoute = Boolean(args.route || args.provider || args.model);
  const resourceGroupName = args.resource_group
    || args.resourceGroup
    || (hasExplicitRuntimeRoute ? null : agentDef?.resourceGroup)
    || null;
  const columnRole = args.resource_group_role;
  const {
    raw: rawResourceGroup,
    role: resourceGroupRole,
    group: resourceGroup,
  } = resolveRunGroup(cwd, resourceGroupName, args);
  if (rawResourceGroup && columnRole && !boundRoleProfiles(rawResourceGroup.roles?.[resourceGroupRole]).length) {
    return {
      isError: true,
      content: [{ type: 'text', text: 'Resource group requires an explicit profile for role ' + resourceGroupRole + '.' }],
    };
  }
  // Read the current binding again before spending quota. An old planning record cannot widen it.
  let choice = args.resource_group_choice;
  let selectedProfile = null;
  if (choice) {
    let profiles = resourceGroup?.profiles?.length ? resourceGroup.profiles : [resourceGroup];
    selectedProfile = profiles.find(profile => {
      if (!profile || profile.provider !== choice.provider || profile.model !== choice.model) return false;
      return choice.reasoningEffort === groupProfileEffort(profile, resourceGroup);
    });
    if (!selectedProfile || args.stage !== 'execute' || !isNonEmptyString(choice.reason) || args.route) {
      return { isError: true, content: [{ type: 'text', text: 'Execute model choice no longer matches this resource group.' }] };
    }
  }
  // A resumed recovery names one existing binding. Rotation cannot move a session.
  if (args.recovery_attempt === true && args.session_id && resourceGroup && !args.route) {
    let bindings = args.resource_group_routes;
    let pinned = Array.isArray(bindings) && bindings.length === 1 ? bindings[0] : null;
    let profiles = resourceGroup.profiles?.length ? resourceGroup.profiles : [resourceGroup];
    let eligible = selectedProfile ? [selectedProfile] : profiles;
    selectedProfile = pinned && eligible.find(profile => profile.provider === pinned.provider
      && explicitModel(profile.model) === explicitModel(pinned.model));
    if (!selectedProfile) {
      return { isError: true, content: [{ type: 'text', text: 'The recovery session has no matching resource group binding.' }] };
    }
  }
  const resourceProfile = selectedProfile
    ? { provider: selectedProfile.provider, model: selectedProfile.model, profile: selectedProfile }
    : resourceGroupName && resourceGroup
      ? getGroupNextProfile(cwd, resourceGroupName + '/' + resourceGroupRole, resourceGroup)
      : { provider: null, model: null, profile: null };

  if (resourceGroupName && !resourceGroup) {
    console.error(`[agent-pool] Resource group '${resourceGroupName}' not found in local portal resource groups`);
    let summary = buildAvailableGroupsSummary(cwd, { requestedCount: 1 });
    let text = `❌ Resource group \`${resourceGroupName}\` not found.${summary}`;
    return {
      content: [{ type: 'text', text }],
      isError: true,
    };
  }

  // Validate every provider source before the slot ledger or board mutation.
  const providerSources = [
    ['resource_group', resourceGroup?.provider],
    ['agent', agentDef?.provider],
    ...(Array.isArray(resourceGroup?.profiles)
      ? resourceGroup.profiles.map((profile, index) => [`resource_group.profiles[${index}].provider`, profile?.provider])
      : []),
  ];
  for (const [source, value] of providerSources) {
    if (value && !isValidProvider(value)) {
      return {
        content: [{
          type: 'text',
          text: `❌ Unknown provider "${value}" from ${source}. Allowed providers: ${[...VALID_PROVIDERS].join(', ')}. No task, slot or process was created.`,
        }],
        isError: true,
      };
    }
  }

  // Route of every attempt (src/runner/execution-route.js): the Portal's resolved route, or for a
  // direct call or a group profile the global stage route of the resource policy or the explicit model,
  // each checked against the policy (enabled provider, exact allowed model and tier, tool ceiling for
  // the permission mode, limits). Nothing below runs on a refused route.
  const portalRoute = args.route && typeof args.route === 'object' ? args.route : null;
  const auditRun = isAuditGuard(claudeRunGuard({
    stage: portalRoute?.stage ?? args.stage ?? null,
    readOnly: args.read_only === true,
  }));
  const resolvedMode = runApprovalMode({ ...args, route: portalRoute }, {
    audit: auditRun,
    toolMode: approvalMode,
    resourceGroup,
  });
  const runtimeProfiles = portalRoute
    ? [{
      provider: portalRoute.provider,
      model: portalRoute.model,
      // The Portal resolves the effort with the route (the active group's role binding); a task override wins.
      reasoningEffort: normalizeReasoningEffort(
        args.reasoningEffort ?? args.reasoning_effort ?? portalRoute.reasoningEffort,
        portalRoute.provider
      ),
      serviceTier: args.serviceTier ?? args.service_tier ?? null,
    }, ...roleFallbackProfiles(portalRoute, resourceGroup)]
    : selectedProfile ? [selectedProfile] : buildRuntimeFallbackProfiles(args, resourceGroup, resourceProfile);
  const routed = routeRuntimeProfiles(runtimeProfiles, resourceGroup, agentDef, {
    source: 'delegate_task',
    route: portalRoute,
    groupRoutes: resourceGroup && !portalRoute ? args.resource_group_routes : null,
    stage: portalRoute?.stage ?? args.stage ?? null,
    approvalMode: resolvedMode,
    // Only the route carries an approval: a field of the call would let its caller approve itself.
    authorization: portalRoute?.authorization ?? null,
    approvalRole: portalRoute?.approvalRole ?? null,
  });
  if (!routed.ok) return routeRefusalResult(routed.refusal);
  const primaryRoute = routed.profiles[0];
  const accessScope = taskScopeOf(args.access_scope);
  // The guard, effort and routing record of one attempt, built from the profile that starts: a fallback
  // runs under the rules of a run that chose its profile directly. Inside a Claude Code run the policy
  // governs its native sub-agents and, on an orchestrate-only stage, its tools (claude-run-guard.js).
  const attemptOf = (profile) => {
    const isClaude = profile.provider === 'claude';
    const runGuard = claudeRunGuard({
      stage: profile.routing.stage,
      provider: profile.provider,
      readOnly: args.read_only === true,
      access: accessOfTaskScope(accessScope),
      workItemId: accessScope?.workItemId ?? null,
      commitDecisionCardId: accessScope?.commitDecisionCardId ?? null,
      scope: accessScope,
    });
    // The standing effort of the stage caps the requested one; the record says what the run gets.
    const standing = isClaude ? runGuard.effort ?? null : null;
    const effort = isClaude
      ? boundedEffort(profile.reasoningEffort, standing)
      : { effort: profile.reasoningEffort, lowered: null };
    const routing = {
      ...profile.routing,
      ...(profile.provider !== primaryRoute.provider ? { fallback: true } : {}),
      // The effort the route asks for and where it came from (a task override, the role's profile in the
      // resource group, or the group); the effort the runner really used is recorded with the result.
      ...(profile.reasoningEffort ? {
        reasoningEffort: profile.reasoningEffort,
        reasoningEffortSource: reasoningEffortSource(args, profile, resourceGroup, portalRoute),
      } : {}),
      ...(standing ? {
        reasoningEffort: effort.effort,
        ...(effort.lowered ? { requestedReasoningEffort: profile.reasoningEffort } : {}),
      } : {}),
      // The admission requirement is not evidence of the login actually used.
      billingPolicy: readModelRouting().auth?.[profile.provider]?.mode ?? 'any',
      billing: 'unknown',
      ...(isClaude ? {
        subagentModel: runGuard.subagents?.model ?? null,
        orchestrateOnly: runGuard.orchestrateOnly,
        readOnly: runGuard.readOnly,
      } : {}),
    };
    return {
      runGuard,
      record: {
        provider: profile.provider,
        model: profile.model ?? null,
        reasoningEffort: effort.effort ?? null,
        routing,
      },
    };
  };
  const primaryAttempt = attemptOf(primaryRoute);
  const unguarded = ({ provider }) => unguardedWorkerRefusal([provider], {
    stage: primaryRoute.routing.stage,
    workItemId: accessScope?.workItemId ?? null,
    sharedCopy: Boolean(accessScope?.sharedCopy),
    restricted: resolvedMode === 'plan' || primaryAttempt.runGuard.orchestrateOnly || primaryAttempt.runGuard.readOnly,
  });
  const unguardedPrimary = unguarded(primaryRoute);
  if (unguardedPrimary) return routeRefusalResult(unguardedPrimary);
  const routedProfiles = routed.profiles.filter((profile) => {
    const refusal = unguarded(profile);
    if (refusal) routed.skipped.push(refusal);
    return !refusal && (profile.provider === primaryRoute.provider || !args.session_id);
  });
  if (primaryRoute.routing.deterministic) {
    return routeRefusalResult({
      kind: 'routing',
      reason: 'deterministic_operation',
      message: `❌ ${primaryRoute.routing.reason} Run it without an agent. Nothing was started.`,
      provider: null,
      stage: primaryRoute.routing.stage,
    });
  }

  // Admission (src/runner/admission-queue.js): one durable, fair queue and limiter for every launch
  // path. In one step under the slot ledger's cross-process lock it checks the provider (enabled, login,
  // quota, 429 cooldown), the resource group's slots, the concurrency limit, host memory and CPU and the
  // load-derived agent limit over every live slot, and the waiters ranked ahead (priority, then the
  // project with fewer running agents, then age); admitted means a slot is reserved for this task. A
  // caller with its own durable queue (the board passes admission_id) or wait_for_capacity:false gets
  // the structured "not started" refusal and keeps the work queued, its place kept as a waiter. Any
  // other caller gets its task id now; the task waits as a durable waiter, without model calls, and an
  // Agent Pool restart adopts it from the spec kept beside the ledger.
  const callerQueues = isNonEmptyString(args.admission_id) || args.wait_for_capacity === false;
  const ledgerAdmissionId = isNonEmptyString(args.admission_id) ? args.admission_id : taskId;
  // Asked before the host: a missing CLI is the same answer on a busy host. A task that already runs under
  // this admission is answered with its id below.
  if (routedProfiles.every(profile => providerRequirementError(profile.provider))) {
    const running = await getSlotLedger().lookup({ admissionId: ledgerAdmissionId }).catch(() => null);
    if (!running?.alive) {
      await withdrawWaiter(ledgerAdmissionId);
      return providerRequirementError(primaryRoute.provider);
    }
  }
  const admissionRequest = {
    admissionId: ledgerAdmissionId,
    project: args.admission_project ?? portalRoute?.projectId ?? null,
    priority: args.admission_priority ?? null,
    provider: primaryRoute.provider,
    model: primaryRoute.model,
    // The run itself skips the limited profile (runWithProfileFallback).
    fallbacks: routedProfiles.slice(1).filter(profile => !providerRequirementError(profile.provider)),
    maxConcurrent: config.limits.maxConcurrent,
    groupKey: resourceGroup?.max_agents ? resourceGroupName : null,
    groupLimit: resourceGroup?.max_agents ?? null,
    taskId,
    durable: !callerQueues,
  };
  const admission = await admitAgent(admissionRequest);
  if (!admission.admitted && admission.existingTaskId && isNonEmptyString(args.admission_id)) {
    let existingId = admission.existingTaskId;
    let routing = getTask(existingId)?.routing;
    return {
      content: [{ type: 'text', text: 'Already delegated. **Task ID**: `' + existingId + '`' }],
      structuredContent: { taskId: existingId, ...(routing ? { routing } : {}) },
    };
  }
  if (!admission.admitted && callerQueues) return admissionRefusalResult(admission);

  // Direct skill activation when no agent_slug is provided.
  if (!agentContext && args.skill) {
    const provisioned = provisionSkill(cwd, args.skill);
    if (provisioned) {
      prompt = `IMPORTANT: Before starting the task, activate the skill "${provisioned.name}" using the activate_skill tool. Then proceed with the task.\n\n${prompt}`;
    } else {
      prompt = `NOTE: Skill '${args.skill}' was requested but not found in global or active workspace skills. Proceed with the task.\n\n${prompt}`;
    }
  }

  // Resolve policy path (built-in templates or absolute path).
  let policyPath = args.policy
    ?? (resourceGroup?.policy || null);
  if (policyPath && !path.isAbsolute(policyPath)) {
    const policiesDir = path.resolve(__dirname, '..', 'policies');
    let builtinPolicy = path.resolve(policiesDir, policyPath);
    if (!fs.existsSync(builtinPolicy) && fs.existsSync(builtinPolicy + '.yaml')) {
      builtinPolicy = builtinPolicy + '.yaml';
    }
    // Path traversal protection: ensure resolved path stays within policies/
    if (builtinPolicy.startsWith(policiesDir + path.sep) && fs.existsSync(builtinPolicy)) {
      policyPath = builtinPolicy;
    } else {
      policyPath = null; // Invalid or traversal attempt — ignore
    }
  }

  // Inject role awareness into the agent's prompt
  let roleDescriptions = {
    yolo: 'FULL ACCESS — read and edit files and run the commands needed for the assigned work.',
    auto_edit: 'AUTO-EDIT — you can read files, edit code and run shell commands. Nobody answers approval prompts in this run: a command its permissions do not allow fails at once, so run what the task needs and report a refusal only after it happened.',
    plan: 'READ-ONLY — inspect files, analyze code and use the tools authorized for your role. Do not write files or run destructive commands.',
  };
  const openAudit = auditRun && resolvedMode === 'yolo';
  const auditNotice = 'AUDIT — review the work without changing it. You can run builds, tests, browser checks and other shell commands, and write temporary files, screenshots and reports outside the checkout (use the system temporary folder). Do not edit, create or delete files of the checkout under review: it is compared before and after the run, and a run that changed it does not count.';
  const modeNotice = openAudit ? auditNotice : roleDescriptions[resolvedMode] ?? `Mode: ${resolvedMode}`;
  // Run limits of the route: the caller's or the group's timeout, at least the mode's minimum, never
  // above the route's hard cap, which the watchdog also gets.
  const routeLimits = primaryRoute.routing.limits ?? { softSeconds: config.limits.timeout, hardSeconds: config.limits.hardTimeoutMax };
  const minTimeout = Math.min(resolvedMode === 'plan' ? 300 : 60, routeLimits.hardSeconds);
  const timeout = Math.min(Math.max(args.timeout ?? resourceGroup?.timeout ?? routeLimits.softSeconds, minTimeout), routeLimits.hardSeconds);

  const contextMode = args.context_mode === 'off' ? 'off' : 'auto';
  const fileHints = normalizeFileHints(args.files);
  const hasRunContext = isNonEmptyString(args.run_context);
  let resolvedContextPackage = '';
  if (contextMode === 'auto') {
    try {
      resolvedContextPackage = buildResolvedContextPackage({
        cwd,
        task: args.prompt,
        prompt: args.prompt,
        agent_slug: args.agent_slug || agentDef?.slug || null,
        files: fileHints,
        focus_graph: args.focus_graph || args.focusGraph || null,
        run_context: hasRunContext,
      }, defaultCwd).text;
    } catch (err) {
      resolvedContextPackage = [
        '[Resolved Context Package]',
        'Source: Agent Portal metadata resolver',
        'Mode: orchestration',
        'Status: unavailable',
        `Error: ${err.message || 'context resolver failed'}`,
        ...(hasRunContext ? [] : [
          'Instruction: report missing context and call resolve_context or `mcp-agent-portal context resolve` when available. Shell inspection is emergency-only and must inspect frontmatter only.',
        ]),
        '[/Resolved Context Package]',
      ].join('\n');
    }
  }

  prompt = buildDelegatePrompt({
    resolvedMode: openAudit ? 'audit' : resolvedMode,
    modeNotice, workspaceDirs: scope.dirs, resolvedContextPackage, hasRunContext, agentContext, prompt,
  });
  const provider = primaryRoute.provider;

  if (_cachedModels.length > 0) {
    const knownIds = knownOpenCodeModels()
      .map(model => typeof model === 'string' ? model : model?.id)
      .filter(Boolean);
    const unknownProfile = routedProfiles
      .find(profile => isUnknownOpenCodeModel(profile.provider, profile.model, knownIds));

    if (unknownProfile) {
      await releaseUnstarted(ledgerAdmissionId, taskId);
      const sample = knownIds.slice(0, 15).join('\n  - ');
      const suffix = knownIds.length > 15 ? `\n  ... and ${knownIds.length - 15} more` : '';
      console.error(`[agent-pool] Unknown OpenCode model "${unknownProfile.model}", refusing default fallback`);
      return {
        content: [{
          type: 'text',
          text: `❌ Unknown OpenCode model: "${unknownProfile.model}". Execution was not started; explicit model selections never fall back to the provider default.\n\nAvailable models:\n  - ${sample}${suffix}`,
        }],
        isError: true,
      };
    }
  }

  // Per-task secret → verified-slug correlation (D2.1). Mint a secret bound to
  // the server-verified slug — the `verified_slug` the parent passed, falling
  // back to the slug agent-pool resolved — and inject it into the spawned
  // process so the agent's MCP identity can be verified by the secret rather
  // than self-claimed in the payload. The plaintext secret is never logged.
  const serverAssignedSlug = isNonEmptyString(args.verified_slug)
    ? args.verified_slug
    : (agentDef?.slug ?? (isNonEmptyString(args.agent_slug) ? args.agent_slug : null));
  const taskOpts = {
    prompt,
    cwd,
    taskSecret: null,
    teamInstructions: isNonEmptyString(args.team_instructions) ? args.team_instructions : null,
    runContext: hasRunContext ? args.run_context : null,
    stage: primaryRoute.routing.stage,
    runGuard: primaryAttempt.runGuard,
    hardTimeoutSeconds: routeLimits.hardSeconds,
    model: primaryRoute.model,
    reasoningEffort: primaryAttempt.record.reasoningEffort,
    serviceTier: normalizeServiceTier(
      args.serviceTier
      ?? args.service_tier
      ?? resourceProfile.profile?.serviceTier
      ?? resourceProfile.profile?.service_tier,
      provider
    ),
    approvalMode: resolvedMode,
    timeout,
    sessionId: args.session_id,
    taskId,
    runner: args.runner,
    policy: policyPath,
    includeDirs: args.include_dirs,
    readDirs: readDirs.dirs,
    allowedTools: mergeStringLists(args.allowedTools, args.allowed_tools, resourceGroup?.allowedTools, resourceGroup?.allowed_tools),
    groupConfig: args.groupConfig || (resourceGroup ? { name: resourceGroupName, ...resourceGroup } : undefined),
    skill: args.skill,
    chat_id: args.chat_id,
  };

  const executionConfig = {
    resourceGroup: resourceGroupName,
    group: resourceGroup,
    runtimeProfiles: routedProfiles,
    provider,
    model: taskOpts.model ?? null,
    approvalMode: resolvedMode,
    timeout,
    policy: policyPath,
    contextMode,
  };

  await registerAdmission(ledgerAdmissionId, taskId, () => {
    createTask(taskId, args.prompt, args.on_wait_hint, resolvedMode, cwd,
      agentDef?.slug ?? args.agent_slug ?? 'unknown',
      args.parent_chat_id, args.chat_id,
      agentDef?.icon, agentDef?.color,
      resourceGroupName,
      {
        ...primaryAttempt.record,
        accessScope,
        serviceTier: taskOpts.serviceTier ?? null,
        runner: args.runner ?? null,
        skill: args.skill ?? null,
        contextMode,
        files: fileHints,
        sessionId: args.session_id ?? null,
        admissionId: ledgerAdmissionId,
        eventSeq,
        promptSha256: sha256(prompt),
        promptBytes: Buffer.byteLength(prompt, 'utf8'),
        modelSha256: sha256(taskOpts.model ?? ''),
        resourceConfigSha256: sha256(stableJson(executionConfig)),
      },
    );
  });

  try {
    taskOpts.taskSecret = getTaskSecretStore().mint({
      taskId,
      admissionId: ledgerAdmissionId,
      serverAssignedSlug,
      // Bind the restriction before the provider can call back, even before Portal sees the task id.
      scope: args.recovery_attempt && args.read_only && primaryRoute.routing.stage === 'orchestrate'
        ? { ...accessScope, diagnostic: true } : accessScope,
    }).secret;
  } catch {
    console.error('[agent-pool] Task identity unavailable. Check the secret store permissions.');
    taskOpts.taskSecret = null;
  }

  const preflightOf = (profile, index) => preflightAttempt({
    route: profile.routing,
    approvalMode: resolvedMode,
    source: index === 0 ? 'delegate_task' : `delegate_task fallback profile ${index + 1}`,
  });

  async function runWithProfileFallback() {
    let lastResult = null;
    // The attempt that ended without credits, while no later profile took the work or can take it after a wait.
    let unpaid = null;
    for (let index = 0; index < routedProfiles.length; index++) {
      let profile = routedProfiles[index];
      let requirementError = providerRequirementError(profile.provider);
      // The route and the provider's login and quota again right before this attempt starts: a policy
      // edit or a new availability report since the task was accepted applies to it.
      let preflight = preflightOf(profile, index);
      let result;
      let started = !requirementError && preflight.ok;

      if (requirementError) {
        result = makeProviderFailureResult(errorResponseText(requirementError));
      } else if (!preflight.ok) {
        pushTaskEvent(taskId, {
          type: 'route_refused',
          reason: preflight.reason,
          message: preflight.message,
          attempt: index + 1,
        });
        result = makeProviderFailureResult(preflight.message);
      } else {
        let attempt = attemptOf(profile);
        Object.assign(getTask(taskId) ?? {}, attempt.record);
        let runFn = selectStreamingRunner(profile.provider, taskId);
        if (readDirs.dirs.length && profile.provider !== READ_DIRS_PROVIDER) {
          pushTaskEvent(taskId, {
            type: 'read_dirs_ignored',
            provider: profile.provider,
            message: readDirsIgnored(profile.provider),
            attempt: index + 1,
          });
        }
        let directoriesNotice = readDirsNotice(profile.provider, readDirs.dirs);
        let withNotice = text => (directoriesNotice && text ? `${directoriesNotice}\n\n${text}` : text);
        let allowedTools = mergeStringLists(args.allowedTools, args.allowed_tools, profile.allowedTools, taskOpts.allowedTools);
        let attemptOpts = {
          ...taskOpts,
          runGuard: attempt.runGuard,
          prompt: withNotice(taskOpts.prompt),
          model: profile.model,
          reasoningEffort: profile.reasoningEffort,
          serviceTier: profile.serviceTier,
          allowedTools: accessScope?.working
            ? narrowedToolList(allowedTools, accessScope.tools, profile.provider) : allowedTools,
          // The first attempt's native session id is the task id; a retry needs a fresh one.
          newSessionId: index === 0 ? taskId : randomUUID(),
          // The live model check judges every reported model against this attempt's route.
          route: profile.routing,
        };
        let running = getTask(taskId);
        if (running) running.onLateResult = (late) => {
          late.provider = profile.provider;
          checkAttemptRoute(late, profile.routing, attempt.runGuard);
          late.effortCheck ??= effortCheck(profile.reasoningEffort ?? null, null);
          settleProviderLimit(late, profile);
        };
        try {
          result = await runFn(attemptOpts);
        } catch (err) {
          if (index >= routedProfiles.length - 1) throw err;
          result = makeProviderFailureResult(err.message || 'provider runner failed');
        }
        if (result) result.provider = profile.provider;
        let routeCheck = checkAttemptRoute(result, profile.routing, attempt.runGuard);
        // Runners that cannot observe their effort leave it null: "not reported", never the requested value.
        if (result && !result.effortCheck) result.effortCheck = effortCheck(profile.reasoningEffort ?? null, null);
        // A run the live model check stopped reported its violation already (claude-runner.js).
        if (routeCheck.mismatch && !result?.routeViolation) {
          pushTaskEvent(taskId, {
            type: 'route_violation',
            message: routeCheck.message,
            failed: routeCheck.fail,
            stopped: routeCheck.stop,
            requested: result.routeCheck?.requested ?? null,
            actual: result.routeCheck?.actual ?? [],
            attempt: index + 1,
          });
          console.error(`[agent-pool] ${routeCheck.message} (task ${taskId})`);
        }
        // An unauthorized model ends the task: no fallback profile runs after it.
        if (routeCheck.stop) return result;
      }

      settleProviderLimit(result, profile, preflight.ok);
      // A CLI that could not start, or stalled before its first step, took no work either.
      let hasRun = started && (result?.exitCode !== -1 || (result.bootstrapStalled && !result.nothingStarted));
      if (hasRun) unpaid = result?.providerLimit?.kind === 'credits' ? result : null;
      else if (!requirementError && ['cooldown', 'quota'].includes(preflight.reason)) unpaid = null;
      lastResult = result;
      let task = getTask(taskId);
      // A limited provider answers with its limit text: that is not the work of a run.
      let isLimitAnswer = result?.providerLimit && !hasOwnAnswer(result);
      // A resumed conversation or a recovery turn gets one start: its orchestrator decides what follows. Any other run
      // moves on only when it did nothing, or when its answer is the limit text of its provider.
      let unsafeRetry = isShuttingDown() || task?.status !== 'running' || (started && (args.recovery_attempt === true || taskOpts.sessionId))
        || result?.resumeFailure || result?.routeViolation
        || result?.stopped || result?.suspended || (result?.response && !isLimitAnswer)
        || result?.toolCalls?.length || result?.toolResults?.length
        || result?.outcome?.tools.length || result?.mayHaveActed
        || result?.exitCode === null || (result?.bootstrapStalled && !result.nothingStarted);
      if (unsafeRetry || !isFailedRunResult(result) || index >= routedProfiles.length - 1) {
        if (task) task.hasNextProfile = index < routedProfiles.length - 1;
        return hasRun ? result : unpaid ?? result;
      }

      let nextProfile = routedProfiles[index + 1];
      pushTaskEvent(taskId, {
        type: 'provider_fallback',
        resourceGroup: resourceGroupName,
        from: profile,
        to: nextProfile,
        reason: resultFailureReason(result),
        // The result of the task is the one of its last attempt: the limit of this one is kept here.
        ...(result.providerLimit ? { providerLimit: result.providerLimit } : {}),
        attempt: index + 2,
        total: routedProfiles.length,
      });
      console.error(`[agent-pool] Provider fallback for task ${taskId}: ${profile.provider}/${profile.model || 'default'} -> ${nextProfile.provider}/${nextProfile.model || 'default'}`);
    }
    return lastResult;
  }

  if (!admission.admitted && !admission.terminal) {
    writeWaiterSpec(ledgerAdmissionId, {
      tool: approvalMode === 'plan' ? 'delegate_task_readonly' : 'delegate_task',
      args,
      taskId,
    });
  }
  // The answer names the profile that starts, which is a later one while the provider of the first is limited.
  const starting = attemptOf(routedProfiles.find((profile, index) =>
    !providerRequirementError(profile.provider) && preflightOf(profile, index).ok) ?? primaryRoute).record;
  startWhenAdmitted(taskId, admission, () => admitAgent(admissionRequest), { admissionId: ledgerAdmissionId })
    .then(async (started) => {
      removeWaiterSpec(ledgerAdmissionId);
      if (!started) return;
      const result = await runWithProfileFallback();
      if (isFailedRunResult(result)) {
        failTask(taskId, resultFailureReason(result), result);
        return;
      }
      completeTask(taskId, result);
    })
    .catch((err) => failTask(taskId, err.message));

  const mode = resolvedMode;
  const runnerInfo = args.runner ? `\n- **Runner**: ${args.runner}` : '';
  const skillInfo = args.skill ? `\n- **Skill**: ${args.skill}` : '';
  const policyInfo = policyPath ? `\n- **Policy**: ${policyPath}` : '';

  // System load awareness
  const load = getSystemLoad();
  const loadInfo = load.warning ? `\n\n${load.warning}` : '';
  // A full resource group waits like any capacity refusal; the caller also sees the groups with room.
  const groupAlternatives = admission.reason === 'group_capacity'
    ? buildAvailableGroupsSummary(cwd, { excludeName: resourceGroupName, requestedCount: 1 })
    : '';
  const waitInfo = admission.admitted ? '' : `\n\nWaiting for capacity, starts automatically: ${admission.message}${groupAlternatives}`;
  const readDirsApplied = starting.provider === READ_DIRS_PROVIDER;
  const readDirsInfo = readDirs.dirs.length && !readDirsApplied
    ? `\n- **Read directories**: ignored, ${starting.provider} cannot limit a directory to reading (its CLI permission layer)`
    : '';
  const routeInfo = `\n- **Model**: ${starting.provider}/${starting.model ?? 'none'} (${starting.routing.source}: ${starting.routing.reason})`;

  return {
    content: [{
      type: 'text',
      text: `${emoji} ${label}\n\n- **Task ID**: \`${taskId}\`\n- **Mode**: ${mode}${routeInfo}${runnerInfo}${skillInfo}${policyInfo}${readDirsInfo}\n- **Prompt**: ${preview(args.prompt, 100)}...${loadInfo}${waitInfo}\n\nUse \`get_task_result\` with this task_id to check status.`,
    }],
    structuredContent: {
      taskId,
      routing: {
        ...starting.routing,
        skippedProfiles: routed.skipped,
      },
      ...(readDirs.dirs.length ? {
        readDirs: {
          dirs: readDirs.dirs,
          applied: readDirsApplied,
        },
      } : {}),
    },
  };
}

function handleDelegateTask(args, resume) {
  return handleDelegate(args, {
    approvalMode: loadConfig().safety.defaultApprovalMode,
    emoji: '🚀',
    label: 'Task delegated.',
  }, resume);
}

function handleDelegateReadonly(args, resume) {
  return handleDelegate(args, {
    approvalMode: 'plan',
    emoji: '🔍',
    label: 'Analysis task delegated (read-only access).',
  }, resume);
}

/**
 * After a restart, the waiting tasks of direct callers whose Agent Pool process is gone wait again under
 * their task ids (admission-queue.js keeps their launch specs). Nothing ran for them yet.
 */
function resumeWaitingTasks() {
  return adoptOrphanWaiters((spec, { eventSeq }) => {
    let handler = spec.tool === 'delegate_task_readonly' ? handleDelegateReadonly : handleDelegateTask;
    return handler(spec.args, {
      taskId: spec.taskId,
      eventSeq,
    });
  }).then((adopted) => {
    if (adopted.length) console.error(`[agent-pool] Resumed ${adopted.length} waiting task(s) after a restart.`);
  }).catch((err) => {
    console.error(`[agent-pool] Waiting tasks were not resumed: ${err.message}`);
  });
}

/**
 * @param {object} args
 * @returns {Promise<object>}
 */
async function handleListSessions(args) {
  const sessions = await listAntigravitySessions(args.cwd ?? defaultCwd);
  if (sessions.length === 0) {
    return { content: [{ type: 'text', text: 'No Antigravity conversations found, or this CLI version does not expose conversation enumeration.' }] };
  }
  const lines = sessions.map(
    (s) => `- **${s.index}**. ${s.preview} (${s.timeAgo}) \`${s.sessionId}\``,
  );
  return {
    content: [{ type: 'text', text: `## Available Sessions (${sessions.length})\n\n${lines.join('\n')}` }],
  };
}

/**
 * @param {object} args
 * @returns {object}
 */
function handleListSkills(args) {
  const skills = listSkills(args.cwd ?? defaultCwd, { files: args.files || [] });
  if (args.json) { return { content: [{ type: 'text', text: JSON.stringify(skills) }] }; }
  
  if (skills.length === 0) {
    return { content: [{ type: 'text', text: 'No skills found. Use create_skill to create one.' }] };
  }
  const lines = skills.map(
    (s) => `- **${s.name}** — ${s.description} (\`${s.fileName}\`) [${s.tier}]`,
  );
  return {
    content: [{ type: 'text', text: `## Available Skills (${skills.length})\n\n${lines.join('\n')}` }],
  };
}

/**
 * @param {object} args
 * @returns {object}
 */
function handleGetSkillContent(args) {
  const skillName = args.name || args.skill_name || args.skill;
  if (!skillName) {
    return { content: [{ type: 'text', text: 'Missing skill name. Use `name`.' }], isError: true };
  }

  const skill = getSkillContent(args.cwd ?? defaultCwd, skillName, { files: args.files || [] });
  if (!skill) {
    return { content: [{ type: 'text', text: `Skill not found: ${skillName}` }], isError: true };
  }

  return { content: [{ type: 'text', text: JSON.stringify(skill, null, 2) }] };
}

/**
 * @param {object} args
 * @returns {object}
 */
function handleCreateSkill(args) {
  const filePath = createSkill(args.cwd ?? defaultCwd, args.skill_name, args.description, args.instructions);
  return {
    content: [{
      type: 'text',
      text: `✅ Skill created: \`${args.skill_name}\`\nPath: \`${filePath}\`\n\nUse with delegate_task: \`skill: "${args.skill_name}"\``,
    }],
  };
}

/**
 * @param {object} args
 * @returns {object}
 */
function handleDeleteSkill(args) {
  const deleted = deleteSkill(args.cwd ?? defaultCwd, args.skill_name);
  return {
    content: [{
      type: 'text',
      text: deleted ? `✅ Skill deleted: \`${args.skill_name}\`` : `❌ Skill not found: \`${args.skill_name}\``,
    }],
  };
}

/**
 * @returns {object}
 */
function handleInstallSkill() {
  // Install from Open Memory will be handled by the portal API in the future.
  // For now, this tool is a no-op since there are no external tiers.
  return {
    content: [{
      type: 'text',
      text: `ℹ️ Skill installation from external sources is now managed via the Agent Portal UI.\nUse \`create_skill\` to create skills directly, or install from Open Memory through the portal.`,
    }],
  };
}

// ─── Scheduler Handlers ─────────────────────────────────────────────

/**
 * @param {object} args
 * @returns {object}
 */
function handleScheduleTask(args = {}) {
  if (!isNonEmptyString(args.prompt)) {
    return {
      content: [{ type: 'text', text: '❌ Missing required `prompt` argument for schedule_task.' }],
      isError: true,
    };
  }
  if (!isNonEmptyString(args.cron)) {
    return {
      content: [{ type: 'text', text: '❌ Missing required `cron` argument for schedule_task.' }],
      isError: true,
    };
  }

  const cwd = args.cwd ?? defaultCwd;
  if (args.provider && !isValidProvider(args.provider)) {
    return { content: [{ type: 'text', text: unknownProviderMessage(args.provider, 'schedule_task') }], isError: true };
  }
  // Checked now and again by the daemon at each run (the policy may change in between).
  let route = resolveExecutionRoute({
    source: 'schedule_task',
    provider: args.provider,
    stage: 'schedule',
    model: args.model,
    approvalMode: args.approval_mode || 'yolo',
  });
  if (!route.ok) return routeRefusalResult(route.refusal);
  try {
    let provider = route.provider;
    const result = addSchedule(cwd, {
      prompt: args.prompt,
      cron: args.cron,
      provider,
      model: route.model,
      reasoningEffort: normalizeReasoningEffort(args.reasoningEffort ?? args.reasoning_effort, provider),
      serviceTier: normalizeServiceTier(args.serviceTier ?? args.service_tier, provider),
      skill: args.skill,
      approvalMode: args.approval_mode,
      catchup: args.catchup,
      taskCwd: args.cwd,
    });

    return {
      content: [{
        type: 'text',
        text: `⏰ Task scheduled.\n\n- **Schedule ID**: \`${result.scheduleId}\`\n- **Cron**: \`${args.cron}\`\n- **Next run**: ${result.nextRun || 'unknown'}\n- **Prompt**: ${preview(args.prompt, 100)}...\n\nDaemon is running in the background. Results are saved in local portal project state.\nUse \`list_schedules\` to see all schedules, \`get_scheduled_results\` to read outputs.`,
      }],
    };
  } catch (error) {
    return { content: [{ type: 'text', text: `❌ Failed to schedule: ${error.message}` }], isError: true };
  }
}

/**
 * @param {object} args
 * @returns {object}
 */
function handleListSchedules(args) {
  const cwd = args.cwd ?? defaultCwd;
  const schedules = listSchedules(cwd);
  const daemon = getDaemonStatus(cwd);

  if (schedules.length === 0) {
    return { content: [{ type: 'text', text: `No scheduled tasks.\n\nDaemon: ${daemon.running ? `running (pid ${daemon.pid})` : 'not running'}` }] };
  }

  const lines = schedules.map((s) =>
    `- **${s.id}** | \`${s.cron}\` | next: ${s.nextRun || '?'} | last: ${s.lastRun || 'never'}\n  ${preview(s.prompt, 80)}`,
  );

  return {
    content: [{
      type: 'text',
      text: `## Scheduled Tasks (${schedules.length})\n\nDaemon: ${daemon.running ? `✅ running (pid ${daemon.pid})` : '❌ not running'}\n\n${lines.join('\n')}`,
    }],
  };
}

/**
 * @param {object} args
 * @returns {object}
 */
function handleCancelSchedule(args) {
  const cwd = args.cwd ?? defaultCwd;
  const removed = removeSchedule(cwd, args.schedule_id);
  return {
    content: [{
      type: 'text',
      text: removed
        ? `✅ Schedule \`${args.schedule_id}\` cancelled. Daemon will auto-exit when no schedules remain.`
        : `❌ Schedule \`${args.schedule_id}\` not found.`,
    }],
  };
}

/**
 * @param {object} args
 * @returns {object}
 */
function handleGetScheduledResults(args) {
  const cwd = args.cwd ?? defaultCwd;
  const results = getScheduledResults(cwd, args.schedule_id);

  if (results.length === 0) {
    return { content: [{ type: 'text', text: 'No scheduled results yet.' }] };
  }

  const lines = results.map((r) => {
    let error = diagnosticLine(r.error);
    return `### ${r.scheduleId} — ${r.executedAt}\n- Exit: ${r.exitCode}\n- Events: ${r.totalEvents}${error ? `\n- Error: ${error}` : ''}\n\n\`\`\`\n${(r.response || '').substring(0, 500)}\n\`\`\``;
  });

  return {
    content: [{
      type: 'text',
      text: `## Scheduled Results (${results.length})\n\n${lines.join('\n\n')}`,
    }],
  };
}

// ─── Pipeline Handlers ─────────────────────────────────────────────

/**
 * @param {object} args
 * @returns {object}
 */
function handleCreatePipeline(args) {
  const cwd = args.cwd ?? defaultCwd;
  let badStep = args.steps.findIndex(step => step.provider && !isValidProvider(step.provider));
  if (badStep >= 0) {
    return { content: [{ type: 'text', text: unknownProviderMessage(args.steps[badStep].provider, `create_pipeline steps[${badStep}]`) }], isError: true };
  }
  // A step's explicit provider and model are checked now; the daemon routes every step again when it
  // starts it (a group step's provider and model come from the group at that time).
  for (let [index, step] of args.steps.entries()) {
    if (step.type === 'execution_node' || (!step.provider && !step.model)) continue;
    let route = resolveExecutionRoute({
      source: `create_pipeline steps[${index}]`,
      provider: step.provider,
      stage: 'pipeline',
      model: step.model,
      approvalMode: step.approvalMode || step.approval_mode || 'yolo',
    });
    if (!route.ok) return routeRefusalResult(route.refusal);
  }
  let steps = args.steps.map(step => {
    let provider = step.provider || defaultProvider();
    return {
      ...step,
      reasoningEffort: normalizeReasoningEffort(step.reasoningEffort ?? step.reasoning_effort, provider),
      serviceTier: normalizeServiceTier(step.serviceTier ?? step.service_tier, provider),
    };
  });
  const result = createPipeline(cwd, { ...args, steps });
  return {
    content: [{
      type: 'text',
      text: `✅ Pipeline created.\n\n- **Pipeline ID**: \`${result.pipelineId}\`\n- **Steps**: ${args.steps.length}`
    }],
  };
}

/**
 * @param {object} args
 * @returns {object}
 */
function handleRunPipeline(args) {
  const cwd = args.cwd ?? defaultCwd;
  const result = runPipeline(cwd, args.pipeline_id);
  if (!result) {
    return {
      content: [{ type: 'text', text: `❌ Pipeline \`${args.pipeline_id}\` not found.` }],
      isError: true,
    };
  }
  return {
    content: [{
      type: 'text',
      text: `🚀 Pipeline started.\n\n- **Run ID**: \`${result.runId}\``
    }],
  };
}

/**
 * @param {object} args
 * @returns {object}
 */
function handleListPipelines(args) {
  const cwd = args.cwd ?? defaultCwd;
  const pipelines = listPipelines(cwd);
  const runs = listRuns(cwd);
  if (args.json) { return { content: [{ type: 'text', text: JSON.stringify(pipelines) }] }; }
  
  const parts = [];

  if (pipelines.length > 0) {
    const lines = pipelines.map(p => `- **${p.name}** (\`${p.id}\`) — ${p.steps.length} steps`);
    parts.push(`## Pipelines (${pipelines.length})\n\n${lines.join('\n')}`);
  }

  const activeRuns = runs.filter(r => r.status === 'running');
  const recentRuns = runs.filter(r => r.status !== 'running').slice(0, 5);

  if (activeRuns.length > 0) {
    const emojiMap = { success: '[OK]', failed: '[ERR]', running: '[RUN]', pending: '[PAUSE]', bounce_pending: '[BOUNCE]', waiting_bounce: '[WAIT]', skipped: '[SKIP]', cancelled: '[STOP]' };
    const lines = activeRuns.map(r => {
      const stepsSummary = Object.entries(r.steps).map(([n, s]) => `${emojiMap[s.status] || '[?]'} ${n}`).join(' → ');
      return `- \`${r.id}\` (${r.pipelineName}) ${stepsSummary}`;
    });
    parts.push(`## Active Runs (${activeRuns.length})\n\n${lines.join('\n')}`);
  }

  if (recentRuns.length > 0) {
    const lines = recentRuns.map(r => `- \`${r.id}\` ${r.status === 'success' ? '[OK]' : '[ERR]'} ${r.pipelineName} (${r.completedAt || ''})`);
    parts.push(`## Recent Runs\n\n${lines.join('\n')}`);
  }

  if (parts.length === 0) {
    return { content: [{ type: 'text', text: 'No pipelines found.' }] };
  }

  return {
    content: [{ type: 'text', text: parts.join('\n\n') }],
  };
}

/**
 * @param {object} args
 * @returns {object}
 */
function handleGetPipelineStatus(args) {
  const cwd = args.cwd ?? defaultCwd;
  const run = getRun(cwd, args.run_id);
  
  if (!run) {
    return { content: [{ type: 'text', text: `[ERR] Pipeline run \`${args.run_id}\` not found.` }], isError: true };
  }

  const emojiMap = {
    success: '[OK]',
    failed: '[ERR]',
    running: '[RUN]',
    pending: '[PAUSE]',
    bounce_pending: '[BOUNCE]',
    waiting_bounce: '[WAIT]',
    skipped: '[SKIP]',
    cancelled: '[STOP]',
  };

  const lines = Object.entries(run.steps).map(([name, s]) => {
    const emoji = emojiMap[s.status] || s.status;
    let details = [];
    if (s.exitCode !== undefined && s.exitCode !== null) details.push(`exit ${s.exitCode}`);
    let error = diagnosticLine(s.error);
    if (error) details.push(error);
    return `- ${emoji} **${name}**: ${s.status}${details.length ? ` — ${details.join(' — ')}` : ''}`;
  });

  return {
    content: [{
      type: 'text',
      text: `## Pipeline Status: \`${args.run_id}\`\n**Status**: ${run.status}\n\n${lines.join('\n')}`
    }],
  };
}

/**
 * @param {object} args
 * @returns {object}
 */
function handleCancelPipeline(args) {
  const cwd = args.cwd ?? defaultCwd;
  const success = cancelRun(cwd, args.run_id);
  return {
    content: [{
      type: 'text',
      text: success ? `✅ Pipeline \`${args.run_id}\` cancelled.` : `❌ Failed to cancel pipeline \`${args.run_id}\` (not found or not running).`
    }],
  };
}

/**
 * @param {object} args
 * @returns {object}
 */
function handleSignalStepComplete(args) {
  const cwd = args.cwd ?? defaultCwd;
  const result = signalStepComplete(cwd, args.step_name, args.output, args.run_id);
  if (result.success) {
    return {
      content: [{
        type: 'text',
        text: `✅ Step \`${args.step_name}\` marked as complete.`
      }],
    };
  } else {
    return {
      content: [{
        type: 'text',
        text: `❌ Failed to signal step completion. Step might not be running or run not found.`
      }],
      isError: true,
    };
  }
}

/**
 * @param {object} args
 * @returns {object}
 */
function handleBounceBack(args) {
  const cwd = args.cwd ?? defaultCwd;
  const info = bounceBack(cwd, args.step_name, args.reason, args.run_id);
  if (info.success) {
    return {
      content: [{
        type: 'text',
        text: `↩️ Task bounced back to \`${args.step_name}\`.\nReason: ${args.reason}\nBounces: ${info.bounceCount}/${info.maxBounces}`
      }],
    };
  } else {
    return {
      content: [{
        type: 'text',
        text: `❌ Failed to bounce back. Pipeline might have reached max bounces or step not found.`
      }],
      isError: true,
    };
  }
}

/**
 * @param {object} args
 * @returns {object}
 */
function handleGetUsageGuide(args) {
  const guidePath = path.resolve(__dirname, '..', 'GUIDE.md');
  if (!fs.existsSync(guidePath)) {
    return { content: [{ type: 'text', text: 'Guide not found.' }], isError: true };
  }
  
  const fullContent = fs.readFileSync(guidePath, 'utf-8');
  
  if (!args.topic) {
    return { content: [{ type: 'text', text: fullContent }] };
  }
  
  const topicLower = args.topic.toLowerCase();
  const lines = fullContent.split('\n');
  let inTopic = false;
  let topicContent = [];
  
  for (const line of lines) {
    if (line.toLowerCase().startsWith(`## ${topicLower}`)) {
      inTopic = true;
      topicContent.push(line);
      continue;
    }
    
    if (inTopic && line.startsWith('## ')) {
      break; // End of section
    }
    
    if (inTopic) {
      topicContent.push(line);
    }
  }
  
  if (topicContent.length === 0) {
    return { content: [{ type: 'text', text: `Topic '${args.topic}' not found in the guide.\n\nAvailable topics: delegation, pipelines, scheduling, skills, peer-review, sessions.` }] };
  }
  
  return { content: [{ type: 'text', text: topicContent.join('\n').trim() }] };
}

// ─── Group Helpers ──────────────────────────────────────────────

/**
 * @param {string} cwd
 * @param {{ excludeName?: string, requestedCount?: number }} [options]
 * @returns {string}
 */
function buildAvailableGroupsSummary(cwd, options = {}) {
  let requestedCount = Math.max(1, Number(options.requestedCount) || 1);
  let groups = [];
  try {
    groups = listGroups(cwd);
  } catch {
    return '';
  }
  if (options.excludeName) {
    groups = groups.filter(g => g.name !== options.excludeName);
  }
  if (groups.length === 0) {
    return options.excludeName
      ? '\n\nNo other resource groups are available in this workspace.'
      : '\n\nNo resource groups are defined in this workspace. Use `create_group` to create one.';
  }

  let availableGroups = groups.filter((group) => groupHasCapacity(group, requestedCount));
  if (availableGroups.length === 0) {
    return options.excludeName
      ? '\n\nNo other resource groups currently have capacity in this workspace.'
      : '\n\nNo resource groups currently have capacity in this workspace.';
  }

  let lines = availableGroups.map((group) => {
    let details = formatGroupFallbackDetails(group);
    return details ? `  - \`${group.name}\` (${details})` : `  - \`${group.name}\``;
  });
  return `\n\nAvailable resource groups (${availableGroups.length}):\n${lines.join('\n')}`;
}

/**
 * @param {object} group
 * @param {number} requestedCount
 * @returns {boolean}
 */
function groupHasCapacity(group, requestedCount) {
  if (!group.max_agents) return true;
  return getGroupActiveCount(group.name) + requestedCount <= group.max_agents;
}

/**
 * @param {string} name
 * @returns {number}
 */
function getGroupActiveCount(name) {
  // Single capacity authority: a best-effort lock-free read of the slot ledger
  // (the authoritative gate is `acquire` under the lock in handleDelegate).
  try {
    return getSlotLedger().activeCountSync(name);
  } catch {
    return 0;
  }
}

/**
 * @param {object} group
 * @returns {string}
 */
function formatGroupFallbackDetails(group) {
  let parts = [];
  if (group.provider) parts.push(`provider: ${group.provider}`);
  if (group.model) parts.push(`model: ${group.model}`);
  if (Array.isArray(group.profiles) && group.profiles.length > 0) {
    let profiles = group.profiles
      .map((profile) => formatProfileFallback(profile, group))
      .filter(Boolean);
    if (profiles.length > 0) {
      parts.push(`fallback: ${profiles.join(' -> ')}`);
    }
  }
  if (group.max_agents) {
    parts.push(`capacity: ${getGroupActiveCount(group.name)}/${group.max_agents}`);
  }
  return parts.join(', ');
}

/**
 * @param {object} profile
 * @param {object} group
 * @returns {string}
 */
function formatProfileFallback(profile, group) {
  let provider = profile.provider || group.provider || defaultProvider();
  let model = profile.model || group.model || 'routed';
  return `${provider}/${model}`;
}

// ─── Group Handlers ─────────────────────────────────────────────

/**
 * @param {object} args
 * @returns {object}
 */
function handleCreateGroup(args) {
  const cwd = args.cwd ?? defaultCwd;
  const result = createGroup(cwd, {
    name: args.name,
    provider: args.provider,
    model: args.model,
    reasoningEffort: args.reasoningEffort,
    profiles: args.profiles,
    roles: args.roles,
    runner: args.runner,
    skill: args.skill,
    policy: args.policy,
    approval_mode: args.approval_mode,
    max_agents: args.max_agents,
    timeout: args.timeout,
    include_dirs: args.include_dirs,
    allowed_tools: args.allowed_tools || args.allowedTools,
    rotation_mode: args.rotation_mode,
    tolerances: args.tolerances,
    model_tier: args.model_tier,
    opencode_catalog_override: args.opencode_catalog_override,
  });

  const configParts = [];
  if (args.provider) configParts.push(`provider: ${args.provider}`);
  if (args.model) configParts.push(`model: ${args.model}`);
  if (args.profiles?.length) configParts.push(`profiles: ${args.profiles.length}`);
  if (args.runner) configParts.push(`runner: ${args.runner}`);
  if (args.skill) configParts.push(`skill: ${args.skill}`);
  if (args.policy) configParts.push(`policy: ${args.policy}`);
  if (args.approval_mode) configParts.push(`approval: ${args.approval_mode}`);
  if (args.max_agents) configParts.push(`max: ${args.max_agents}`);
  if (args.timeout) configParts.push(`timeout: ${args.timeout}s`);
  if (args.opencode_catalog_override === true) configParts.push('OpenCode catalog override: enabled');

  return {
    content: [{
      type: 'text',
      text: `✅ Group ${result.created ? 'created' : 'updated'}: \`${args.name}\`${configParts.length > 0 ? `\n- ${configParts.join('\n- ')}` : ''}\n\nUse \`delegate_to_group\` to send tasks to this group.`,
    }],
  };
}

/**
 * @param {object} args
 * @returns {object}
 */
function handleListGroups(args) {
  const cwd = args.cwd ?? defaultCwd;
  const groups = listGroups(cwd);
  if (args.json) { return { content: [{ type: 'text', text: JSON.stringify(groups) }] }; }

  if (groups.length === 0) {
    return { content: [{ type: 'text', text: 'No groups defined. Use `create_group` to create one.' }] };
  }

  const lines = groups.map((g) => {
    const parts = [];
    if (g.provider) parts.push(`provider: ${g.provider}`);
    if (g.model) parts.push(`model: ${g.model}`);
    if (g.profiles?.length) parts.push(`profiles: ${g.profiles.length}`);
    if (g.runner) parts.push(`runner: ${g.runner}`);
    if (g.skill) parts.push(`skill: ${g.skill}`);
    if (g.policy) parts.push(`policy: ${g.policy}`);
    if (g.approval_mode) parts.push(`approval: ${g.approval_mode}`);
    if (g.max_agents) parts.push(`max: ${g.max_agents}`);
    if (g.timeout) parts.push(`timeout: ${g.timeout}s`);
    return `- **${g.name}** — ${parts.join(', ') || 'no config'}`;
  });

  return {
    content: [{ type: 'text', text: `## Agent Groups (${groups.length})\n\n${lines.join('\n')}` }],
  };
}

/**
 * @param {object} args
 * @returns {object}
 */
function handleDeleteGroup(args) {
  const cwd = args.cwd ?? defaultCwd;
  if (!args.name) {
    return {
      content: [{ type: 'text', text: '❌ Missing required `name` argument for delete_group.' }],
      isError: true,
    };
  }
  const deleted = deleteGroup(cwd, args.name);
  if (!deleted) {
    return {
      content: [{ type: 'text', text: `❌ Group \`${args.name}\` not found. Use \`list_groups\` to see available groups.` }],
      isError: true,
    };
  }
  return {
    content: [{ type: 'text', text: `🗑️ Group deleted: \`${args.name}\`` }],
  };
}

/**
 * @param {object} args
 * @returns {object}
 */
async function handleDelegateToGroup(args) {
  const cwd = args.cwd ?? defaultCwd;
  const group = getGroup(cwd, args.group);

  if (!group) {
    let summary = buildAvailableGroupsSummary(cwd, { requestedCount: args.count ?? 1 });
    let text = `❌ Group \`${args.group}\` not found.${summary}`;
    return {
      content: [{ type: 'text', text }],
      isError: true,
    };
  }

  const count = args.count ?? 1;

  // Check max_agents limit
  if (group.max_agents && count > group.max_agents) {
    let summary = buildAvailableGroupsSummary(cwd, {
      excludeName: args.group,
      requestedCount: count,
    });
    let text = [
      `❌ Requested ${count} agents but group \`${args.group}\` allows max`,
      `${group.max_agents}.${summary}`,
    ].join(' ');
    return {
      content: [{
        type: 'text',
        text,
      }],
      isError: true,
    };
  }

  const taskIds = [];
  const notStarted = [];

  for (let i = 0; i < count; i++) {
    const profile = getGroupNextProfile(cwd, args.group, group);
    const delegateArgs = {
      prompt: count > 1 ? `[Agent ${i + 1}/${count} in group "${args.group}"]\n\n${args.prompt}` : args.prompt,
      cwd,
      provider: args.provider || profile.provider || group.provider || undefined,
      model: args.model || profile.model || group.model || undefined,
      reasoningEffort: args.reasoningEffort ?? args.reasoning_effort ?? profile.profile?.reasoningEffort ?? profile.profile?.reasoning_effort,
      serviceTier: args.serviceTier ?? args.service_tier ?? profile.profile?.serviceTier ?? profile.profile?.service_tier,
      approval_mode: args.approval_mode || group.approval_mode || undefined,
      agent_slug: args.agent_slug,
      system_prompt: args.system_prompt,
      team_instructions: args.team_instructions,
      run_context: args.run_context,
      context_mode: args.context_mode,
      files: args.files,
      chat_id: args.chat_id,
      parent_chat_id: args.parent_chat_id,
      session_id: args.session_id,
      on_wait_hint: args.on_wait_hint,
      runner: group.runner || undefined,
      skill: group.skill || undefined,
      policy: group.policy || undefined,
      include_dirs: args.include_dirs || group.include_dirs || undefined,
      allowed_tools: args.allowed_tools || args.allowedTools || group.allowed_tools || group.allowedTools || undefined,
      timeout: args.timeout ?? group.timeout ?? undefined,
      groupConfig: { name: args.group, ...group },
      resource_group: args.group,
      wait_for_capacity: args.wait_for_capacity,
    };

    const result = await handleDelegate(delegateArgs, {
      approvalMode: loadConfig().safety.defaultApprovalMode,
      emoji: '👥',
      label: `Group task (${args.group} #${i + 1})`,
    });

    // Extract task_id from response text
    const match = result.isError ? null : result.content[0].text.match(/`([0-9a-f-]{36})`/);
    if (match) taskIds.push(match[1]);
    else notStarted.push(result.content[0].text);
  }

  const notStartedInfo = notStarted.length > 0
    ? `\n\nNot started (${notStarted.length}):\n${notStarted.map((text) => `- ${text}`).join('\n')}`
    : '';
  return {
    content: [{
      type: 'text',
      text: `👥 Delegated to group \`${args.group}\` — ${taskIds.length} of ${count} agent(s) accepted.\n\n${taskIds.map((id, i) => `- Agent ${i + 1}: \`${id}\``).join('\n')}${notStartedInfo}\n\nUse \`get_task_result\` to check each agent's status.`,
    }],
  };
}

// ─── Messaging handlers ─────────────────────────────────────

function handleSendMessage(args) {
  const cwd = args.cwd ?? defaultCwd;
  const result = sendMessage(cwd, {
    channel: args.channel,
    payload: args.payload,
    from: args.from,
  });

  if (!result.success) {
    return {
      content: [{ type: 'text', text: `❌ Failed to send message: ${result.error || 'unknown error'}` }],
      isError: true,
    };
  }

  return {
    content: [{ type: 'text', text: `📨 Message sent to channel \`${result.channel}\`.` }],
  };
}

function handleGetMessages(args) {
  const cwd = args.cwd ?? defaultCwd;
  const result = getMessages(cwd, {
    channel: args.channel,
    clear: args.clear,
  });

  if (result.error) {
    return {
      content: [{ type: 'text', text: `❌ ${result.error}` }],
      isError: true,
    };
  }

  if (result.count === 0) {
    return {
      content: [{ type: 'text', text: `📭 No messages on channel \`${args.channel}\`.` }],
    };
  }

  const lines = result.messages.map((m, i) =>
    `**${i + 1}.** [${m.timestamp}] from \`${m.from}\`:\n\`\`\`json\n${JSON.stringify(m.payload, null, 2)}\n\`\`\``
  );

  return {
    content: [{
      type: 'text',
      text: `📬 **${result.count}** message(s) on channel \`${args.channel}\`${args.clear ? ' (cleared)' : ''}:\n\n${lines.join('\n\n')}`,
    }],
  };
}

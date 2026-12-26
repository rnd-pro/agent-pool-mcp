import { spawn } from 'node:child_process';
import { killGroup, trackChild, untrackChild } from './process-manager.js';
import { setTaskPid, setTaskSessionId, updateTaskResult, pushTaskEvent, pushTaskStderr } from '../tools/results.js';
import { loadConfig, withRouteHardLimit } from './config.js';
import { codexRunControls } from './codex-run-guard.js';
import { sessionDiagnostic, startFreshSessionOnMissing } from './missing-session.js';
import { createProcessWatchdog, runLimitRecord } from './timeout-manager.js';
import { createProviderRuntimeEnv } from './provider-config.js';
import { codexShellControls } from './shell-environment.js';
import { resolvePortalUrl } from './url-resolver.js';
import { TASK_SECRET_ENV } from './task-secret-store.js';
import { withTeamInstructions } from './team-instructions.js';
import { readTurnRecords, resumePrompt } from './codex-turn.js';
import {
  codexSnapshot,
  filteredStderrErrors,
  normalizeCodexEvent,
} from './codex-stream-events.js';
import { effortCheck, readCodexEffectiveEffort } from './codex-effective-effort.js';

const TASK_SECRET_HEADER = 'X-Agent-Portal-Task-Secret';

function sandboxMode(approvalMode) {
  if (approvalMode === 'plan') return 'read-only';
  if (approvalMode === 'auto_edit') return 'workspace-write';
  return 'danger-full-access';
}

const CODEX_CHAT_MCP_SERVER = 'agent-portal-chat';
const CODEX_HEADLESS_APPROVAL_ARGS = ['-a', 'never'];
const CODEX_CHAT_MCP_APPROVED_TOOLS = [
  'workflow_board',
  'get_portal_status',
  'get_orchestrator_status',
  'get_development_map',
  'get_chat_task_result',
  'get_chat_messages',
  'list_chats',
  'block_goal',
  'complete_goal',
];
const CODEX_BOOTSTRAP_IGNORED_EVENT_TYPES = new Set(['session_meta']);
const CODEX_BOOTSTRAP_IGNORED_PAYLOAD_TYPES = new Set(['task_started']);

function normalizeCodexSetting(value, name) {
  if (value === undefined || value === null) return null;
  if (typeof value !== 'string') {
    throw new Error(`Invalid ${name}: must be a string`);
  }
  let normalized = value.trim();
  if (!normalized) {
    throw new Error(`Invalid ${name}: must be a non-empty string`);
  }
  return normalized === 'default' ? null : normalized;
}

function tomlString(value) {
  return JSON.stringify(String(value));
}

function isBootstrapProgressEvent(event) {
  if (!event || typeof event !== 'object') return false;
  if (CODEX_BOOTSTRAP_IGNORED_EVENT_TYPES.has(event.type)) return false;
  if (event.type === 'event_msg') {
    let payloadType = event.payload?.type;
    return Boolean(payloadType && !CODEX_BOOTSTRAP_IGNORED_PAYLOAD_TYPES.has(payloadType));
  }
  return true;
}

function bootstrapTimeoutMs(config) {
  let seconds = Number(config.limits.bootstrapTimeout ?? 120);
  if (!Number.isFinite(seconds) || seconds <= 0) return 0;
  return seconds * 1000;
}

function isMissingRollout(result, sessionId) {
  if (!sessionId || !(result.exitCode > 0) || result.totalEvents !== 0) return false;
  if (result.errors.length !== 1) return false;
  let text = sessionDiagnostic(result.errors[0])
    .replace(/^(?:thread\/resume: )?thread\/resume failed: /i, '')
    .replace(/ \(code -32600\)$/, '');
  return text === `no rollout found for thread id ${sessionId}`;
}

/**
 * Runs one Codex turn as a child process. A resumed thread with no rollout restarts once in a fresh thread,
 * sending `fallbackPrompt` when the caller gives one.
 *
 * @param {object} options
 * @param {string} options.prompt the task text sent to the fresh thread when no fallbackPrompt is given
 * @param {string|null} [options.fallbackPrompt] the brief a fresh thread receives after a missing rollout
 * @param {string} options.cwd
 * @param {string|null} [options.model]
 * @param {string|null} [options.reasoningEffort]
 * @param {string|null} [options.serviceTier]
 * @param {string|null} [options.approvalMode]
 * @param {number|null} [options.timeout]
 * @param {string|null} [options.sessionId] the thread to resume, null for a fresh run
 * @param {string|null} [options.taskId]
 * @param {string|null} [options.chat_id]
 * @param {string|null} [options.taskSecret]
 * @param {string|null} [options.teamInstructions]
 * @param {object|null} [options.runContext]
 * @param {boolean} [options.resumeFallbackAttempted] true when this run is already the fresh retry
 * @param {number|null} [options.hardTimeoutSeconds]
 * @param {object|null} [options.runGuard]
 * @returns {Promise<object>} the run result
 */
export function runCodexStreaming({ prompt, fallbackPrompt = null, cwd, model, reasoningEffort, serviceTier, approvalMode, timeout, sessionId, taskId, chat_id, taskSecret, teamInstructions = null, runContext = null, resumeFallbackAttempted = false, hardTimeoutSeconds = null, runGuard = null }) {
  return new Promise((resolve, reject) => {
    let normalizedReasoningEffort;
    let normalizedServiceTier;
    try {
      normalizedReasoningEffort = normalizeCodexSetting(reasoningEffort, 'reasoningEffort');
      normalizedServiceTier = normalizeCodexSetting(serviceTier, 'serviceTier');
    } catch (error) {
      reject(error);
      return;
    }

    let finalPrompt = withTeamInstructions(prompt, {
      teamInstructions,
      runContext,
    });

    let args = sessionId
      ? [
        ...CODEX_HEADLESS_APPROVAL_ARGS,
        'exec', 'resume', '--json', '--skip-git-repo-check',
        '-c', `sandbox_mode=${tomlString(sandboxMode(approvalMode))}`,
      ]
      : [
        ...CODEX_HEADLESS_APPROVAL_ARGS,
        'exec', '--json', '--skip-git-repo-check', '-s', sandboxMode(approvalMode),
      ];

    let effectiveModel = model && model !== 'default' ? model : null;
    if (effectiveModel) {
      args.push('--model', effectiveModel);
    }

    if (normalizedReasoningEffort) {
      args.push('-c', `model_reasoning_effort=${JSON.stringify(normalizedReasoningEffort)}`);
    }

    if (normalizedServiceTier) {
      args.push('-c', `service_tier=${JSON.stringify(normalizedServiceTier)}`);
    }

    let portalUrl = resolvePortalUrl();
    if (portalUrl && chat_id) {
      portalUrl += (portalUrl.includes('?') ? '&' : '?') + 'chatId=' + encodeURIComponent(chat_id);
      // The secret travels as a header read from the child's environment, never as an argv value,
      // so the portal can verify the agent slug and grant agent (not intake-floor) capabilities.
      let secretHeaders = taskSecret
        ? `,env_http_headers={${tomlString(TASK_SECRET_HEADER)}=${tomlString(TASK_SECRET_ENV)}}`
        : '';
      args.push('-c', `mcp_servers.${CODEX_CHAT_MCP_SERVER}={url=${tomlString(portalUrl)}${secretHeaders}}`);
      args.push('-c', 'tools.network_access=true');
      args.push('-c', 'sandbox_workspace_write.network_access=true');
      for (let toolName of CODEX_CHAT_MCP_APPROVED_TOOLS) {
        args.push('-c', `mcp_servers.${CODEX_CHAT_MCP_SERVER}.tools.${toolName}.approval_mode="approve"`);
      }
    }
    // The operation wrapper cannot read the process table or write the ledger inside a sandbox.
    let sandboxed = sandboxMode(approvalMode) !== 'danger-full-access';
    let guardControls = runGuard
      ? codexRunControls(sandboxed ? { ...runGuard, operations: null } : runGuard)
      : { env: {}, args: [] };
    let shellControls = codexShellControls();
    args.push(...guardControls.args, ...shellControls.args);
    if (sessionId) {
      args.push(sessionId);
    }
    if (sessionId && runContext) finalPrompt = resumePrompt(finalPrompt, readTurnRecords(sessionId));
    args.push(finalPrompt);

    let config = withRouteHardLimit(loadConfig(), hardTimeoutSeconds);
    let effectiveTimeout = timeout ?? config.limits.timeout;
    let timeoutMs = effectiveTimeout * 1000;
    let effectiveCwd = cwd ?? process.cwd();

    let currentDepth = parseInt(process.env.AGENT_POOL_DEPTH ?? '0');
    let startedAt = Date.now();
    let child = spawn('codex', args, {
      cwd: effectiveCwd,
      env: createProviderRuntimeEnv({
        ...process.env,
        TERM: 'dumb',
        CI: '1',
        ...guardControls.env,
        ...shellControls.env,
        AGENT_POOL_DEPTH: String(currentDepth + 1),
        ...(portalUrl ? { PORTAL_MCP_URL: portalUrl } : {}),
        // Set last and unconditionally: the freshly minted per-task secret, or
        // undefined to scrub any value inherited from the parent process so a
        // child can never impersonate the parent's verified slug.
        [TASK_SECRET_ENV]: taskSecret || undefined,
      }),
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });

    if (taskId) {
      pushTaskEvent(taskId, {
        type: 'message',
        role: 'system',
        content: '[WAIT] Spawning Codex process...',
      });
    }

    trackChild(child.pid, taskId ?? 'streaming', 'codex-local');
    if (taskId) setTaskPid(taskId, child.pid);
    if (taskId && sessionId) setTaskSessionId(taskId, sessionId);

    let events = [];
    let stderrData = '';
    let stderrOffset = 0;
    let buffer = '';
    let resolved = false;
    let hasReceivedData = false;
    let bootstrapTimer = null;
    let bootstrapStalled = false;

    let watchdog = createProcessWatchdog(timeoutMs, () => {
      resolved = true;
      stopBootstrapWatchdog();
      let snapshot = codexSnapshot(events, startedAt, sessionId);
      resolve({
        ...snapshot,
        response: snapshot.response || '[WAIT] Agent is still working (soft inactivity timeout reached). Partial results returned.',
        errors: [],
        exitCode: null,
        softTimeout: true,
        timeoutSeconds: effectiveTimeout,
      });
    }, config, child);

    function stopBootstrapWatchdog() {
      if (!bootstrapTimer) return;
      clearTimeout(bootstrapTimer);
      bootstrapTimer = null;
    }

    function failBootstrapStall() {
      if (resolved) return;
      resolved = true;
      bootstrapStalled = true;
      if (watchdog) watchdog.stop();
      stopBootstrapWatchdog();

      let seconds = Number(config.limits.bootstrapTimeout ?? 120);
      let errors = filteredStderrErrors(stderrData);
      let stderrTail = errors.join('\n').split('\n').slice(-3).join('\n');
      let details = stderrTail ? ` Last stderr:\n${stderrTail}` : '';
      let errMsg = `Codex bootstrap stalled: no substantive JSONL event within ${seconds}s.${details}`;

      killGroup(child.pid);

      if (taskId) {
        pushTaskStderr(taskId, `${errMsg}\n`);
        pushTaskEvent(taskId, {
          type: 'error',
          message: errMsg,
          error: errMsg,
        });
      }

      resolve({
        ...codexSnapshot(events, startedAt, sessionId),
        response: '',
        errors: [errMsg, ...errors],
        exitCode: -1,
        softTimeout: false,
        bootstrapStalled: true,
        timeoutSeconds: seconds,
      });
    }

    let bootstrapMs = bootstrapTimeoutMs(config);
    if (bootstrapMs > 0) {
      bootstrapTimer = setTimeout(failBootstrapStall, bootstrapMs);
      bootstrapTimer.unref?.();
    }

    child.on('error', (err) => {
      if (resolved) return;
      resolved = true;
      if (watchdog) watchdog.stop();
      stopBootstrapWatchdog();

      let errMsg = `Failed to start codex process: ${err.message}`;
      if (taskId) pushTaskStderr(taskId, errMsg);

      resolve({
        sessionId: null,
        response: '',
        stats: null,
        toolCalls: [],
        toolResults: [],
        errors: [errMsg],
        exitCode: -1,
        totalEvents: 0,
        softTimeout: false,
      });
    });

    function receiveLine(line) {
      if (!line.trim()) return;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        parsed = null;
      }
      if (typeof parsed?.type !== 'string') {
        parsed = { type: 'error', message: 'Codex CLI emitted invalid JSONL.' };
      }
      let index = events.length;
      events.push(parsed);
      if (isBootstrapProgressEvent(parsed)) stopBootstrapWatchdog();
      if (!taskId) return;
      if (parsed.type === 'thread.started' && parsed.thread_id) setTaskSessionId(taskId, parsed.thread_id);
      let notifications = normalizeCodexEvent(parsed, index);
      if (!notifications) return;
      for (let event of [notifications].flat()) pushTaskEvent(taskId, event);
    }

    child.stdout.on('data', (chunk) => {
      if (watchdog) watchdog.kick();
      if (!hasReceivedData && taskId) {
        hasReceivedData = true;
        pushTaskEvent(taskId, {
          type: 'message',
          role: 'system',
          content: '✅ Connected to Codex CLI...',
        });
      }

      buffer += chunk.toString();
      let lines = buffer.split('\n');
      buffer = lines.pop();

      for (let line of lines) receiveLine(line);
    });

    child.stderr.on('data', (chunk) => {
      // Stderr can contain repeated diagnostics while Codex is otherwise stalled.
      // Only JSONL stdout events count as substantive progress for the inactivity watchdog.
      stderrData += chunk.toString();
      // Wait for whole lines so a split catalog diagnostic never exposes its URL or body.
      let end = stderrData.lastIndexOf('\n') + 1;
      if (!taskId || end <= stderrOffset) return;
      for (let message of filteredStderrErrors(stderrData.slice(stderrOffset, end))) {
        pushTaskStderr(taskId, message + '\n');
      }
      stderrOffset = end;
    });

    child.on('close', (code) => {
      if (watchdog) watchdog.stop();
      stopBootstrapWatchdog();
      untrackChild(child.pid);

      receiveLine(buffer);

      let result = {
        ...codexSnapshot(events, startedAt, sessionId, { stderrData, code }),
        exitCode: code,
        ...runLimitRecord(watchdog),
      };
      if (taskId) {
        for (let content of result.warnings ?? []) {
          pushTaskEvent(taskId, { type: 'runner_warning', content });
        }
      }
      // The effort the run really used comes from Codex's session file (the JSON stream does not carry it).
      result.effortCheck = effortCheck(normalizedReasoningEffort, readCodexEffectiveEffort(result.sessionId));

      if (!resolved && startFreshSessionOnMissing({
        taskId,
        sessionId,
        resumeFallbackAttempted,
        result,
        missing: isMissingRollout(result, sessionId),
        notice: '[RECOVER] Codex resume session was missing; retrying in a fresh Codex thread.',
      })) {
        resolved = true;
        runCodexStreaming({
          prompt: fallbackPrompt ?? prompt,
          cwd,
          model,
          reasoningEffort,
          serviceTier,
          approvalMode,
          timeout,
          sessionId: null,
          taskId,
          chat_id,
          taskSecret,
          teamInstructions,
          runContext,
          resumeFallbackAttempted: true,
          hardTimeoutSeconds,
          runGuard,
        }).then(resolve, reject);
        return;
      }

      if (resolved) {
        if (taskId && !bootstrapStalled) updateTaskResult(taskId, result);
        return;
      }

      resolved = true;
      resolve(result);
    });

    child.stdin.end();
  });
}

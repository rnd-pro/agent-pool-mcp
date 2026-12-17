import { spawn } from 'node:child_process';
import { killGroup, trackChild, untrackChild } from './process-manager.js';
import { setTaskPid, setTaskSessionId, updateTaskResult, pushTaskEvent, pushTaskStderr } from '../tools/results.js';
import { loadConfig, withRouteHardLimit } from './config.js';
import { codexRunControls } from './codex-run-guard.js';
import { startFreshSessionOnMissing } from './missing-session.js';
import { createProcessWatchdog, runLimitRecord } from './timeout-manager.js';
import { createProviderRuntimeEnv } from './provider-config.js';
import { resolvePortalUrl } from './url-resolver.js';
import { TASK_SECRET_ENV } from './task-secret-store.js';

const TASK_SECRET_HEADER = 'X-Agent-Portal-Task-Secret';
import { withTeamInstructions } from './team-instructions.js';
import { readTurnRecords, responseTokens, resumePrompt } from './codex-turn.js';
import { effortCheck, readCodexEffectiveEffort } from './codex-effective-effort.js';

function normalizeCodexEvent(ev) {
  if (ev.type === 'item.completed' && ev.item) {
    let item = ev.item;
    if (item.type === 'agent_message') {
      let content = item.text ?? '';
      if (!content.trim()) return null;
      return { type: 'message', role: 'assistant', content };
    }

    if (item.type === 'command_execution') {
      return [
        {
          type: 'tool_use',
          name: 'shell',
          parameters: { command: item.command ?? '' },
        },
        {
          type: 'tool_result',
          output: item.aggregated_output ?? '',
          status: item.status ?? 'completed',
        },
      ];
    }

    if (item.type === 'file_change') {
      let changes = item.changes ?? [];
      return {
        type: 'tool_use',
        name: 'file_change',
        parameters: { changes },
      };
    }

    if (item.type === 'mcp_tool_call') {
      return [
        {
          type: 'tool_use',
          name: item.name ?? 'mcp_tool',
          parameters: item.arguments ?? item.input ?? {},
        },
        {
          type: 'tool_result',
          output: item.output ?? item.result ?? '',
          status: item.status ?? 'completed',
        },
      ];
    }
  }

  if (ev.type === 'error') {
    return {
      type: 'error',
      message: ev.message ?? ev.error ?? JSON.stringify(ev),
      error: ev.message ?? ev.error ?? JSON.stringify(ev),
    };
  }

  return null;
}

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

function isMissingRolloutError(errors) {
  return errors.some(error => /thread\/resume failed: no rollout found|no rollout found for thread id/i.test(String(error)));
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
      ? [...CODEX_HEADLESS_APPROVAL_ARGS, 'exec', 'resume', '--json', '--skip-git-repo-check']
      : [...CODEX_HEADLESS_APPROVAL_ARGS, 'exec', '--json', '--skip-git-repo-check', '-s', sandboxMode(approvalMode)];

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
    let guardControls = runGuard ? codexRunControls(runGuard) : { env: {}, args: [] };
    args.push(...guardControls.args);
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
    let buffer = '';
    let resolved = false;
    let hasReceivedData = false;
    let bootstrapTimer = null;
    let bootstrapStalled = false;

    let watchdog = createProcessWatchdog(timeoutMs, () => {
      resolved = true;
      stopBootstrapWatchdog();
      let responseText = extractResponseText(events);
      resolve({
        sessionId: extractThreadId(events),
        response: responseText || '[WAIT] Agent is still working (soft inactivity timeout reached). Partial results returned.',
        stats: extractStats(events, startedAt, sessionId),
        toolCalls: extractToolCalls(events),
        toolResults: extractToolResults(events),
        errors: [],
        exitCode: null,
        totalEvents: events.length,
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
      let stderrTail = stderrData.trim().split('\n').filter(Boolean).slice(-3).join('\n');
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
        sessionId: extractThreadId(events),
        response: '',
        stats: extractStats(events, startedAt, sessionId),
        toolCalls: extractToolCalls(events),
        toolResults: extractToolResults(events),
        errors: [errMsg].concat(filteredStderrErrors(stderrData)),
        exitCode: -1,
        totalEvents: events.length,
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

      for (let line of lines) {
        let trimmed = line.trim();
        if (!trimmed) continue;
        try {
          let parsed = JSON.parse(trimmed);
          events.push(parsed);
          if (taskId && parsed.type === 'thread.started' && parsed.thread_id) setTaskSessionId(taskId, parsed.thread_id);
          if (isBootstrapProgressEvent(parsed)) stopBootstrapWatchdog();

          if (taskId) {
            let normalized = normalizeCodexEvent(parsed);
            if (normalized) {
              if (Array.isArray(normalized)) {
                normalized.forEach(n => pushTaskEvent(taskId, n));
              } else {
                pushTaskEvent(taskId, normalized);
              }
            }
          }
        } catch (err) {
          console.error('[codex-runner] Failed to parse JSON:', trimmed, err.message);
        }
      }
    });

    child.stderr.on('data', (chunk) => {
      // Stderr can contain repeated diagnostics while Codex is otherwise stalled.
      // Only JSONL stdout events count as substantive progress for the inactivity watchdog.
      let text = chunk.toString();
      stderrData += text;
      if (taskId) pushTaskStderr(taskId, text);
    });

    child.on('close', (code) => {
      if (watchdog) watchdog.stop();
      stopBootstrapWatchdog();
      untrackChild(child.pid);

      if (buffer.trim()) {
        try {
          events.push(JSON.parse(buffer.trim()));
        } catch (err) {
          console.error('[codex-runner] Failed to parse JSON:', buffer.trim(), err.message);
        }
      }

      let errors = extractErrors(events);
      let stderrErrors = filteredStderrErrors(stderrData);
      let completedTurn = hasCompletedFinalTurn(events);
      if (code === 0 && !completedTurn && errors.length === 0) {
        errors.push('Codex did not complete a turn with a final assistant response.');
      }
      if (!(code === 0 && completedTurn && errors.length === 0 && isRecoveredStderr(stderrData))) {
        errors.push(...stderrErrors);
      }
      let result = {
        sessionId: extractThreadId(events),
        response: extractResponseText(events),
        stats: extractStats(events, startedAt, sessionId),
        toolCalls: extractToolCalls(events),
        toolResults: extractToolResults(events),
        errors,
        exitCode: code,
        totalEvents: events.length,
        ...runLimitRecord(watchdog),
      };
      // The effort the run really used comes from Codex's session file (the JSON stream does not carry it).
      result.effortCheck = effortCheck(normalizedReasoningEffort, readCodexEffectiveEffort(result.sessionId));

      if (!resolved && startFreshSessionOnMissing({
        taskId,
        sessionId,
        resumeFallbackAttempted,
        missing: result.exitCode !== 0 && isMissingRolloutError(result.errors),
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
          teamInstructions,
          runContext,
          resumeFallbackAttempted: true,
          hardTimeoutSeconds,
          runGuard,
        }).then(resolve);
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

function extractResponseText(events) {
  return events
    .filter(e => e.type === 'item.completed' && e.item?.type === 'agent_message')
    .map(e => e.item.text ?? '')
    .filter(text => text && text.trim().length > 0)
    .join('\n');
}

function extractThreadId(events) {
  let threadEvent = events.find(e => e.type === 'thread.started');
  return threadEvent?.thread_id ?? null;
}

function extractStats(events, startedAt, sessionId) {
  let tokens = responseTokens(readTurnRecords(extractThreadId(events) ?? sessionId), startedAt);
  if (tokens) return { tokens };
  if (sessionId) return null;
  let completed = events.find(e => e.type === 'turn.completed' && e.usage);
  if (!completed) return null;
  return {
    tokens: {
      input: completed.usage.input_tokens ?? 0,
      cachedInput: completed.usage.cached_input_tokens ?? 0,
      output: completed.usage.output_tokens ?? 0,
      reasoning: completed.usage.reasoning_output_tokens ?? 0,
      total: (completed.usage.input_tokens ?? 0) + (completed.usage.output_tokens ?? 0),
    },
  };
}

function extractToolCalls(events) {
  return events
    .filter(e => e.type === 'item.completed' && ['command_execution', 'mcp_tool_call', 'file_change'].includes(e.item?.type))
    .map(e => {
      let item = e.item;
      if (item.type === 'command_execution') {
        return { name: 'shell', args: { command: item.command ?? '' } };
      }
      if (item.type === 'file_change') {
        return { name: 'file_change', args: { changes: item.changes ?? [] } };
      }
      return { name: item.name ?? 'mcp_tool', args: item.arguments ?? item.input ?? {} };
    });
}

function extractToolResults(events) {
  return events
    .filter(e => e.type === 'item.completed' && ['command_execution', 'mcp_tool_call'].includes(e.item?.type))
    .map(e => ({
      name: e.item.type === 'command_execution' ? 'shell' : e.item.name ?? 'mcp_tool',
      output: (e.item.aggregated_output ?? e.item.output ?? e.item.result ?? '').toString().substring(0, 500),
    }));
}

function extractErrors(events) {
  return events
    .filter(e => e.type === 'error' || e.type === 'turn.failed')
    .map(e => e.message ?? e.error ?? JSON.stringify(e));
}

function hasCompletedFinalTurn(events) {
  let completed = false;
  let response = false;
  for (let event of events) {
    if (event.type === 'turn.started') {
      completed = false;
      response = false;
    } else if (event.type === 'item.completed' && event.item?.type === 'agent_message') {
      response = typeof event.item.text === 'string' && Boolean(event.item.text.trim())
        && (!event.item.phase || event.item.phase === 'final_answer');
    } else if (event.type === 'turn.completed') {
      completed = response;
    } else if (event.type === 'turn.failed') {
      completed = false;
    }
  }
  return completed;
}

function isRecoveredStderr(stderrData) {
  let guardDiagnostic = false;
  return stderrData.split('\n').every(line => {
    let diagnostic = line.trim();
    if (!diagnostic || diagnostic === 'Reading additional input from stdin...') return true;
    // Codex's timestamped startup warnings and known recovered tool diagnostics.
    if (/^\d{4}-\d\d-\d\dT\S+\s+WARN\s+codex_[\w:]+:/.test(diagnostic)) return true;
    // The router reports tool failures even when the agent subsequently completes the turn.
    if (/^\d{4}-\d\d-\d\dT\S+\s+ERROR\s+codex_core::tools::router:\s*error=/.test(diagnostic)) {
      guardDiagnostic = /error=(?:Tool call|Command) blocked by PreToolUse hook(?::|$)/.test(diagnostic);
      return true;
    }
    if (/^\d{4}-\d\d-\d\dT\S+\s+ERROR\s+/.test(diagnostic)) return false;
    diagnostic = diagnostic.replace(/^(?:Error:|error=)\s*/, '');
    if (/^(?:Tool call|Command) blocked by PreToolUse hook(?::|$)/.test(diagnostic)) {
      guardDiagnostic = true;
      return true;
    }
    if (guardDiagnostic && /^(?:Only read-only shell commands run here\.|Put the plan in your answer \(the execute stage runs it\) or create child cards with the workflow_board decompose action\.)$/.test(diagnostic)) return true;
    guardDiagnostic = false;
    return /^apply_patch verification failed:/.test(diagnostic);
  });
}

function filteredStderrErrors(stderrData) {
  if (!stderrData) return [];
  let filtered = stderrData
    .split('\n')
    .filter(line => line.trim() !== 'Reading additional input from stdin...')
    .join('\n')
    .trim();
  return filtered ? [filtered] : [];
}

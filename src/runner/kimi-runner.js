import { spawn } from 'node:child_process';
import { ownError, reportedLimit, trackChild, untrackChild } from './process-manager.js';
import { withTeamInstructions } from './team-instructions.js';
import {
  setTaskPid, setTaskSessionId, updateTaskResult, pushTaskEvent, pushTaskStderr,
} from '../tools/results.js';
import { errorEvents, hasUnreadableLine, readSessionStream, sessionDiagnostics } from './session-stream.js';
import { reportResumeFailure, runSessionAttempt } from './missing-session.js';
import { onRunClosed } from './run-close.js';
import { loadConfig, withRouteHardLimit } from './config.js';
import { createProcessWatchdog, runLimitRecord } from './timeout-manager.js';
import {
  createKimiHomeDir,
  cleanupTmpConfig,
  createProviderRuntimeEnv,
} from './provider-config.js';
import { shellEnvironment } from './shell-environment.js';
import { resolvePortalUrl } from './url-resolver.js';
import { TASK_SECRET_ENV } from './task-secret-store.js';

const KIMI_THINKING_EFFORTS = new Set(['low', 'high', 'max']);

function normalizeKimiThinkingEffort(value) {
  let normalized = typeof value === 'string' ? value.trim() : '';
  if (!normalized || normalized === 'default') return null;
  return KIMI_THINKING_EFFORTS.has(normalized) ? normalized : null;
}

function parseToolArguments(rawArgs) {
  if (typeof rawArgs !== 'string') return rawArgs ?? {};
  try {
    return JSON.parse(rawArgs);
  } catch {
    return rawArgs;
  }
}

function normalizeKimiEvent(ev) {
  if (ev.role === 'assistant') {
    let normalized = [];
    if (typeof ev.content === 'string' && ev.content.trim()) {
      normalized.push({ type: 'message', role: 'assistant', content: ev.content });
    }
    if (Array.isArray(ev.tool_calls)) {
      for (let call of ev.tool_calls) {
        normalized.push({
          type: 'tool_use',
          name: call.function?.name ?? 'unknown',
          parameters: parseToolArguments(call.function?.arguments),
        });
      }
    }
    if (normalized.length === 0) return null;
    return normalized.length === 1 ? normalized[0] : normalized;
  }

  if (ev.role === 'tool') {
    return {
      type: 'tool_result',
      output: typeof ev.content === 'string' ? ev.content : JSON.stringify(ev.content ?? ''),
      status: 'success',
    };
  }

  if (ev.role === 'meta') {
    // session.resume_hint carries the resumable session id — captured by
    // extractSessionId, not pushed as a task event.
    return null;
  }

  if (ev.role === 'error' || ev.type === 'error') {
    let message = ev.message ?? ev.error?.message ?? JSON.stringify(ev.error ?? ev);
    return { type: 'error', message, error: message };
  }

  return null;
}

/**
 * @param {Record<string, any>} options
 * @returns {Promise<object>}
 */
export function runKimiStreaming(options) {
  return runSessionAttempt('Kimi', options, runKimiAttempt);
}

function runKimiAttempt({
  prompt,
  cwd,
  model,
  thinkingEffort,
  timeout,
  sessionId,
  taskId,
  chat_id,
  taskSecret,
  teamInstructions = null,
  runContext = null,
  hardTimeoutSeconds = null,
}, publish) {
  return new Promise((resolve) => {
    let finalPrompt = withTeamInstructions(prompt, {
      teamInstructions,
      runContext,
    });

    // Kimi Code 0.27: -p cannot combine with --yolo/--plan/--auto and there is
    // no --permission-mode flag, so approvalMode is accepted for interface
    // parity but not forwarded to the CLI.
    let args = ['-p', finalPrompt, '--output-format', 'stream-json'];

    let effectiveModel = model && model !== 'default' ? model : null;
    if (effectiveModel) args.push('-m', effectiveModel);
    let effectiveThinkingEffort = normalizeKimiThinkingEffort(thinkingEffort);
    if (sessionId) args.push('-S', sessionId);

    let portalUrl = resolvePortalUrl();
    if (portalUrl && chat_id) {
      portalUrl += (portalUrl.includes('?') ? '&' : '?') + 'chatId=' + encodeURIComponent(chat_id);
    }

    // Isolated KIMI_CODE_HOME: carries the pool's permission rules and the
    // portal MCP server declaration without polluting the user's ~/.kimi-code.
    let hub = createKimiHomeDir(portalUrl, taskSecret, chat_id);
    let kimiHomeDir = hub.kimiHomeDir;

    let config = withRouteHardLimit(loadConfig(), hardTimeoutSeconds);
    let effectiveTimeout = timeout ?? config.limits.timeout;
    let timeoutMs = effectiveTimeout * 1000;
    let currentDepth = parseInt(process.env.AGENT_POOL_DEPTH ?? '0');

    let child = spawn('kimi', args, {
      cwd: cwd ?? process.cwd(),
      env: createProviderRuntimeEnv({
        ...shellEnvironment(),
        TERM: 'dumb',
        CI: '1',
        KIMI_CODE_HOME: kimiHomeDir,
        // Defense-in-depth: a worker agent must NEVER enforce single-writer ownership of the shared
        // ~/.agent-portal state (that belongs to the long-lived backend only). Scrub PORTAL_BACKEND so a
        // worker that touches getStateGraph() cannot claim the token and crash-loop the real backend.
        PORTAL_BACKEND: undefined,
        AGENT_POOL_DEPTH: String(currentDepth + 1),
        ...(portalUrl ? { PORTAL_MCP_URL: portalUrl } : {}),
        // Unconditional: an explicit effort wins, otherwise scrub any value
        // inherited from the parent so pool runs stay deterministic.
        KIMI_MODEL_THINKING_EFFORT: effectiveThinkingEffort || undefined,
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
        content: '[WAIT] Spawning Kimi Code process...',
      });
    }

    trackChild(child.pid, taskId ?? 'streaming', 'kimi-local');
    if (taskId) setTaskPid(taskId, child.pid);
    if (taskId && sessionId) setTaskSessionId(taskId, sessionId);

    let events = [];
    let stderrData = '';
    let resolved = false;

    let watchdog = createProcessWatchdog(timeoutMs, () => {
      resolved = true;
      let responseText = extractResponseText(events);
      resolve({
        sessionId: extractSessionId(events),
        response: responseText || '[WAIT] Agent is still working (soft inactivity timeout reached). Partial results returned.',
        stats: null,
        toolCalls: extractToolCalls(events),
        toolResults: extractToolResults(events),
        errors: [],
        exitCode: null,
        totalEvents: events.length,
        softTimeout: true,
        timeoutSeconds: effectiveTimeout,
      });
    }, config, child);

    child.on('error', (err) => {
      if (resolved) return;
      resolved = true;
      if (watchdog) watchdog.stop();
      if (kimiHomeDir) cleanupTmpConfig(kimiHomeDir);

      let errMsg = `Failed to start kimi process: ${err.message}`;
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

    let stream = { provider: 'Kimi Code stream', taskId, watchdog };
    let flush = readSessionStream(child.stdout, stream, parsed => {
      events.push(parsed);
      if (taskId && parsed.session_id) setTaskSessionId(taskId, parsed.session_id);
      publish(parsed.unknown ? null : normalizeKimiEvent(parsed));
    });

    child.stderr.setEncoding('utf8').on('data', text => {
      stderrData += text;
      if (taskId) pushTaskStderr(taskId, text);
    });

    onRunClosed(child, { provider: 'kimi', taskId, sessionId, resolve }, (code, signal) => {
      if (watchdog) watchdog.stop();
      untrackChild(child.pid);
      if (kimiHomeDir) {
        try { cleanupTmpConfig(kimiHomeDir); } catch { /* non-critical */ }
      }

      flush();
      let response = extractResponseText(events);
      let diagnostics = code === 0
        ? filteredStderrErrors(stderrData)
        : sessionDiagnostics(stderrData, code, taskSecret);

      let result = {
        sessionId: extractSessionId(events),
        response,
        stats: null,
        toolCalls: extractToolCalls(events),
        toolResults: extractToolResults(events),
        // An answered turn stands: its stderr can quote the output of a tool.
        errors: extractErrors(errorEvents(events, code === 0 && response !== '')).concat(code === 0 && response ? [] : diagnostics),
        warnings: code === 0 && response ? diagnostics : [],
        exitCode: code,
        providerLimit: reportedLimit(events, code ? ownError(stderrData) : ''),
        totalEvents: events.length,
        ...(hasUnreadableLine(events) ? { mayHaveActed: true } : {}),
        // The CLI prints the resume hint after the answer, at the end of the turn.
        ...runLimitRecord(watchdog, signal, events.at(-1)?.type === 'session.resume_hint'),
      };

      if (resolved) {
        if (taskId) updateTaskResult(taskId, reportResumeFailure(result, 'kimi', sessionId));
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
    .filter(e => e.role === 'assistant' && typeof e.content === 'string' && e.content)
    .map(e => e.content)
    .join('\n');
}

function extractSessionId(events) {
  return events.find(e => e.role === 'meta' && e.type === 'session.resume_hint' && e.session_id)?.session_id
    ?? events.find(e => e.session_id)?.session_id
    ?? null;
}

function extractToolCalls(events) {
  return events
    .filter(e => e.role === 'assistant' && Array.isArray(e.tool_calls))
    .flatMap(e => e.tool_calls)
    .map(call => ({
      name: call.function?.name ?? 'unknown',
      args: parseToolArguments(call.function?.arguments),
    }));
}

function extractToolResults(events) {
  return events
    .filter(e => e.role === 'tool')
    .map(e => ({
      name: e.name ?? 'tool',
      output: (typeof e.content === 'string' ? e.content : JSON.stringify(e.content ?? '')).substring(0, 500),
    }));
}

function extractErrors(events) {
  return events
    .filter(e => e.role === 'error' || e.type === 'error')
    .map(e => e.message ?? e.error?.message ?? JSON.stringify(e.error ?? e));
}

function filteredStderrErrors(stderrData) {
  if (!stderrData) return [];
  let filtered = stderrData
    .split('\n')
    .filter(line => line.trim() && !line.includes('MCP server'))
    .join('\n')
    .trim();
  return filtered ? [filtered] : [];
}

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { trackChild, untrackChild } from './process-manager.js';
import { setTaskPid, updateTaskResult, pushTaskEvent, pushTaskStderr } from '../tools/results.js';
import { loadConfig } from './config.js';
import { createProcessWatchdog } from './timeout-manager.js';
import {
  createClaudeMcpConfig,
  cleanupTmpConfig,
  createClaudeDirectEnv,
  createProviderRuntimeEnv,
} from './provider-config.js';
import { resolvePortalUrl } from './url-resolver.js';
import { TASK_SECRET_ENV } from './task-secret-store.js';
import { extractClaudeResponseText, extractClaudeStats } from './claude-usage.js';
import { readSessionTotals, writeSessionTotals } from './claude-session-usage.js';
import { claudeRunControls, claudeRunGuard, countGuardRefusals } from './claude-run-guard.js';
import { instructionParts } from './team-instructions.js';
import { killGroup } from './process-manager.js';
import { claudeRunObservation } from './provider-availability.js';
import { createModelWatch } from './model-watch.js';
import { runControlFile, takeSuspension } from './run-controls.js';

function permissionMode(approvalMode) {
  if (approvalMode === 'plan') return 'plan';
  if (approvalMode === 'auto_edit') return 'acceptEdits';
  return 'bypassPermissions';
}

/** Prompts larger than this go through stdin instead of argv. */
export const CLAUDE_ARGV_PROMPT_LIMIT = 64 * 1024;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const isUuid = (value) => typeof value === 'string' && UUID.test(value);

const CLAUDE_REASONING_EFFORTS = new Set(['low', 'medium', 'high', 'xhigh', 'max']);

function normalizeClaudeReasoningEffort(value) {
  let normalized = typeof value === 'string' ? value.trim() : '';
  if (!normalized || normalized === 'default') return null;
  return CLAUDE_REASONING_EFFORTS.has(normalized) ? normalized : null;
}

function normalizeAllowedTools(value) {
  if (Array.isArray(value)) {
    return value.map((tool) => typeof tool === 'string' ? tool.trim() : '').filter(Boolean);
  }
  if (typeof value === 'string') {
    return value.split(',').map((tool) => tool.trim()).filter(Boolean);
  }
  return [];
}

function normalizeClaudeEvent(ev) {
  if (ev.type === 'assistant' && ev.message?.content) {
    let normalized = [];
    for (let block of ev.message.content) {
      if (block.type === 'text' && block.text?.trim()) {
        normalized.push({ type: 'message', role: 'assistant', content: block.text });
      } else if (block.type === 'tool_use') {
        normalized.push({
          type: 'tool_use',
          name: block.name ?? 'unknown',
          parameters: block.input ?? {},
        });
      }
    }
    return normalized.length === 1 ? normalized[0] : normalized;
  }

  if (ev.type === 'tool_result' || ev.type === 'result_tool_use') {
    return {
      type: 'tool_result',
      output: extractToolResultText(ev),
      status: ev.is_error ? 'error' : 'success',
    };
  }

  if (ev.type === 'error') {
    return {
      type: 'error',
      message: ev.error?.message ?? ev.message ?? JSON.stringify(ev.error ?? ev),
      error: ev.error?.message ?? ev.message ?? JSON.stringify(ev.error ?? ev),
    };
  }

  return null;
}

export function runClaudeStreaming({
  prompt,
  cwd,
  model,
  reasoningEffort,
  approvalMode,
  timeout,
  sessionId,
  taskId,
  includeDirs,
  allowedTools,
  chat_id,
  taskSecret,
  systemPrompt,
  teamInstructions: teamInstructionsText = null,
  runContext = null,
  newSessionId = taskId,
  stage = null,
  hardTimeoutSeconds = null,
  route = null,
  runGuard = claudeRunGuard({
    stage,
  }),
}) {
  return new Promise((resolve) => {
    // Team rules and the caller's system prompt go to Claude's system channel, not into the task text, so they
    // never become part of the session history. Claude Code records a conversation's system prompt on its first
    // request and replays that record on resume, ignoring the text a later launch passes; with the snapshot off,
    // every invocation, a resumed session included, sends the current instructions and run context instead.
    let systemParts = instructionParts({
      teamInstructions: teamInstructionsText,
      runContext,
    });
    if (systemPrompt) systemParts.push(systemPrompt);

    // A long prompt goes through stdin: argv is limited (ARG_MAX) and visible in the process table.
    let viaStdin = Buffer.byteLength(prompt, 'utf8') > CLAUDE_ARGV_PROMPT_LIMIT;
    let args = ['-p', ...(viaStdin ? [] : [prompt]), '--output-format', 'stream-json', '--verbose', '--permission-mode', permissionMode(approvalMode)];
    if (systemParts.length > 0) {
      args.push('--append-system-prompt', systemParts.join('\n\n'));
      args.push('--system-prompt-snapshot', 'off');
    }
    // The routing policy inside the run: native sub-agent model, limit and admission, and the
    // orchestrate-only tool guard (claude-run-guard.js).
    // The run's sub-agent slots: the hook claims one per native sub-agent, up to the policy's total.
    let slotDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-pool-subagents-'));
    // A task can be suspended at its next safe checkpoint (run-controls.js, an owner pause).
    let controlFile = taskId ? runControlFile(taskId) : null;
    let controls = claudeRunControls(runGuard, { slotDir, controlFile });
    args.push(...controls.args);
    let effectiveAllowedTools = normalizeAllowedTools(allowedTools);
    if (effectiveAllowedTools.length > 0) args.push('--allowedTools', ...effectiveAllowedTools);

    let effectiveModel = model && model !== 'default' ? model : null;
    if (effectiveModel) args.push('--model', effectiveModel);
    let effectiveReasoningEffort = normalizeClaudeReasoningEffort(reasoningEffort);
    if (effectiveReasoningEffort) args.push('--effort', effectiveReasoningEffort);
    // A new session gets a known id up front (the task id when it is a UUID), so the caller can
    // record and resume it even when the run dies before reporting one.
    let presetSessionId = !sessionId && isUuid(newSessionId) ? newSessionId : null;
    if (sessionId) args.push('--resume', sessionId);
    else if (presetSessionId) args.push('--session-id', presetSessionId);
    if (includeDirs?.length > 0) {
      for (let dir of includeDirs) args.push('--add-dir', dir);
    }

    let portalUrl = resolvePortalUrl();
    if (portalUrl && chat_id) {
      portalUrl += (portalUrl.includes('?') ? '&' : '?') + 'chatId=' + encodeURIComponent(chat_id);
    }

    let hubTmpDir = null;
    if (portalUrl) {
      let hub = createClaudeMcpConfig(portalUrl, taskSecret);
      hubTmpDir = hub.tmpDir;
      args.push('--mcp-config', hub.configPath);
    }
    // A run started by a portal (PORTAL_MODE, set by the portal backend) or given its hub sees only the
    // MCP servers the portal configures: the hub, or none when it is unreachable. The profile's own
    // servers (plugin servers, connectors and their stored credentials) stay out.
    if (portalUrl || process.env.PORTAL_MODE) args.push('--strict-mcp-config');

    // A resumed run counts its own share of the session totals against the totals after the previous run.
    let previousSession = sessionId ? readSessionTotals(sessionId) : null;

    let config = loadConfig();
    // The route's hard cap (resource policy limits) lowers the runner's own cap, never raises it.
    if (Number.isInteger(hardTimeoutSeconds) && hardTimeoutSeconds > 0) {
      config = {
        ...config,
        limits: {
          ...config.limits,
          hardTimeoutMax: Math.min(config.limits.hardTimeoutMax, hardTimeoutSeconds),
        },
      };
    }
    let effectiveTimeout = timeout ?? config.limits.timeout;
    let timeoutMs = effectiveTimeout * 1000;
    let currentDepth = parseInt(process.env.AGENT_POOL_DEPTH ?? '0');

    let child = spawn('claude', args, {
      cwd: cwd ?? process.cwd(),
      env: createProviderRuntimeEnv(createClaudeDirectEnv({
        ...process.env,
        TERM: 'dumb',
        CI: '1',
        // Defense-in-depth: a worker agent must NEVER enforce single-writer ownership of the shared
        // ~/.agent-portal state (that belongs to the long-lived backend only). Scrub PORTAL_BACKEND so a
        // worker that touches getStateGraph() cannot claim the token and crash-loop the real backend.
        PORTAL_BACKEND: undefined,
        AGENT_POOL_DEPTH: String(currentDepth + 1),
        ...(portalUrl ? { PORTAL_MCP_URL: portalUrl } : {}),
        ...controls.env,
        // Set last and unconditionally: the freshly minted per-task secret, or
        // undefined to scrub any value inherited from the parent process so a
        // child can never impersonate the parent's verified slug.
        [TASK_SECRET_ENV]: taskSecret || undefined,
      })),
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });

    if (taskId) {
      pushTaskEvent(taskId, {
        type: 'message',
        role: 'system',
        content: '[WAIT] Spawning Claude Code process...',
      });
    }

    trackChild(child.pid, taskId ?? 'streaming', 'claude-local');
    if (taskId) setTaskPid(taskId, child.pid);

    let events = [];
    // The live check of the run's login, quota and models: a violation stops the run at once.
    let violation = null;
    let watch = createModelWatch({
      route: route ?? {
        model: effectiveModel,
        provider: 'claude',
      },
      subagentModel: runGuard.subagents?.model ?? null,
      onStop: (stop) => {
        violation = stop;
        if (taskId) pushTaskStderr(taskId, `${stop.message} The run was stopped.`);
        killGroup(child.pid);
      },
    });
    let stderrData = '';
    let buffer = '';
    let resolved = false;
    let hasReceivedData = false;

    let watchdog = createProcessWatchdog(timeoutMs, () => {
      resolved = true;
      let responseText = extractClaudeResponseText(events);
      resolve({
        sessionId: extractSessionId(events) ?? presetSessionId,
        response: responseText || '[WAIT] Agent is still working (soft inactivity timeout reached). Partial results returned.',
        stats: runStats(events, Boolean(sessionId), runGuard, previousSession, startedSubagents(slotDir)),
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
      if (hubTmpDir) cleanupTmpConfig(hubTmpDir);
      fs.rmSync(slotDir, { recursive: true, force: true });

      let errMsg = `Failed to start claude process: ${err.message}`;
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
          content: '✅ Connected to Claude Code stream...',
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
          // The init report comes before the first model call, and each assistant message names its model.
          watch.observe(parsed);

          if (taskId) {
            let normalized = normalizeClaudeEvent(parsed);
            if (Array.isArray(normalized)) {
              normalized.forEach(n => pushTaskEvent(taskId, n));
            } else if (normalized) {
              pushTaskEvent(taskId, normalized);
            }
          }
        } catch (err) {
          console.error('[claude-runner] Failed to parse JSON:', trimmed, err.message);
        }
      }
    });

    child.stderr.on('data', (chunk) => {
      // Stderr is diagnostic output, not proof of substantive agent progress.
      let text = chunk.toString();
      stderrData += text;
      if (taskId) pushTaskStderr(taskId, text);
    });

    child.on('close', (code) => {
      if (watchdog) watchdog.stop();
      untrackChild(child.pid);
      if (hubTmpDir) {
        try { cleanupTmpConfig(hubTmpDir); } catch { /* non-critical */ }
      }
      let started = startedSubagents(slotDir);
      fs.rmSync(slotDir, { recursive: true, force: true });
      let suspended = takeSuspension(controlFile);

      if (buffer.trim()) {
        try {
          events.push(JSON.parse(buffer.trim()));
        } catch (err) {
          console.error('[claude-runner] Failed to parse JSON:', buffer.trim(), err.message);
        }
      }

      let result = {
        sessionId: extractSessionId(events) ?? presetSessionId,
        response: extractClaudeResponseText(events),
        stats: runStats(events, Boolean(sessionId), runGuard, previousSession, started),
        toolCalls: extractToolCalls(events),
        toolResults: extractToolResults(events),
        errors: extractErrors(events).concat(filteredStderrErrors(stderrData)),
        exitCode: code,
        totalEvents: events.length,
        ...(violation ? { routeViolation: violation } : {}),
        ...(suspended ? { suspended } : {}),
      };

      writeSessionTotals(result.sessionId, result.stats?.sessionTotals);

      if (resolved) {
        if (taskId) updateTaskResult(taskId, result);
        return;
      }

      resolved = true;
      resolve(result);
    });

    if (viaStdin) child.stdin.end(prompt);
    else child.stdin.end();
  });
}

/**
 * The run's usage stats with the policy its native sub-agents and tools ran under.
 *
 * @param {object[]} events
 * @param {boolean} resumed
 * @param {import('./claude-run-guard.js').RunGuard} runGuard
 * @param {import('./claude-usage.js').SessionTotals|null} previousSession
 * @param {number} started native sub-agents the guard admitted
 * @returns {object|null}
 */
function runStats(events, resumed, runGuard, previousSession, started) {
  let stats = extractClaudeStats(events, { resumed, previousSession });
  if (!stats) return null;
  return {
    ...stats,
    observed: claudeRunObservation(events),
    subagents: {
      ...stats.subagents,
      model: runGuard.subagents?.model ?? null,
      maxConcurrent: runGuard.subagents?.maxConcurrent ?? null,
      maxPerRun: runGuard.subagents?.maxPerRun ?? null,
      started,
    },
    guard: {
      stage: runGuard.stage,
      orchestrateOnly: runGuard.orchestrateOnly,
      consultation: runGuard.consultation?.mode ?? null,
      refused: countGuardRefusals(events),
    },
  };
}

/**
 * @param {string} slotDir
 * @returns {number} sub-agent slots the run's hook claimed
 */
function startedSubagents(slotDir) {
  try {
    return fs.readdirSync(slotDir).length;
  } catch {
    return 0;
  }
}

function extractSessionId(events) {
  return events.find(e => e.session_id)?.session_id
    ?? events.find(e => e.message?.id)?.message?.id
    ?? null;
}

function extractToolCalls(events) {
  return events
    .filter(e => e.type === 'assistant' && e.message?.content)
    .flatMap(e => e.message.content)
    .filter(block => block.type === 'tool_use')
    .map(block => ({
      name: block.name ?? 'unknown',
      args: block.input ?? {},
    }));
}

function extractToolResultText(ev) {
  if (typeof ev.content === 'string') return ev.content;
  if (Array.isArray(ev.content)) {
    return ev.content.map(c => c.text ?? c.content ?? JSON.stringify(c)).join('');
  }
  return ev.output ?? ev.result ?? '';
}

function extractToolResults(events) {
  return events
    .filter(e => e.type === 'tool_result' || e.type === 'result_tool_use')
    .map(e => ({
      name: e.name ?? 'tool',
      output: extractToolResultText(e).toString().substring(0, 500),
    }));
}

function extractErrors(events) {
  return events
    .filter(e => e.type === 'error')
    .map(e => e.error?.message ?? e.message ?? JSON.stringify(e.error ?? e));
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

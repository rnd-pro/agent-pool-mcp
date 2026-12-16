import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { trackChild, untrackChild } from './process-manager.js';
import { setTaskPid, setTaskSessionId, updateTaskResult, pushTaskEvent, pushTaskStderr } from '../tools/results.js';
import { startFreshSessionOnMissing } from './missing-session.js';
import { loadConfig, withRouteHardLimit } from './config.js';
import { createProcessWatchdog, describeRunLimit, runLimitRecord } from './timeout-manager.js';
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
import { instructionParts, teamInstructions } from './team-instructions.js';
import { killGroup } from './process-manager.js';
import { claudeRunObservation } from './provider-availability.js';
import { createModelWatch } from './model-watch.js';
import { runControlFile, takeSuspension } from './run-controls.js';
import { clearWakes } from './run-wakes.js';
import {
  createClaudeStreamNormalizer,
  extractToolCalls,
  extractToolResults,
  routeViolationEvent,
} from './claude-stream-events.js';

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

/**
 * Runs one Claude Code turn as a child process. A resumed session with no transcript restarts once in a fresh
 * session under a new id, sending `fallbackPrompt` when the caller gives one.
 *
 * @param {object} options
 * @param {string} options.prompt the task text sent to the fresh session when no fallbackPrompt is given
 * @param {string|null} [options.fallbackPrompt] the brief a fresh session receives after a missing transcript
 * @param {string} options.cwd
 * @param {string|null} [options.model]
 * @param {string|null} [options.reasoningEffort]
 * @param {string|null} [options.approvalMode]
 * @param {number|null} [options.timeout]
 * @param {string|null} [options.sessionId] the session to resume, null for a fresh run
 * @param {string|null} [options.taskId]
 * @param {string[]|null} [options.includeDirs]
 * @param {string[]|null} [options.allowedTools]
 * @param {string|null} [options.chat_id]
 * @param {string|null} [options.taskSecret]
 * @param {string|null} [options.systemPrompt]
 * @param {string|null} [options.teamInstructions]
 * @param {object|null} [options.runContext]
 * @param {string|null} [options.newSessionId] the id a fresh session is started with
 * @param {string|null} [options.stage]
 * @param {number|null} [options.hardTimeoutSeconds]
 * @param {object|null} [options.route]
 * @param {object} [options.runGuard]
 * @param {boolean} [options.resumeFallbackAttempted] true when this run is already the fresh retry
 * @returns {Promise<object>} the run result, including the session id the run ended with
 */
export function runClaudeStreaming({
  prompt,
  fallbackPrompt = null,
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
  resumeFallbackAttempted = false,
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
    let instructionSource = teamInstructions(teamInstructionsText).source;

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

    let config = withRouteHardLimit(loadConfig(), hardTimeoutSeconds);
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
      // What this launch passed, never the text: Claude Code does not confirm that it applied it.
      pushTaskEvent(taskId, {
        type: 'run_instructions',
        source: instructionSource,
        channel: systemParts.length > 0 ? 'system' : null,
        chars: {
          teamInstructions: typeof teamInstructionsText === 'string' ? teamInstructionsText.trim().length : 0,
          runContext: typeof runContext === 'string' ? runContext.trim().length : 0,
          systemPrompt: typeof systemPrompt === 'string' ? systemPrompt.length : 0,
        },
        resumed: Boolean(sessionId),
      });
    }

    trackChild(child.pid, taskId ?? 'streaming', 'claude-local');
    if (taskId) setTaskPid(taskId, child.pid);
    if (taskId && (presetSessionId ?? sessionId)) setTaskSessionId(taskId, presetSessionId ?? sessionId);

    let events = [];
    let watchedRoute = route ?? {
      model: effectiveModel,
      provider: 'claude',
    };
    let normalizer = createClaudeStreamNormalizer({
      requestedModel: watchedRoute.model ?? null,
      subagentModel: runGuard.subagents?.model ?? null,
    });
    // The live check of the run's login, quota and models: a violation stops the run at once. Events from the
    // violating one on are kept for the route check but neither forwarded nor used as the answer.
    let violation = null;
    let violationIndex = -1;
    let watch = createModelWatch({
      route: watchedRoute,
      subagentModel: runGuard.subagents?.model ?? null,
      onStop: (stop) => {
        violation = stop;
        violationIndex = events.length - 1;
        if (taskId) {
          pushTaskStderr(taskId, `${stop.message} The run was stopped.`);
          pushTaskEvent(taskId, routeViolationEvent(stop, watchedRoute));
        }
        killGroup(child.pid);
      },
    });
    let answerEvents = () => violationIndex >= 0 ? events.slice(0, violationIndex) : events;
    let stderrData = '';
    let buffer = '';
    let resolved = false;
    let hasReceivedData = false;

    let watchdog = createProcessWatchdog(timeoutMs, () => {
      resolved = true;
      let responseText = extractClaudeResponseText(answerEvents());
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
          if (taskId && parsed.type === 'system' && parsed.subtype === 'init' && parsed.session_id) {
            setTaskSessionId(taskId, parsed.session_id);
          }
          // The init report comes before the first model call, and each assistant message names its model.
          watch.observe(parsed);

          if (taskId && !violation) {
            for (let normalized of normalizer.normalize(parsed)) pushTaskEvent(taskId, normalized);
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
      if (taskId && watchdog?.stopped) pushTaskStderr(taskId, describeRunLimit(watchdog.stopped));

      if (buffer.trim()) {
        try {
          events.push(JSON.parse(buffer.trim()));
        } catch (err) {
          console.error('[claude-runner] Failed to parse JSON:', buffer.trim(), err.message);
        }
      }

      let result = {
        sessionId: extractSessionId(events) ?? presetSessionId,
        response: extractClaudeResponseText(answerEvents()),
        stats: runStats(events, Boolean(sessionId), runGuard, previousSession, started),
        toolCalls: extractToolCalls(events),
        toolResults: extractToolResults(events),
        errors: extractErrors(events).concat(filteredStderrErrors(stderrData)),
        exitCode: code,
        totalEvents: events.length,
        ...(violation ? { routeViolation: violation } : {}),
        ...(suspended ? { suspended } : {}),
        ...runLimitRecord(watchdog),
      };

      if (!resolved && startFreshSessionOnMissing({
        taskId,
        sessionId,
        resumeFallbackAttempted,
        missing: isMissingTranscript(events, result.errors),
        notice: `[RECOVER] Claude session ${sessionId} has no transcript; starting a fresh Claude session.`,
      })) {
        resolved = true;
        runClaudeStreaming({
          prompt: fallbackPrompt ?? prompt,
          fallbackPrompt,
          cwd,
          model,
          reasoningEffort,
          approvalMode,
          timeout,
          taskId,
          includeDirs,
          allowedTools,
          chat_id,
          taskSecret,
          systemPrompt,
          teamInstructions: teamInstructionsText,
          runContext,
          newSessionId: randomUUID(),
          stage,
          hardTimeoutSeconds,
          route,
          runGuard,
          resumeFallbackAttempted: true,
        }).then(resolve);
        return;
      }

      // Cleared only when the run ends: the fresh-session retry above takes over the wakes still pending.
      clearWakes(controlFile);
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

function isMissingTranscript(events, errors) {
  return events.some(e => e.startup_failure_reason === 'resume_target_not_found')
    || errors.some(error => /no conversation found with session id/i.test(String(error)));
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

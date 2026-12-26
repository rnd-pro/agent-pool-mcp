import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { hasEnded, ownError, trackChild, killGroup, reportedLimit, untrackChild } from './process-manager.js';
import { getRunner, loadConfig, withRouteHardLimit } from './config.js';
import { buildSshSpawn, parseRemotePid } from './ssh.js';
import { setTaskPid, setTaskSessionId, updateTaskResult, pushTaskEvent, pushTaskStderr } from '../tools/results.js';
import { createProcessWatchdog, runLimitRecord } from './timeout-manager.js';
import { createAntigravityEnv, cleanupTmpConfig, createProviderRuntimeEnv } from './provider-config.js';
import { resolvePortalUrl } from './url-resolver.js';
import { TASK_SECRET_ENV } from './task-secret-store.js';
import { withTeamInstructions } from './team-instructions.js';
import { sessionDiagnostic, reportResumeFailure } from './missing-session.js';
import { onRunClosed } from './run-close.js';
import { isCutOffEvent } from './session-stream.js';
import { boundedProcessError } from './process-error.js';
import { createAntigravityStreamNormalizer } from './antigravity-stream.js';
import { antigravityRunControls, countAntigravityGuardRefusals } from './antigravity-run-guard.js';
import { readModelRouting } from './model-routing.js';
import { observedModelVerdict } from './provider-availability.js';
import { runControlFile, takeSuspension } from './run-controls.js';
import { clearWakes } from './run-wakes.js';

const ANTIGRAVITY_BINARY = 'agy';
const DEFAULT_APPROVAL_MODE = 'yolo';

export { DEFAULT_APPROVAL_MODE };

function withExecutionNotes(prompt, policy, includeDirs) {
  let notes = [];
  if (policy) notes.push(`Policy file requested by orchestrator: ${policy}`);
  if (includeDirs?.length > 0) {
    notes.push(`Additional workspace directories requested by orchestrator:\n${includeDirs.map((dir) => `- ${dir}`).join('\n')}`);
  }
  if (notes.length === 0) return prompt;
  return `[AGENT POOL EXECUTION NOTES]\n${notes.join('\n')}\n[/AGENT POOL EXECUTION NOTES]\n\n${prompt}`;
}

function buildAntigravitySettings({ hubTmpDir = null, runGuard = null, effectiveApproval = DEFAULT_APPROVAL_MODE, hasPortalMcp = false }) {
  let deny = [];
  let allow = [];
  if (hubTmpDir) {
    let roots = [path.resolve(hubTmpDir)];
    try {
      let real = fs.realpathSync(hubTmpDir);
      if (real && !roots.includes(real)) roots.push(real);
    } catch { /* non-critical */ }
    for (let root of roots) {
      deny.push(`read_file(${root})`, `write_file(${root})`);
    }
  }
  if (runGuard?.orchestrateOnly || runGuard?.readOnly || runGuard?.consultation) {
    deny.push('write_file(*)');
  }
  if (hasPortalMcp && effectiveApproval !== 'yolo' && runGuard?.consultation?.mode !== 'advisory') {
    allow.push('mcp(agent-portal/*)');
  }
  if (!allow.length && !deny.length) return null;
  return {
    permissions: {
      ...(allow.length ? { allow } : {}),
      ...(deny.length ? { deny } : {}),
    },
  };
}

function buildAntigravityArgs({
  prompt,
  model,
  approvalMode,
  sessionId,
  policy,
  includeDirs,
  hubTmpDir = null,
  hasPortalMcp = false,
  isRemote = false,
  teamInstructions,
  runContext,
  runGuard = null,
}) {
  let finalPrompt = withExecutionNotes(withTeamInstructions(prompt, {
    teamInstructions,
    runContext,
  }), policy, includeDirs);
  let args = [];
  if (sessionId) args.push('--conversation', sessionId);
  args.push('-p', finalPrompt, '--output-format', 'stream-json');

  for (let dir of includeDirs ?? []) {
    if (dir) args.push('--add-dir', dir);
  }
  if (hubTmpDir) {
    args.push('--add-dir', hubTmpDir);
  }

  let effectiveModel = model || loadConfig().defaultModel;
  if (effectiveModel && effectiveModel !== 'default') {
    args.push('--model', effectiveModel);
  }

  let effectiveApproval;
  if (runGuard?.consultation?.mode === 'advisory') {
    effectiveApproval = 'plan';
  } else if (isRemote && (runGuard?.readOnly || runGuard?.orchestrateOnly)) {
    effectiveApproval = 'plan';
  } else {
    effectiveApproval = approvalMode ?? DEFAULT_APPROVAL_MODE;
  }

  // In headless `-p` mode, `--mode plan` and `--mode accept-edits` leave shell commands on
  // interactive Ask, which aborts the turn (blocking read-only audit checks like `git diff` and
  // tests, and execute checks). When a local PreToolUse runGuard is installed (other than an
  // advisory no-tools consultation), use `--dangerously-skip-permissions` so allowed checks and
  // Portal MCP calls execute while the PreToolUse hook and `--settings` deny rules enforce all
  // read-only, orchestrate-only, git-history, and hub boundaries.
  let hookEnforcedLocal = !isRemote && Boolean(runGuard) && runGuard?.consultation?.mode !== 'advisory';
  if (effectiveApproval === 'yolo' || hookEnforcedLocal) {
    args.push('--dangerously-skip-permissions');
  } else if (effectiveApproval === 'auto_edit') {
    args.push('--mode', 'accept-edits');
  } else if (effectiveApproval === 'plan') {
    args.push('--mode', 'plan');
  }

  let settings = !isRemote ? buildAntigravitySettings({
    hubTmpDir,
    runGuard,
    effectiveApproval,
    hasPortalMcp,
  }) : null;
  if (settings) {
    args.push('--settings', JSON.stringify(settings));
  }

  if (isRemote && runGuard) {
    args.push('--sandbox');
  }
  return args;
}

function parseJsonEvent(line) {
  let jsonStr = line.trim();
  let braceIdx = jsonStr.indexOf('{');
  if (braceIdx > 0) jsonStr = jsonStr.substring(braceIdx);
  if (!jsonStr.startsWith('{')) return null;
  try {
    return JSON.parse(jsonStr);
  } catch {
    return null;
  }
}

function extractResponse(events, plainText, deltaText) {
  let resultResponse = events.find((e) => e.type === 'result')?.response;
  if (resultResponse) return resultResponse.trim();
  if (deltaText.trim()) return deltaText.trim();

  let messages = events.filter((e) => e.type === 'message' && e.role === 'assistant');
  let responseText = messages.map((m) => m.content ?? m.text ?? '').join('');
  return responseText || plainText.trim();
}

function extractToolCalls(events) {
  return events
    .filter((e) => e.type === 'tool_use')
    .map((t) => ({
      ...(t.id ? { id: t.id } : {}),
      name: t.name ?? t.tool_name ?? t.toolCall?.name ?? t.tool_call?.name ?? t.function?.name ?? 'unknown',
      args: t.arguments ?? t.parameters ?? t.toolCall?.arguments ?? t.tool_call?.arguments ?? {},
    }));
}

function extractToolResults(events) {
  return events
    .filter((e) => e.type === 'tool_result')
    .map((t) => ({
      ...(t.tool_use_id ? { id: t.tool_use_id } : {}),
      name: t.name ?? t.tool_name ?? t.toolCall?.name ?? t.tool_call?.name ?? t.function?.name ?? 'unknown',
      output: t.output
        ? (typeof t.output === 'string' ? t.output.substring(0, 500) : JSON.stringify(t.output)?.substring(0, 500))
        : t.status ?? '',
      ...(t.status ? { status: t.status } : {}),
    }));
}

function buildAntigravityStats({ resultEvent, initEvent, events, runGuard, resumed }) {
  let rawUsage = resultEvent?.usage ?? resultEvent?.stats ?? null;
  let tokens = rawUsage ? {
    input: Number(rawUsage.input_tokens ?? 0) || 0,
    output: Number(rawUsage.output_tokens ?? 0) || 0,
    cacheRead: Number(rawUsage.cache_read_tokens ?? 0) || 0,
    reasoning: Number(rawUsage.thinking_tokens ?? 0) || 0,
    total: Number(rawUsage.total_tokens ?? ((Number(rawUsage.input_tokens ?? 0) || 0) + (Number(rawUsage.output_tokens ?? 0) || 0))) || 0,
  } : null;
  let initModel = typeof initEvent?.model === 'string' && initEvent.model ? initEvent.model : null;
  let observed = initModel ? {
    apiKeySource: null,
    initModel,
    mainModels: [initModel],
    models: [initModel],
    rateLimit: null,
  } : null;
  let guard = runGuard ? {
    stage: runGuard.stage ?? null,
    orchestrateOnly: Boolean(runGuard.orchestrateOnly),
    consultation: runGuard.consultation?.mode ?? null,
    refused: countAntigravityGuardRefusals(events),
  } : null;
  if (!rawUsage && !observed && !guard) return null;
  return {
    ...(rawUsage ?? {}),
    ...(tokens ? { tokens } : {}),
    ...(observed ? { observed } : {}),
    ...(guard ? { guard } : {}),
    ...(resultEvent?.durationMs != null ? { durationMs: resultEvent.durationMs } : {}),
    ...(resultEvent?.turns != null ? { turns: resultEvent.turns } : {}),
    scope: resumed ? 'resumed_session' : 'new_session',
  };
}

function buildRunResult({
  events,
  plainText,
  deltaText,
  stderrData,
  code,
  sessionId,
  softTimeout,
  timeoutSeconds,
  end,
  runGuard,
  resumed,
  violation,
  suspended,
}) {
  let resultEvent = events.find((e) => e.type === 'result');
  let initEvent = events.find((e) => e.type === 'init');
  let errors = events
    .filter((e) => e.type === 'error')
    .map((e) => e.message || JSON.stringify(e));
  if (stderrData && code !== 0) errors.push(stderrData);
  // Text outside the event stream of a failed run is a notice of the CLI, not an answer.
  let notice = code > 0 ? plainText.trim() : '';

  return {
    sessionId: initEvent?.session_id || resultEvent?.session_id || sessionId || null,
    response: extractResponse(events, notice ? '' : plainText, deltaText),
    ...(notice ? { warnings: [`The CLI printed outside its event stream: ${boundedProcessError(notice, code)}`] } : {}),
    stats: buildAntigravityStats({ resultEvent, initEvent, events, runGuard, resumed }),
    toolCalls: extractToolCalls(events),
    toolResults: extractToolResults(events),
    errors,
    exitCode: code,
    // A bare JSON line of the output can look like an error event: only the CLI's own result counts.
    providerLimit: reportedLimit(events.filter(e => e.final), code ? ownError(stderrData) : ''),
    totalEvents: events.length,
    softTimeout: Boolean(softTimeout),
    ...(timeoutSeconds ? { timeoutSeconds } : {}),
    ...end,
    ...(violation ? { routeViolation: violation } : {}),
    ...(suspended ? { suspended } : {}),
  };
}

export function runAntigravityStreaming({
  prompt,
  cwd,
  model,
  approvalMode,
  timeout,
  sessionId,
  taskId,
  runner: runnerId,
  policy,
  includeDirs,
  chat_id,
  taskSecret,
  teamInstructions = null,
  runContext = null,
  hardTimeoutSeconds = null,
  route = null,
  runGuard = null,
}) {
  return new Promise((resolve) => {
    let runner = getRunner(runnerId);
    let isRemote = runner.type === 'ssh';
    let effectiveCwd = cwd ?? process.cwd();
    let controlFile = !isRemote && taskId ? runControlFile(taskId) : null;

    let config = withRouteHardLimit(loadConfig(), hardTimeoutSeconds);
    let effectiveTimeout = timeout ?? config.limits.timeout;
    let timeoutMs = effectiveTimeout * 1000;
    // Read once: a settings file that is damaged later must not break the reading of the output.
    let routingPolicy = route?.model ? readModelRouting() : null;

    let spawnCmd;
    let spawnArgs;
    let spawnOpts;
    let hubTmpDir = null;

    if (isRemote) {
      let args = buildAntigravityArgs({
        prompt,
        model,
        approvalMode,
        sessionId,
        policy,
        includeDirs,
        isRemote: true,
        teamInstructions,
        runContext,
        runGuard,
      });
      let ssh = buildSshSpawn(runner, args, effectiveCwd, ANTIGRAVITY_BINARY);
      spawnCmd = ssh.command;
      spawnArgs = ssh.args;
      spawnOpts = { stdio: ['pipe', 'pipe', 'pipe'], detached: true };
    } else {
      let currentDepth = parseInt(process.env.AGENT_POOL_DEPTH ?? '0');
      let portalUrl = resolvePortalUrl();
      if (portalUrl && chat_id) {
        portalUrl += (portalUrl.includes('?') ? '&' : '?') + 'chatId=' + encodeURIComponent(chat_id);
      }

      // Build hooks config first so the hub directory holds both `.agents/mcp_config.json` and
      // `.agents/hooks.json`, then bind the created `hubTmpDir` path into `AGENT_POOL_RUN_GUARD`
      // so the hook denies any agent attempt to read or modify the hub config.
      let baseGuardControls = runGuard ? antigravityRunControls(runGuard, { controlFile }) : null;
      let hub = createAntigravityEnv(portalUrl, taskSecret, {
        hooksConfig: baseGuardControls?.hooksConfig ?? null,
      });
      hubTmpDir = hub.tmpDir;
      let guardControls = runGuard
        ? antigravityRunControls(runGuard, { hubDir: hubTmpDir, controlFile })
        : { env: {} };

      let args = buildAntigravityArgs({
        prompt,
        model,
        approvalMode,
        sessionId,
        policy,
        includeDirs,
        hubTmpDir,
        hasPortalMcp: Boolean(portalUrl),
        isRemote: false,
        teamInstructions,
        runContext,
        runGuard,
      });

      spawnCmd = ANTIGRAVITY_BINARY;
      spawnArgs = args;
      spawnOpts = {
        cwd: effectiveCwd,
        env: createProviderRuntimeEnv({
          ...process.env,
          TERM: 'dumb',
          CI: '1',
          ...guardControls.env,
          AGENT_POOL_DEPTH: String(currentDepth + 1),
          ...hub.envOverrides,
          // Set last and unconditionally: the freshly minted per-task secret, or
          // undefined to scrub any value inherited from the parent process so a
          // child can never impersonate the parent's verified slug. Local leg
          // only — the SSH leg is a different uid/host outside same-uid scope.
          [TASK_SECRET_ENV]: taskSecret || undefined,
        }),
        stdio: ['pipe', 'pipe', 'pipe'],
        detached: true,
      };
    }

    let child = spawn(spawnCmd, spawnArgs, spawnOpts);

    if (taskId) {
      pushTaskEvent(taskId, {
        type: 'message',
        role: 'system',
        content: `[WAIT] Spawning Antigravity process${isRemote ? ' via SSH' : ''}...`,
      });
    }

    if (child.pid) {
      trackChild(child.pid, taskId ?? 'streaming', `antigravity-${isRemote ? 'ssh' : 'local'}`);
      if (taskId) setTaskPid(taskId, child.pid);
      if (taskId && sessionId) setTaskSessionId(taskId, sessionId);
    }

    let events = [];
    let stderrData = '';
    let buffer = '';
    let plainText = '';
    let remotePid = null;
    let resolved = false;
    let hasReceivedData = false;
    let stepCount = 0;
    let limitSteps = null;
    let normalizeEvent = createAntigravityStreamNormalizer();
    let pendingFailure = null;
    // Only the CLI's own result line ends an answer; a later step starts the next one.
    let isAnswered = false;
    // A tool that only started, or the cut-off line of one, leaves no record of its own.
    let mayHaveActed = false;
    let violation = null;
    let resumeOnly = Boolean(sessionId);
    // The answer text streamed so far: the response of a run that ends before its result line.
    let deltaText = '';

    function checkObservedModel(modelName) {
      if (violation || !route?.model || typeof modelName !== 'string' || !modelName) return;
      let verdict = observedModelVerdict(modelName, {
        route,
        subagentModel: null,
        policy: routingPolicy,
      });
      if (verdict !== 'unauthorized') return;
      violation = {
        reason: 'model_unauthorized',
        model: modelName,
        message: `❌ The run reported ${modelName} where its route requested ${route.model}${route.tier ? ` (${route.tier} tier)` : ''}; this model is not authorized, so the run was stopped before any further step.`,
      };
      if (taskId) {
        pushTaskEvent(taskId, {
          type: 'route_violation',
          reason: violation.reason,
          message: violation.message,
          stopped: true,
          requested: route.model,
          actual: [modelName],
        });
      }
      if (child.pid && !hasEnded(child)) killGroup(child.pid);
    }

    function acceptLine(parsed) {
      if (resumeOnly) {
        let failed = parsed.event === 'result' && parsed.result?.status === 'ERROR';
        resumeOnly = !pendingFailure && failed && !parsed.result.num_turns
          && !parsed.result.response && parsed.result.conversation_id === sessionId;
        if (resumeOnly) pendingFailure = parsed.result.error;
      }
      if (parsed.event === 'step_update' && parsed.step_update?.step_type === 'tool') mayHaveActed = true;
      let step = parsed.event === 'step_update' && parsed.step_update?.step_type === 'agent_response' ? parsed.step_update : null;
      deltaText += step?.text_delta ?? '';
      if (parsed.event === 'result') isAnswered = parsed.result?.status !== 'ERROR' && !parsed.result?.error;
      else if (parsed.event === 'step_update') isAnswered = false;
      if (
        parsed.event === 'result'
        || step?.state === 'DONE'
        || parsed.type === 'result'
        || (parsed.type === 'message' && parsed.role === 'assistant')
      ) {
        stepCount++;
        if (stepCount >= config.limits.maxSteps && !hasEnded(child)) {
          console.error(`[antigravity-runner] MAX STEPS (${config.limits.maxSteps}) reached — killing PID ${child.pid}`);
          limitSteps = config.limits.maxSteps;
          killGroup(child.pid);
        }
      }
      for (let event of normalizeEvent(parsed)) {
        events.push(event);
        if (event.type === 'init' && event.model) checkObservedModel(event.model);
        if (taskId && event.session_id) setTaskSessionId(taskId, event.session_id);
        if (taskId && !resumeOnly) pushTaskEvent(taskId, event);
      }
    }

    let watchdog = createProcessWatchdog(timeoutMs, () => {
      resolved = true;
      let result = buildRunResult({
        events,
        plainText,
        deltaText,
        stderrData,
        code: null,
        sessionId,
        softTimeout: true,
        timeoutSeconds: effectiveTimeout,
        runGuard,
        resumed: Boolean(sessionId),
        violation,
      });
      result.response ||= '[WAIT] Agent is still working (soft inactivity timeout reached). Partial results returned.';
      resolve(result);
    }, config, child);

    child.on('error', (err) => {
      if (resolved) return;
      resolved = true;
      if (watchdog) watchdog.stop();
      if (hubTmpDir) cleanupTmpConfig(hubTmpDir);
      clearWakes(controlFile);

      let errMsg = `Failed to start agent process: ${err.message}`;
      if (taskId) pushTaskStderr(taskId, errMsg);

      resolve(reportResumeFailure({
        sessionId: null,
        response: '',
        stats: null,
        toolCalls: [],
        toolResults: [],
        errors: [errMsg],
        exitCode: -1,
        totalEvents: 0,
        softTimeout: false,
      }, 'antigravity', sessionId));
    });

    child.stdout.on('data', (chunk) => {
      if (watchdog) watchdog.kick();
      if (!hasReceivedData && taskId) {
        hasReceivedData = true;
        pushTaskEvent(taskId, {
          type: 'message',
          role: 'system',
          content: 'Connected to Antigravity CLI output...',
        });
      }

      buffer += chunk.toString();
      let lines = buffer.split('\n');
      buffer = lines.pop();

      for (let line of lines) {
        let trimmed = line.trim();
        if (!trimmed) continue;

        if (isRemote && !remotePid) {
          let pid = parseRemotePid(trimmed);
          if (pid) {
            remotePid = pid;
            continue;
          }
        }

        let parsed = parseJsonEvent(trimmed);
        if (parsed) {
          acceptLine(parsed);
          continue;
        }

        if (isCutOffEvent(trimmed)) mayHaveActed = true;
        plainText += `${line}\n`;
        if (taskId) {
          pushTaskEvent(taskId, {
            type: 'message',
            role: 'assistant',
            content: line,
          });
        }
      }
    });

    child.stderr.on('data', (chunk) => {
      // Stderr is diagnostic output, not proof of substantive agent progress.
      let msg = chunk.toString();
      stderrData += msg;
      if (taskId) pushTaskStderr(taskId, msg);
    });

    let exitedAt = null;
    child.once('exit', () => {
      exitedAt = Date.now();
    });
    onRunClosed(child, { provider: 'antigravity', taskId, sessionId, resolve }, (code, signal) => {
      if (watchdog) watchdog.stop();
      if (child.pid) untrackChild(child.pid);

      if (hubTmpDir) {
        try { cleanupTmpConfig(hubTmpDir); } catch { /* non-critical */ }
      }
      let suspended = takeSuspension(controlFile);

      let trimmed = buffer.trim();
      if (trimmed) {
        let parsed = parseJsonEvent(trimmed);
        if (parsed) {
          acceptLine(parsed);
        } else {
          if (isCutOffEvent(trimmed)) mayHaveActed = true;
          plainText += buffer;
          if (taskId) {
            pushTaskEvent(taskId, {
              type: 'message',
              role: 'assistant',
              content: buffer,
            });
          }
        }
      }

      let result = buildRunResult({
        events,
        plainText,
        deltaText,
        stderrData,
        code,
        sessionId,
        runGuard,
        resumed: Boolean(sessionId),
        violation,
        suspended,
        end: runLimitRecord(watchdog, signal, isAnswered, limitSteps),
      });
      if (exitedAt !== null) result.exitedAt = exitedAt;
      if (mayHaveActed) result.mayHaveActed = true;
      reportResumeFailure(result, 'antigravity', sessionId, resumeOnly && result.exitCode > 0 && !plainText.trim() && result.errors.length > 0
          && result.errors.every(message =>
            sessionDiagnostic(message) === `conversation "${sessionId}" not found`));
      clearWakes(controlFile);
      if (taskId && pendingFailure) {
        pushTaskEvent(taskId, { type: 'error', message: pendingFailure });
      }
      if (resolved) {
        if (taskId) updateTaskResult(taskId, result);
        return;
      }

      resolved = true;
      resolve(result);
    });

    child.stdin.end();
  });
}

export function listAntigravitySessions() {
  return Promise.resolve([]);
}

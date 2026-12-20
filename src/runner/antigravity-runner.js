import { spawn } from 'node:child_process';
import { trackChild, killGroup, untrackChild } from './process-manager.js';
import { getRunner, loadConfig, withRouteHardLimit } from './config.js';
import { buildSshSpawn, parseRemotePid } from './ssh.js';
import { setTaskPid, setTaskSessionId, updateTaskResult, pushTaskEvent, pushTaskStderr } from '../tools/results.js';
import { createProcessWatchdog, runLimitRecord } from './timeout-manager.js';
import { createAntigravityEnv, cleanupTmpConfig, createProviderRuntimeEnv } from './provider-config.js';
import { resolvePortalUrl } from './url-resolver.js';
import { TASK_SECRET_ENV } from './task-secret-store.js';
import { withTeamInstructions } from './team-instructions.js';
import { sessionDiagnostic, startFreshSessionOnMissing } from './missing-session.js';
import { createAntigravityStreamNormalizer } from './antigravity-stream.js';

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

function buildAntigravityArgs({ prompt, model, approvalMode, sessionId, policy, includeDirs, teamInstructions, runContext, runGuard = null }) {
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

  let effectiveModel = model || loadConfig().defaultModel;
  if (effectiveModel && effectiveModel !== 'default') {
    args.push('--model', effectiveModel);
  }

  let effectiveApproval = (runGuard?.readOnly || runGuard?.orchestrateOnly)
    ? 'plan'
    : (approvalMode ?? DEFAULT_APPROVAL_MODE);
  if (effectiveApproval === 'yolo') {
    args.push('--dangerously-skip-permissions');
  } else if (effectiveApproval === 'auto_edit') {
    args.push('--mode', 'accept-edits');
  } else if (effectiveApproval === 'plan') {
    args.push('--mode', 'plan');
  }
  if (runGuard) {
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
      name: t.name ?? t.tool_name ?? t.toolCall?.name ?? t.tool_call?.name ?? t.function?.name ?? 'unknown',
      args: t.arguments ?? t.parameters ?? t.toolCall?.arguments ?? t.tool_call?.arguments ?? {},
    }));
}

function extractToolResults(events) {
  return events
    .filter((e) => e.type === 'tool_result')
    .map((t) => ({
      name: t.name ?? t.tool_name ?? t.toolCall?.name ?? t.tool_call?.name ?? t.function?.name ?? 'unknown',
      output: t.output
        ? (typeof t.output === 'string' ? t.output.substring(0, 500) : JSON.stringify(t.output)?.substring(0, 500))
        : t.status ?? '',
    }));
}

function buildRunResult({ events, plainText, deltaText, stderrData, code, sessionId, softTimeout, timeoutSeconds, stopped }) {
  let resultEvent = events.find((e) => e.type === 'result');
  let initEvent = events.find((e) => e.type === 'init');
  let errors = events
    .filter((e) => e.type === 'error')
    .map((e) => e.message || JSON.stringify(e));
  if (stderrData && code !== 0) errors.push(stderrData);

  return {
    sessionId: initEvent?.session_id || resultEvent?.session_id || sessionId || null,
    response: extractResponse(events, plainText, deltaText),
    stats: resultEvent?.stats ?? null,
    toolCalls: extractToolCalls(events),
    toolResults: extractToolResults(events),
    errors,
    exitCode: code,
    totalEvents: events.length,
    softTimeout: Boolean(softTimeout),
    ...(timeoutSeconds ? { timeoutSeconds } : {}),
    ...(stopped ? { stopped } : {}),
  };
}

export function runAntigravityStreaming({ prompt, fallbackPrompt = null, cwd, model, approvalMode, timeout, sessionId, taskId, runner: runnerId, policy, includeDirs, chat_id, taskSecret, teamInstructions = null, runContext = null, hardTimeoutSeconds = null, resumeFallbackAttempted = false, runGuard = null }) {
  return new Promise((resolve) => {
    let runner = getRunner(runnerId);
    let isRemote = runner.type === 'ssh';
    let effectiveCwd = cwd ?? process.cwd();
    let args = buildAntigravityArgs({ prompt, model, approvalMode, sessionId, policy, includeDirs, teamInstructions, runContext, runGuard });

    let config = withRouteHardLimit(loadConfig(), hardTimeoutSeconds);
    let effectiveTimeout = timeout ?? config.limits.timeout;
    let timeoutMs = effectiveTimeout * 1000;

    let spawnCmd;
    let spawnArgs;
    let spawnOpts;
    let hubTmpDir = null;

    if (isRemote) {
      let ssh = buildSshSpawn(runner, args, effectiveCwd, ANTIGRAVITY_BINARY);
      spawnCmd = ssh.command;
      spawnArgs = ssh.args;
      spawnOpts = { stdio: ['pipe', 'pipe', 'pipe'], detached: true };
    } else {
      spawnCmd = ANTIGRAVITY_BINARY;
      spawnArgs = args;
      let currentDepth = parseInt(process.env.AGENT_POOL_DEPTH ?? '0');
      let portalUrl = resolvePortalUrl();
      if (portalUrl && chat_id) {
        portalUrl += (portalUrl.includes('?') ? '&' : '?') + 'chatId=' + encodeURIComponent(chat_id);
      }
      let envOverrides = {};
      if (portalUrl) {
        // Antigravity carries only a URL env var (no MCP config file), so it
        // cannot attach the per-task secret header; its connections resolve to
        // the anonymous read-only principal at the portal.
        let hub = createAntigravityEnv(portalUrl);
        hubTmpDir = hub.tmpDir;
        envOverrides = hub.envOverrides;
      }

      spawnOpts = {
        cwd: effectiveCwd,
        env: createProviderRuntimeEnv({
          ...process.env,
          TERM: 'dumb',
          CI: '1',
          AGENT_POOL_DEPTH: String(currentDepth + 1),
          ...envOverrides,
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
    let normalizeEvent = createAntigravityStreamNormalizer();
    let pendingFailure = null;
    let resumeOnly = Boolean(sessionId && !resumeFallbackAttempted);
    // The answer text streamed so far: the response of a run that ends before its result line.
    let deltaText = '';

    function acceptLine(parsed) {
      if (resumeOnly) {
        let failed = parsed.event === 'result' && parsed.result?.status === 'ERROR';
        resumeOnly = !pendingFailure && failed && !parsed.result.num_turns
          && !parsed.result.response && parsed.result.conversation_id === sessionId;
        if (resumeOnly) pendingFailure = parsed.result.error;
      }
      let step = parsed.event === 'step_update' && parsed.step_update?.step_type === 'agent_response' ? parsed.step_update : null;
      deltaText += step?.text_delta ?? '';
      if (
        parsed.event === 'result'
        || step?.state === 'DONE'
        || parsed.type === 'result'
        || (parsed.type === 'message' && parsed.role === 'assistant')
      ) {
        stepCount++;
        if (stepCount >= config.limits.maxSteps && child.exitCode === null) {
          console.error(`[antigravity-runner] MAX STEPS (${config.limits.maxSteps}) reached — killing PID ${child.pid}`);
          killGroup(child.pid);
        }
      }
      for (let event of normalizeEvent(parsed)) {
        events.push(event);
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
      });
      result.response ||= '[WAIT] Agent is still working (soft inactivity timeout reached). Partial results returned.';
      resolve(result);
    }, config, child);

    child.on('error', (err) => {
      if (resolved) return;
      resolved = true;
      if (watchdog) watchdog.stop();

      let errMsg = `Failed to start agent process: ${err.message}`;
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

    child.on('close', (code) => {
      if (watchdog) watchdog.stop();
      if (child.pid) untrackChild(child.pid);

      if (hubTmpDir) {
        try { cleanupTmpConfig(hubTmpDir); } catch { /* non-critical */ }
      }

      let trimmed = buffer.trim();
      if (trimmed) {
        let parsed = parseJsonEvent(trimmed);
        if (parsed) {
          acceptLine(parsed);
        } else {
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

      let result = buildRunResult({ events, plainText, deltaText, stderrData, code, sessionId, ...runLimitRecord(watchdog) });
      if (!resolved && startFreshSessionOnMissing({
        taskId,
        sessionId,
        resumeFallbackAttempted,
        result,
        missing: resumeOnly && result.exitCode > 0 && !plainText.trim() && result.errors.length > 0
          && result.errors.every(message =>
            sessionDiagnostic(message) === `conversation "${sessionId}" not found`),
        notice: `[RECOVER] Antigravity conversation ${sessionId} was not found; starting a fresh Antigravity conversation.`,
      })) {
        resolved = true;
        runAntigravityStreaming({
          prompt: fallbackPrompt ?? prompt,
          fallbackPrompt,
          cwd,
          model,
          approvalMode,
          timeout,
          sessionId: null,
          taskId,
          runner: runnerId,
          policy,
          includeDirs,
          chat_id,
          taskSecret,
          teamInstructions,
          runContext,
          hardTimeoutSeconds,
          runGuard,
          resumeFallbackAttempted: true,
        }).then(resolve);
        return;
      }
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

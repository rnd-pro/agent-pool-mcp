import { spawn } from 'node:child_process';
import { hasEnded, ownError, trackChild, killGroup, reportedLimit, untrackChild } from './process-manager.js';
import {
  setTaskPid, setTaskSessionId, updateTaskResult, pushTaskEvent, pushTaskStderr,
} from '../tools/results.js';
import { errorEvents, hasUnreadableLine, readSessionStream, sessionDiagnostics } from './session-stream.js';
import { reportResumeFailure, runSessionAttempt } from './missing-session.js';
import { onRunClosed } from './run-close.js';
import { loadConfig, withRouteHardLimit } from './config.js';
import { createProcessWatchdog, runLimitRecord } from './timeout-manager.js';
import { createOpenCodeEnv, cleanupTmpConfig, createProviderRuntimeEnv } from './provider-config.js';
import { isModelPoolModel, prepareModelPoolRun } from './model-pool-provider.js';
import { resolvePortalUrl } from './url-resolver.js';
import { withTeamInstructions } from './team-instructions.js';
import { TASK_SECRET_ENV } from './task-secret-store.js';
import { readModelRouting } from './model-routing.js';
import { broadSearchPatterns } from './broad-search-guard.js';
import { heavyCommandRules } from '../operations/command-classes.js';
import { processStopPatterns } from './process-guard.js';

const GIT_HISTORY_DENY_PATTERNS = Object.freeze({
  '*': 'allow',
  'git commit*': 'deny',
  'git push*': 'deny',
  'git reset*': 'deny',
  'git rebase*': 'deny',
  'git merge*': 'deny',
  'git cherry-pick*': 'deny',
  'git tag*': 'deny',
  'git branch -D*': 'deny',
  'git branch -d*': 'deny',
  'git checkout*': 'deny',
  'git switch*': 'deny',
  'git revert*': 'deny',
  'git pull*': 'deny',
  'git am*': 'deny',
  'git update-ref*': 'deny',
});

/**
 * @param {Record<string, string>} operationRules
 * @returns {Record<string, string>} the shell rules of a guarded run: no git history write, no stop of the Portal, no broad search
 */
function shellRules(operationRules) {
  return {
    ...GIT_HISTORY_DENY_PATTERNS,
    ...operationRules,
    ...Object.fromEntries([...processStopPatterns(), ...broadSearchPatterns()].map(pattern => [pattern, 'deny'])),
  };
}

/**
 * Derive process-local OpenCode permission rules for orchestrate-only, read-only audit, or guarded execute runs.
 * @param {{ approvalMode?: string | null, stage?: string | null, runGuard?: { stage?: string | null, orchestrateOnly?: boolean, readOnly?: boolean, operations?: object | null } | null, runContext?: { stage?: string | null, readOnly?: boolean } | null, cwd?: string | null }} [options]
 * @returns {Record<string, unknown> | null}
 */
export function openCodePermissionsForRun({ approvalMode = null, stage = null, runGuard = null, runContext = null, cwd = null } = {}) {
  let routing = readModelRouting();
  let effectiveStage = stage ?? runGuard?.stage ?? runContext?.stage ?? null;
  let orchestrateOnly = approvalMode === 'plan' || Boolean(
    runGuard?.orchestrateOnly
    || (effectiveStage && routing.orchestrateOnlyStages?.includes(effectiveStage)),
  );
  let operationRules = runGuard?.operations ? heavyCommandRules(cwd) : {};
  let readOnly = Boolean(
    runGuard?.readOnly
    || runContext?.readOnly
    || (effectiveStage && routing.readOnlyStages?.includes(effectiveStage)),
  );
  if (orchestrateOnly) {
    return {
      edit: 'deny',
      write: 'deny',
      patch: 'deny',
      bash: 'deny',
    };
  }
  if (readOnly) {
    return {
      edit: 'deny',
      write: 'deny',
      patch: 'deny',
      bash: shellRules(operationRules),
    };
  }
  if (effectiveStage === 'execute') {
    return {
      bash: shellRules(operationRules),
    };
  }
  return null;
}

function extractEventErrorMessage(ev) {
  if (typeof ev?.error === 'string' && ev.error.trim()) return ev.error;
  return ev?.error?.data?.message
    ?? ev?.error?.message
    ?? ev?.message
    ?? ev?.error?.name
    ?? 'OpenCode execution error';
}

function normalizeEvent(ev) {
  switch (ev.type) {
    case 'text':
    case 'message': {
      let content = ev.part?.text ?? ev.text ?? ev.content ?? '';
      if (!content) return null; // Filter empty to avoid premature UI cursors
      let safeContent = typeof content === 'string' ? content : JSON.stringify(content);
      if (!safeContent || safeContent.trim().length === 0) return null;
      return {
        type: 'message',
        role: 'assistant',
        content: safeContent,
      };
    }

    case 'tool_use':
      if (ev.part?.type === 'tool' || ev.part?.tool || ev.tool || ev.type === 'tool_use') {
        return [
          {
            type: 'tool_use',
            name: ev.part?.tool ?? ev.part?.name ?? ev.tool ?? ev.name ?? ev.tool_name ?? ev.toolCall?.name ?? ev.tool_call?.name ?? ev.function?.name ?? 'unknown',
            parameters: ev.part?.state?.input ?? ev.part?.parameters ?? ev.input ?? ev.parameters ?? ev.arguments ?? ev.toolCall?.arguments ?? ev.tool_call?.arguments ?? {},
          },
          {
            type: 'tool_result',
            output: ev.part?.state?.output ?? ev.part?.result ?? ev.output ?? ev.result ?? '',
            status: ev.part?.state?.status ?? ev.part?.status ?? ev.status ?? 'success',
          }
        ];
      }
      return null;

    case 'tool_call':
      return {
        type: 'tool_use',
        name: ev.part?.name ?? ev.name ?? ev.tool_name ?? ev.toolCall?.name ?? ev.tool_call?.name ?? ev.function?.name ?? 'unknown',
        parameters: ev.part?.parameters ?? ev.parameters ?? ev.arguments ?? ev.toolCall?.arguments ?? ev.tool_call?.arguments ?? {},
      };

    case 'tool_result':
      return {
        type: 'tool_result',
        output: ev.part?.result ?? ev.result ?? '',
        status: ev.part?.status ?? ev.status ?? 'success',
      };

    case 'error':
      return {
        type: 'error',
        message: extractEventErrorMessage(ev),
        error: extractEventErrorMessage(ev),
      };

    case 'step_start':
    case 'step_finish':
      // These are structural — not forwarded to UI but tracked
      return null;

    default:
      return null;
  }
}

/**
 * @param {Record<string, any>} options
 * @returns {Promise<object>}
 */
export function runOpencodeStreaming(options) {
  return runSessionAttempt('OpenCode', options, runOpencodeAttempt);
}

function runOpencodeAttempt({
  prompt, cwd, model, timeout, sessionId, taskId, skill, groupConfig, chat_id, taskSecret,
  teamInstructions = null, runContext = null, approvalMode = null, stage = null, runGuard = null, hardTimeoutSeconds = null,
}, publish) {
  return new Promise((resolve, reject) => {
    let modelPool = isModelPoolModel(model) ? prepareModelPoolRun(model) : null;
    if (modelPool?.error) {
      reject(new Error(modelPool.error));
      return;
    }

    let args = ['run', '--format', 'json'];
    // A process-local provider is only read by a standalone run; the shared background service ignores it.
    if (modelPool) {
      args.push('--standalone');
    }

    if (model) {
      args.push('-m', model);
    }

    if (sessionId) {
      args.push('--session', sessionId);
    }

    // Force OpenCode to use our title instead of generating one using its default Haiku fast-model
    let titleParts = [];
    if (groupConfig?.name) titleParts.push(`[Group:${groupConfig.name}]`);
    if (skill) titleParts.push(`[Skill:${skill}]`);
    
    // We append a generic "Agent Task" if nothing else, or mix them.
    let titleString = titleParts.length > 0 ? `${titleParts.join(' ')} Agent Task` : 'Agent Task';
    args.push('--title', titleString);

    let finalPrompt = withTeamInstructions(prompt, {
      teamInstructions,
      runContext,
    });

    args.push(finalPrompt);

    let config = withRouteHardLimit(loadConfig(), hardTimeoutSeconds);
    let effectiveTimeout = timeout ?? config.limits.timeout;
    let timeoutMs = effectiveTimeout * 1000;

    let effectiveCwd = cwd ?? process.cwd();

    // Create isolated config dir so sub-agent connects to singleton portal
    let portalUrl = resolvePortalUrl();
    if (portalUrl && chat_id) {
      portalUrl += (portalUrl.includes('?') ? '&' : '?') + 'chatId=' + encodeURIComponent(chat_id);
    }
    let envOverrides = {};
    let hubTmpDir = null;
    let permission = openCodePermissionsForRun({ approvalMode, stage, runGuard, runContext, cwd: effectiveCwd });
    if (portalUrl || modelPool || permission) {
      let hub = createOpenCodeEnv(portalUrl, taskSecret, {
        model,
        modelCatalogOverride: groupConfig?.opencode_catalog_override === true,
        providers: modelPool?.provider,
        permission,
      });
      hubTmpDir = hub.tmpDir;
      envOverrides = hub.envOverrides;
    }

    let currentDepth = parseInt(process.env.AGENT_POOL_DEPTH ?? '0');

    let spawnOpts = {
      cwd: effectiveCwd,
      env: createProviderRuntimeEnv({
        ...process.env,
        TERM: 'dumb',
        CI: '1',
        AGENT_POOL_DEPTH: String(currentDepth + 1),
        ...(portalUrl ? { PORTAL_MCP_URL: portalUrl } : {}),
        ...envOverrides,
        ...modelPool?.childEnv,
        // A standalone run takes its project directory from PWD, which spawn() does not update with cwd.
        ...(modelPool ? { PWD: effectiveCwd } : {}),
        // Set last and unconditionally: the freshly minted per-task secret, or
        // undefined to scrub any value inherited from the parent process so a
        // child can never impersonate the parent's verified slug.
        [TASK_SECRET_ENV]: taskSecret || undefined,
      }),
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    };

    let child = spawn('opencode', args, spawnOpts);

    if (taskId) {
      pushTaskEvent(taskId, {
        type: 'message',
        role: 'system',
        content: '[WAIT] Spawning OpenCode process...'
      });
    }

    trackChild(child.pid, taskId ?? 'streaming', 'opencode-local');
    if (taskId) setTaskPid(taskId, child.pid);
    if (taskId && sessionId) setTaskSessionId(taskId, sessionId);

    let events = [];
    let stderrData = '';
    let resolved = false;
    let detectedSessionId = null;
    let stepCount = 0;
    let limitSteps = null;

    let watchdog = createProcessWatchdog(timeoutMs, () => {
      resolved = true;
      let responseText = extractResponseText(events);
      resolve({
        sessionId: detectedSessionId,
        response: responseText || 
          '[WAIT] Agent is still working (soft inactivity timeout reached). Partial results returned.',
        stats: extractStats(events),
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

      let errMsg = `Failed to start opencode process: ${err.message}`;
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

    let stream = { provider: 'OpenCode CLI', taskId, watchdog };
    let flush = readSessionStream(child.stdout, stream, parsed => {
      events.push(parsed);
      if (!detectedSessionId && parsed.sessionID) {
        detectedSessionId = parsed.sessionID;
        if (taskId) setTaskSessionId(taskId, detectedSessionId);
      }
      if (parsed.type === 'step_finish') {
        stepCount++;
        if (stepCount >= config.limits.maxSteps && !hasEnded(child)) {
          console.error(`[opencode-runner] Max steps reached. Stopping PID ${child.pid}`);
          limitSteps = config.limits.maxSteps;
          killGroup(child.pid);
        }
      }
      publish(parsed.unknown ? null : normalizeEvent(parsed));
    });

    child.stderr.setEncoding('utf8').on('data', text => {
      stderrData += text;
      if (taskId && !text.startsWith('INFO ')) pushTaskStderr(taskId, text);
    });

    onRunClosed(child, { provider: 'opencode', taskId, sessionId, resolve }, (code, signal) => {
      if (watchdog) watchdog.stop();
      untrackChild(child.pid);

      // Remove isolated config temp dir
      if (hubTmpDir) {
        try { cleanupTmpConfig(hubTmpDir); } catch { /* non-critical */ }
      }

      flush();
      let response = extractResponseText(events);
      let errors = extractErrors(errorEvents(events, code === 0 && response !== ''));
      if (code !== 0) {
        let diagnostics = stderrData.split('\n').filter(line => !line.startsWith('INFO ')).join('\n');
        errors.push(...sessionDiagnostics(diagnostics, code, taskSecret));
      }

      let result = {
        sessionId: detectedSessionId,
        response,
        stats: extractStats(events),
        toolCalls: extractToolCalls(events),
        toolResults: extractToolResults(events),
        errors,
        exitCode: code,
        providerLimit: reportedLimit(events, code ? ownError(stderrData) : ''),
        totalEvents: events.length,
        ...(mayHaveActed(events) ? { mayHaveActed: true } : {}),
        // Only the last step of an answer finishes with this reason.
        ...runLimitRecord(watchdog, signal, events.at(-1)?.part?.reason === 'stop', limitSteps),
      };

      if (resolved) {
        // Was already resolved via soft timeout — update final result
        if (taskId) updateTaskResult(taskId, reportResumeFailure(result, 'opencode', sessionId));
        return;
      }

      resolved = true;
      resolve(result);
    });

    child.stdin.end();
  });
}

/**
 * The CLI prints a tool only when it has ended, so a step that is still open can hide one that had started.
 * @param {object[]} events
 * @returns {boolean}
 */
function mayHaveActed(events) {
  return hasUnreadableLine(events)
    || events.findLast(({ type }) => type === 'step_start' || type === 'step_finish')?.type === 'step_start';
}

/**
 * Extract final response text from OpenCode events.
 * @param {Array} events
 * @returns {string}
 */
function extractResponseText(events) {
  return events
    .filter(e => e.type === 'text' || e.type === 'message')
    .map(e => e.part?.text ?? e.text ?? e.content ?? '')
    .map(text => typeof text === 'string' ? text : JSON.stringify(text))
    .filter(text => text && text.trim().length > 0)
    .join('\n');
}

/**
 * Extract tool calls from events.
 * @param {Array} events
 * @returns {Array}
 */
function extractToolCalls(events) {
  return events
    .filter(e => e.type === 'tool_call' || e.type === 'tool_use')
    .map(e => ({
      name: e.part?.tool ?? e.part?.name ?? e.tool ?? e.name ?? e.tool_name ?? e.toolCall?.name ?? e.tool_call?.name ?? e.function?.name ?? 'unknown',
      args: e.part?.state?.input ?? e.part?.parameters ?? e.input ?? e.parameters ?? e.arguments ?? e.toolCall?.arguments ?? e.tool_call?.arguments ?? {},
    }));
}

/**
 * Extract tool results from events.
 * @param {Array} events
 * @returns {Array}
 */
function extractToolResults(events) {
  return events
    .filter(e => e.type === 'tool_result' || e.type === 'tool_use')
    .map(e => ({
      name: e.part?.tool ?? e.part?.name ?? e.tool ?? e.name ?? e.tool_name ?? e.toolCall?.name ?? e.tool_call?.name ?? e.function?.name ?? 'unknown',
      output: (e.part?.state?.output ?? e.part?.result ?? e.output ?? e.result ?? '').toString().substring(0, 500),
    }));
}

/**
 * Extract stats from step_finish events.
 * @param {Array} events
 * @returns {object|null}
 */
function extractStats(events) {
  let finishes = events.filter(e => e.type === 'step_finish');
  if (finishes.length === 0) return null;
  let last = finishes[finishes.length - 1];
  return {
    cost: last.part?.cost ?? last.cost ?? 0,
    tokens: last.part?.tokens ?? last.tokens ?? null,
  };
}

/**
 * Extract error messages from events.
 * @param {Array} events
 * @returns {Array<string>}
 */
function extractErrors(events) {
  return events
    .filter(e => e.type === 'error')
    .map(extractEventErrorMessage);
}

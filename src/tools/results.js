/**
 * Task result store — tracks task status, PID, and retrieves results.
 * Supports soft timeout (task continues after timeout), cancel, and post-timeout updates.
 *
 * @module agent-pool/tools/results
 */

import { isFailedRunResult, resultFailureReason } from '../runner/run-result.js';
import { getBoardStore } from './board-store.js';
import { persistTaskResult, recordSlotRelease } from '../runner/result-store.js';
import { ledgerRedeem, ledgerRelease } from './task-ledger.js';
import { taskStore, notifyTask, getTaskMeta, preview } from './task-store.js';

export { setNotifyCallback, countStartedTasks } from './task-store.js';
export { cancelTask, finishTask } from './task-finish.js';
export { listAllTasks, listTaskState } from './task-list.js';
export { formatTaskResult } from './task-result-format.js';

/** Max number of live events to keep per task (ring buffer) */
const MAX_LIVE_EVENTS = 200;

/** TTL for completed tasks in ms (10 minutes) */
const TASK_TTL_MS = 10 * 60 * 1000;

/**
 * Create a new task entry in the store.
 *
 * @param {string} taskId - Task UUID
 * @param {string} prompt - Task prompt
 * @param {string} [waitHint] - Custom coaching hint for polling
 * @param {string} [approvalMode] - Approval mode (yolo, auto_edit, plan)
 * @param {string} [cwd] - Project root
 * @param {string} [agentSlug] - Agent identifier
 * @param {string} [parentId] - Parent task/chat ID for board tree
 * @param {string} [chatId] - Bound chat ID for UI navigation
 * @param {string} [icon] - Material Symbols icon name for board card
 * @param {string} [color] - CSS color for board card
 * @param {string} [resourceGroup] - Resource group used for this task
 * @param {object} [metadata] - Additional routing metadata for inspection/resume
 */
export function createTask(taskId, prompt, waitHint, approvalMode, cwd = process.cwd(), agentSlug = 'unknown', parentId = null, chatId = null, icon = null, color = null, resourceGroup = null, metadata = {}) {
  let boardDesc = prompt || '';
  let lastDoubleNewline = boardDesc.lastIndexOf('\n\n');
  if (lastDoubleNewline > 0 && lastDoubleNewline < boardDesc.length - 2) {
    boardDesc = boardDesc.substring(lastDoubleNewline + 2);
  }
  if (boardDesc.length > 120) boardDesc = boardDesc.substring(0, 120) + '…';

  getBoardStore(cwd).addNode({
    id: taskId,
    parentId,
    chatId,
    agentSlug,
    icon: icon || 'smart_toy',
    color: color || '#666',
    description: boardDesc,
    status: 'queued',
    createdAt: new Date().toISOString(),
  });

  taskStore.set(taskId, {
    cwd,
    status: 'running',
    prompt,
    approvalMode: approvalMode ?? 'unknown',
    result: null,
    error: null,
    startedAt: Date.now(),
    completedAt: null,
    pollCount: 0,
    waitHint: waitHint ?? null,
    pid: null,
    parentId: parentId ?? null,
    chatId: chatId ?? null,
    agentSlug: agentSlug ?? 'unknown',
    resourceGroup: resourceGroup ?? null,
    admissionId: metadata.admissionId ?? null,
    provider: metadata.provider ?? null,
    model: metadata.model ?? null,
    routing: metadata.routing ?? null,
    accessScope: metadata.accessScope ?? null,
    promptSha256: metadata.promptSha256 ?? null,
    promptBytes: metadata.promptBytes ?? null,
    modelSha256: metadata.modelSha256 ?? null,
    resourceConfigSha256: metadata.resourceConfigSha256 ?? null,
    runner: metadata.runner ?? null,
    skill: metadata.skill ?? null,
    sessionId: metadata.sessionId ?? null,
    icon: icon || 'smart_toy',
    color: color || '#666',
    description: boardDesc,
    liveEvents: [],
    // An adopted task numbers its events on after those of the process that is gone (admission-queue.js).
    eventSeq: metadata.eventSeq ?? 0,
    lastEventAt: null,
    stderr: '',
  });
  notifyTask(taskId, 'created', { meta: getTaskMeta(taskId) });
}

/**
 * Push a live event to a running task (for progress tracking).
 *
 * @param {string} taskId
 * @param {object} event - Parsed stream-json event
 */
export function pushTaskEvent(taskId, event) {
  const entry = taskStore.get(taskId);
  if (entry && entry.status === 'running') {
    // A per-task sequence and time, so a consumer that receives an event twice (a replay) can recognize it.
    entry.eventSeq = (entry.eventSeq ?? 0) + 1;
    event = {
      ...event,
      seq: entry.eventSeq,
      ts: event.ts ?? Date.now(),
    };
    entry.liveEvents.push(event);
    entry.lastEventAt = Date.now();
    // Ring buffer: keep only the last MAX_LIVE_EVENTS
    if (entry.liveEvents.length > MAX_LIVE_EVENTS) {
      entry.liveEvents = entry.liveEvents.slice(-MAX_LIVE_EVENTS);
    }
    notifyTask(taskId, 'event', event);
  }
}

/**
 * Append stderr data to a task (for diagnostics).
 *
 * @param {string} taskId
 * @param {string} chunk - stderr chunk
 */
export function pushTaskStderr(taskId, chunk) {
  const entry = taskStore.get(taskId);
  if (entry && entry.status === 'running') {
    entry.stderr += chunk;
    // Keep only last 2KB of stderr
    if (entry.stderr.length > 2048) {
      entry.stderr = entry.stderr.slice(-2048);
    }
  }
}

/**
 * Mark a task as waiting for host admission (not started), or clear the mark when it starts.
 *
 * @param {string} taskId
 * @param {{reason: string, message: string}|null} refusal
 */
export function setTaskWaiting(taskId, refusal) {
  const entry = taskStore.get(taskId);
  if (!entry) return;
  entry.waitingFor = refusal ? {
    reason: refusal.reason,
    message: refusal.message,
    since: entry.waitingFor?.since ?? Date.now(),
  } : null;
}

/**
 * Associate a PID with a task (called after spawn).
 *
 * @param {string} taskId
 * @param {number} pid
 */
export function setTaskPid(taskId, pid) {
  const entry = taskStore.get(taskId);
  if (entry) {
    entry.pid = pid;
    ledgerRedeem(entry, taskId, pid);
    getBoardStore(entry.cwd).updateNodeStatus(taskId, { status: 'running', startedAt: new Date().toISOString() });
    notifyTask(taskId, 'pid', { pid, meta: getTaskMeta(taskId) });
  }
}

/**
 * Record the native session id a running task was launched with, so a caller can resume it if the run dies
 * before it reports one.
 *
 * @param {string} taskId
 * @param {string} sessionId
 */
export function setTaskSessionId(taskId, sessionId) {
  const entry = taskStore.get(taskId);
  if (entry && entry.status === 'running' && entry.reportedSessionId !== sessionId) {
    entry.sessionId = sessionId;
    entry.reportedSessionId = sessionId;
    notifyTask(taskId, 'session', { sessionId, meta: getTaskMeta(taskId) });
  }
}

/**
 * Add a finished consultation's usage to its initiator's task, as a share apart from the initiator's own
 * tokens (no double counting). The cost stays unknown (null) once one consultation reported none.
 *
 * @param {string} parentId
 * @param {string} consultTaskId
 * @param {object|null|undefined} stats the consultation run's stats
 */
export function recordConsultation(parentId, consultTaskId, stats) {
  const entry = taskStore.get(parentId);
  if (!entry) return;
  const previous = entry.consultations ?? { count: 0, tokens: 0, costUsd: 0, taskIds: [] };
  const tokens = Number(stats?.tokens?.total ?? stats?.total_tokens);
  const cost = stats?.cost ?? null;
  entry.consultations = {
    count: previous.count + 1,
    tokens: previous.tokens + (Number.isFinite(tokens) && tokens > 0 ? tokens : 0),
    costUsd: previous.costUsd === null || cost === null || !Number.isFinite(Number(cost))
      ? null
      : previous.costUsd + Number(cost),
    taskIds: [...previous.taskIds, consultTaskId],
  };
  if (entry.result?.stats) entry.result.stats.consultations = entry.consultations;
}

// `apiKeySource: none` alone also fits a cloud provider or a bearer token. Only a subscription has these windows.
const PLAN_WINDOWS = Object.freeze([
  'five_hour',
  'seven_day',
  'seven_day_opus',
  'seven_day_sonnet',
]);

// Use the attempt that produced the result, including a provider fallback or late settlement.
function recordResult(entry, result) {
  entry.result = result;
  if (!entry.routing) return;
  let { billing, observed } = result?.stats ?? {};
  if (observed?.apiKeySource) {
    let { rateLimit } = observed;
    let onPlan = PLAN_WINDOWS.includes(rateLimit?.rateLimitType) && !rateLimit.isUsingOverage;
    billing = observed.apiKeySource !== 'none' ? 'api' : onPlan ? 'subscription' : 'unknown';
  }
  if (billing !== 'subscription' && billing !== 'api') billing = 'unknown';
  entry.routing = { ...entry.routing, billing };
}

/**
 * Mark a task as completed with result.
 *
 * @param {string} taskId
 * @param {object} result
 */
export function completeTask(taskId, result) {
  let entry = taskStore.get(taskId);
  // Its process ended because of the stop.
  if (entry?.status === 'cancelled') return;
  if (entry && result?.outcome) {
    if (entry.status !== 'running') return;
    if (result.softTimeout) {
      recordResult(entry, result);
      pushTaskEvent(taskId, { type: 'runner_warning', content: 'Still waiting for the CLI to finish.' });
      return;
    }
    if (isFailedRunResult(result)) return failTask(taskId, resultFailureReason(result), result);
  }
  if (entry) {
    entry.status = 'done';
    recordResult(entry, result);
    entry.completedAt = Date.now();
    entry.pid = result?.softTimeout ? entry.pid : null;
    noteSlotRelease(taskId, entry);
    if (result?.sessionId) entry.sessionId = result.sessionId;
    if (entry.consultations && result?.stats) result.stats.consultations = entry.consultations;

    const cost = result?.stats?.cost;
    const tokens = result?.stats?.tokens?.total || result?.stats?.total_tokens;
    getBoardStore(entry.cwd).updateNodeStatus(taskId, { status: 'done', completedAt: new Date().toISOString(), cost, tokens });
    persistEntry(taskId, entry);

    notifyTask(taskId, 'done', { ...result, meta: getTaskMeta(taskId) });
  }
}

/**
 * Update a task that already resolved via soft timeout with final complete data.
 * Only replaces the provisional result of the same live task.
 *
 * @param {string} taskId
 * @param {object} result - Full result from process completion
 */
export function updateTaskResult(taskId, result) {
  const entry = taskStore.get(taskId);
  if (!entry) {
    console.error(`[agent-pool] Late task result dropped because task was already cleaned up: ${taskId}`);
    return;
  }

  if (entry.result?.softTimeout && ['running', 'done'].includes(entry.status)) entry.onLateResult?.(result);
  if (entry.status === 'running' && entry.result?.softTimeout && entry.result.outcome) {
    completeTask(taskId, result);
    return;
  }
  if (entry.status === 'done' && entry.result?.softTimeout) {
    // finish_task takes the pid of the process it stops: that task stays done.
    if (entry.pid && isFailedRunResult(result)) return failTask(taskId, resultFailureReason(result), result);
    recordResult(entry, result);
    entry.completedAt = Date.now();
    entry.pid = null;
    if (result?.sessionId) entry.sessionId = result.sessionId;

    const cost = result?.stats?.cost;
    const tokens = result?.stats?.tokens?.total || result?.stats?.total_tokens;
    getBoardStore(entry.cwd).updateNodeStatus(taskId, { status: 'done', completedAt: new Date().toISOString(), cost, tokens });
    persistEntry(taskId, entry);

    notifyTask(taskId, 'done', { ...result, meta: getTaskMeta(taskId) });
  }
}

// The slot release is observed after the task's record is written; its time is added to that record.
function noteSlotRelease(taskId, entry) {
  ledgerRelease(entry).then((released) => {
    if (!released?.releasedAt) return;
    try {
      recordSlotRelease(taskId, released.releasedAt);
    } catch (error) {
      console.error(`[agent-pool] Could not record the slot release of ${taskId}: ${error.message}`);
    }
  });
}

// The result is on disk before the caller is notified (persist, then notify).
function persistEntry(taskId, entry) {
  try {
    persistTaskResult({
      taskId,
      status: entry.status,
      result: entry.result ?? null,
      error: entry.error ?? null,
      completedAt: entry.completedAt,
    });
  } catch (error) {
    console.error(`[agent-pool] Could not persist the result of ${taskId}: ${error.message}`);
  }
}

/**
 * Mark a task as failed with error.
 *
 * @param {string} taskId
 * @param {string} errorMessage
 * @param {object|null} [result] - Structured failed provider result for diagnostics
 */
export function failTask(taskId, errorMessage, result = null) {
  let entry = taskStore.get(taskId);
  if (entry) {
    if (entry.status === 'cancelled' || (result?.outcome && entry.status !== 'running')) return;
    if (result?.outcome?.workflowResult) {
      result = { ...result, outcome: { ...result.outcome, workflowResult: null } };
    }
    entry.status = 'error';
    entry.error = errorMessage;
    recordResult(entry, result);
    entry.completedAt = Date.now();
    entry.pid = null;
    noteSlotRelease(taskId, entry);
    if (result?.sessionId) entry.sessionId = result.sessionId;

    getBoardStore(entry.cwd).updateNodeStatus(taskId, { status: 'error', completedAt: new Date().toISOString() });
    persistEntry(taskId, entry);

    notifyTask(taskId, 'error', { error: errorMessage, result, meta: getTaskMeta(taskId) });
  }
}

/**
 * Get task entry from store.
 *
 * @param {string} taskId
 * @returns {object|undefined}
 */
export function getTask(taskId) {
  return taskStore.get(taskId);
}

/**
 * Remove task from store.
 *
 * @param {string} taskId
 */
export function removeTask(taskId) {
  taskStore.delete(taskId);
}

/**
 * Get summary of all active tasks for inclusion in tool responses.
 *
 * @returns {string|null} Formatted active tasks string, or null if none
 */
export function getActiveTasks() {
  const active = [...taskStore.entries()]
    .filter(([, entry]) => entry.status === 'running')
    .map(([id, entry]) => {
      const elapsed = ((Date.now() - entry.startedAt) / 1000).toFixed(0);
      const pidInfo = entry.pid ? ` pid:${entry.pid}` : '';
      return `- \`${id.substring(0, 8)}\` (${elapsed}s${pidInfo}) ${preview(entry.prompt, 60)}...`;
    });
  if (active.length === 0) return null;
  return `\n\n---\n📋 **Active tasks (${active.length})**:\n${active.join('\n')}`;
}

function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/**
 * Purge completed tasks that were never polled. A soft-timed-out task stays while its worker process lives, since its
 * late result may still arrive; once that process is gone the result will not come, so the task is purged.
 * A task that still runs after its soft timeout is never purged: its outcome arrives when the output streams close.
 * @param {number} [now]
 * @param {(pid: number) => boolean} [isAlive]
 */
export function purgeExpiredTasks(now = Date.now(), isAlive = pidAlive) {
  for (const [taskId, entry] of taskStore) {
    if (entry.status === 'running') continue;
    if (entry.result?.softTimeout && entry.pid) {
      if (isAlive(entry.pid)) continue;
      taskStore.delete(taskId);
      continue;
    }
    if (entry.completedAt && (now - entry.completedAt) > TASK_TTL_MS) {
      taskStore.delete(taskId);
    }
  }
}

setInterval(() => purgeExpiredTasks(), 60_000).unref();

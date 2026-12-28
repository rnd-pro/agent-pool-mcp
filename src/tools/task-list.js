/**
 * Task list views for the list_tasks tool and the active-task summary.
 *
 * @module agent-pool/tools/task-list
 */

import { getSystemLoad, listChildren, listChildrenForTask } from '../runner/process-manager.js';
import { isFailedRunResult } from '../runner/run-result.js';
import { isLaunching } from '../runner/slot-ledger.js';
import { countStartedTasks, taskStore } from './task-store.js';

/**
 * Get all tasks.
 *
 * @returns {Array} Array of task objects
 */
export function listAllTasks() {
  return buildTaskList().tasks;
}

/**
 * Get task list plus tracked process diagnostics for the list_tasks MCP tool.
 *
 * @returns {{tasks: Array, staleProcesses: Array}} Task state and stale tracked processes
 */
export function listTaskState() {
  const taskList = buildTaskList();
  // Started tasks hold an agent process; tasks still waiting for admission do not.
  const runningTaskCount = countStartedTasks();
  const waitingTaskCount = taskList.tasks.filter((task) => task.status === 'running' && task.waitingFor).length;
  const systemLoad = getSystemLoad({
    runningTaskCount,
    launchingTaskCount: countStartedTasks(task => isLaunching(task.startedAt)),
  });
  return {
    ...taskList,
    systemLoad: {
      ...systemLoad,
      capacity: {
        ...(systemLoad.capacity || {}),
        runningTaskCount,
        waitingTaskCount,
        staleProcessCount: taskList.staleProcesses.length,
        trackedChildCount: systemLoad.process?.trackedChildren ?? systemLoad.ours ?? 0,
      },
    },
  };
}

// A reconnect may miss the terminal notification. Only the matching final
// response can carry a decision, even if a stopped task returned valid text.
function recoveryAnswer(id, entry) {
  let { result } = entry;
  let text = result?.response;
  if (entry.status !== 'done' || entry.error || typeof text !== 'string' || text.length > 18000
    || !text.trim().startsWith('RECOVERY_DECISION: ')) return {};
  if ((result.taskId != null && result.taskId !== id) || result.softTimeout
    || ((result.stopped || result.signal) && !result.answeredBeforeStop)
    || result.suspended || result.cancelled || result.timeout || result.error
    || result.deliveryUnknown || result.routeViolation || isFailedRunResult(result)) return {};
  return { recoveryFinal: text.trim() };
}

function buildTaskList() {
  const trackedChildren = listChildren();
  const taskIds = new Set(taskStore.keys());

  const tasks = [...taskStore.entries()].map(([id, entry]) => {
    const children = listChildrenForTask(id);
    return {
      id,
      status: entry.status,
      prompt: entry.prompt,
      pid: entry.pid,
      chatId: entry.chatId,
      parentId: entry.parentId,
      agentSlug: entry.agentSlug,
      startedAt: entry.startedAt,
      completedAt: entry.completedAt,
      elapsedMs: (entry.completedAt ?? Date.now()) - entry.startedAt,
      eventCount: entry.liveEvents?.length ?? 0,
      lastEventAt: entry.lastEventAt,
      softTimeout: entry.result?.softTimeout === true,
      runner: entry.runner,
      skill: entry.skill,
      model: entry.model,
      provider: entry.provider,
      routing: entry.routing ?? null,
      promptSha256: entry.promptSha256,
      promptBytes: entry.promptBytes,
      modelSha256: entry.modelSha256,
      resourceConfigSha256: entry.resourceConfigSha256,
      sessionId: entry.sessionId ?? entry.result?.sessionId,
      ...(entry.result?.resumeFailure ? { resumeFailure: entry.result.resumeFailure } : {}),
      ...(entry.result?.sessionChange ? { sessionChange: entry.result.sessionChange } : {}),
      ...(entry.result?.providerLimit ? { providerLimit: entry.result.providerLimit } : {}),
      ...recoveryAnswer(id, entry),
      resourceGroup: entry.resourceGroup,
      waitingFor: entry.waitingFor ?? null,
      error: entry.error,
      stopped: entry.result?.stopped ?? null,
      trackedChildren: children.map((c) => ({
        pid: c.pid,
        startTime: c.startTime,
        label: c.label,
        elapsedMs: Date.now() - c.startTime,
      })),
    };
  });

  const staleProcesses = trackedChildren
    .filter((c) => !taskIds.has(c.taskId))
    .map((c) => ({
      pid: c.pid,
      taskId: c.taskId,
      startTime: c.startTime,
      label: c.label,
      elapsedMs: Date.now() - c.startTime,
    }));

  return { tasks, staleProcesses };
}

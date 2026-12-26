/**
 * Cancel a running task and finish a task lifecycle together with its tracked child processes.
 *
 * @module agent-pool/tools/task-finish
 */

import { killChildrenForTask, killGroup } from '../runner/process-manager.js';
import { removeTaskResult } from '../runner/result-store.js';
import { getBoardStore } from './board-store.js';
import { taskStore, notifyTask, getTaskMeta } from './task-store.js';
import { noteSlotRelease, persistEntry } from './task-ledger.js';

// Persisted before anyone is notified, so a stopped task is not taken for a lost one after a restart.
function recordStopped(taskId, entry, tool) {
  let answers = entry.liveEvents.filter(event =>
    event.type === 'message' && event.role === 'assistant' && !event.parent_tool_use_id);
  entry.result = {
    sessionId: entry.sessionId,
    response: answers.map(event => event.content ?? event.text ?? '').join('\n'),
    stats: entry.result?.stats ?? null,
    errors: [],
    exitCode: null,
    // Nothing is known about the end of the processes yet: task-stop.js adds the proof.
    stop: {
      ended: false,
      reason: 'not_confirmed',
      processes: [],
    },
  };
  persistEntry(taskId, { ...entry, error: `The task was stopped on request (${tool}).` });
  noteSlotRelease(taskId, entry);
}

/**
 * Cancel a running task — kill its process and mark as cancelled.
 *
 * @param {string} taskId
 * @returns {{content: Array<{type: string, text: string}>, isError?: boolean}}
 */
export function cancelTask(taskId) {
  const entry = taskStore.get(taskId);
  if (!entry) {
    return {
      content: [{ type: 'text', text: `❌ Task not found: \`${taskId}\`` }],
      isError: true,
    };
  }

  if (entry.status !== 'running') {
    return {
      content: [{ type: 'text', text: `⚠️ Task \`${taskId.substring(0, 8)}\` is already ${entry.status}, cannot cancel.` }],
    };
  }

  const elapsed = ((Date.now() - entry.startedAt) / 1000).toFixed(0);
  let killed = false;
  if (entry.pid) {
    killed = killGroup(entry.pid);
  }
  // Kill every child tracked for this task, not only the recorded pid, so a
  // cancelled task cannot leave helper processes behind.
  const extraKilled = killChildrenForTask(taskId);
  killed = killed || extraKilled.killed > 0;

  // Recursively cancel all child tasks
  for (const [childTaskId, childEntry] of taskStore.entries()) {
    if (childEntry.parentId === taskId && childEntry.status === 'running') {
      cancelTask(childTaskId);
    }
  }
  entry.status = 'cancelled';
  entry.completedAt = Date.now();
  entry.pid = null;
  recordStopped(taskId, entry, 'cancel_task');

  getBoardStore(entry.cwd).updateNodeStatus(taskId, { status: 'cancelled', completedAt: new Date().toISOString() });

  notifyTask(taskId, 'cancelled', { meta: getTaskMeta(taskId) });

  return {
    content: [{
      type: 'text',
      text: `🛑 Task \`${taskId.substring(0, 8)}\` cancelled after ${elapsed}s.${killed ? ' Process killed.' : ''}`,
    }],
  };
}

/**
 * Finish a task lifecycle and clean up any tracked child processes.
 *
 * Running tasks are cancelled by default because closing a running task without
 * stopping its process leaves the agent pool in an ambiguous state.
 *
 * @param {string} taskId
 * @param {object} [options]
 * @returns {{content: Array<{type: string, text: string}>, isError?: boolean}}
 */
export function finishTask(taskId, options = {}) {
  const killProcess = options.kill_process !== false;
  const recursive = options.recursive !== false;
  const removeFromMemory = options.remove_from_memory === true;
  const seen = new Set();
  const summary = [];
  let totalAttempted = 0;
  let totalKilled = 0;
  let totalRemoved = 0;

  function finishOne(currentTaskId) {
    if (seen.has(currentTaskId)) return;
    seen.add(currentTaskId);

    const entry = taskStore.get(currentTaskId);
    if (!entry) {
      if (killProcess) {
        const orphaned = killChildrenForTask(currentTaskId);
        totalAttempted += orphaned.attempted;
        totalKilled += orphaned.killed;
        if (orphaned.attempted > 0) {
          summary.push(`- \`${currentTaskId.substring(0, 8)}\`: cleaned ${orphaned.attempted} orphaned tracked process(es)`);
        }
      }
      return;
    }

    if (recursive) {
      for (const [childTaskId, childEntry] of [...taskStore.entries()]) {
        if (childEntry.parentId === currentTaskId) finishOne(childTaskId);
      }
    }

    const previousStatus = entry.status;
    let attempted = 0;
    let killed = 0;

    if (entry.pid && killProcess) {
      attempted++;
      if (killGroup(entry.pid)) killed++;
    }

    if (killProcess) {
      const tracked = killChildrenForTask(currentTaskId);
      attempted += tracked.attempted;
      killed += tracked.killed;
    }

    if (previousStatus === 'running') {
      if (!killProcess) {
        summary.push(`- \`${currentTaskId.substring(0, 8)}\`: still running; pass kill_process=true to finish it`);
        return;
      }

      totalAttempted += attempted;
      totalKilled += killed;
      entry.pid = null;
      entry.status = 'cancelled';
      entry.completedAt = Date.now();
      recordStopped(currentTaskId, entry, 'finish_task');
      getBoardStore(entry.cwd).updateNodeStatus(currentTaskId, { status: 'cancelled', completedAt: new Date().toISOString() });
      notifyTask(currentTaskId, 'cancelled', { meta: getTaskMeta(currentTaskId) });
      summary.push(`- \`${currentTaskId.substring(0, 8)}\`: running -> cancelled, process attempts=${attempted}, killed=${killed}`);
    } else {
      totalAttempted += attempted;
      totalKilled += killed;
      entry.pid = null;
      summary.push(`- \`${currentTaskId.substring(0, 8)}\`: already ${previousStatus}, stale process attempts=${attempted}, killed=${killed}`);
    }

    if (removeFromMemory) {
      taskStore.delete(currentTaskId);
      removeTaskResult(currentTaskId);
      totalRemoved++;
    }
  }

  finishOne(taskId);

  if (summary.length === 0) {
    return {
      content: [{ type: 'text', text: `❌ Task not found and no tracked processes matched: \`${taskId}\`` }],
      isError: true,
    };
  }

  return {
    content: [{
      type: 'text',
      text: [
        `✅ Finish task cleanup complete for \`${taskId.substring(0, 8)}\`.`,
        `Processes: attempted=${totalAttempted}, killed=${totalKilled}. Removed from memory=${totalRemoved}.`,
        ...summary,
      ].join('\n'),
    }],
  };
}

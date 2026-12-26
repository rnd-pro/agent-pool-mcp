/**
 * Stop a task and prove the end: the process identities are read before the stop, and the stop is confirmed
 * only when every recorded process and its group are gone within a bounded wait.
 *
 * @module agent-pool/tools/task-stop
 */

import { listChildrenForTask } from '../runner/process-manager.js';
import { latestStop, recordStopProof } from '../runner/result-store.js';
import {
  groupAlive,
  processEnd,
  processExists,
  readProcessIdentity,
  readProcessTable,
} from '../operations/process-identity.js';
import { taskStore } from './task-store.js';

const PROOF_TIMEOUT_MS = 3000;
const PROOF_POLL_MS = 100;
/** @type {Map<string, Array<{pid: number, identity: object|null, exists: boolean}>>} */
const unprovenTargets = new Map();

/**
 * Every task under this one, itself included.
 * @param {string} taskId
 * @returns {string[]}
 */
function taskTree(taskId) {
  let ids = [taskId];
  for (let id of ids) {
    for (let [childId, childEntry] of taskStore.entries()) {
      if (childEntry.parentId === id && !ids.includes(childId)) ids.push(childId);
    }
  }
  return ids;
}

/**
 * The processes that belong to a task tree, read before the stop with their start identity.
 * @param {string} taskId
 * @param {{readIdentity?: typeof readProcessIdentity}} [options]
 * @returns {{found: boolean, running: boolean, targets: Array<{pid: number, identity: object|null, exists: boolean}>, byTask?: Map<string, object[]>}}
 */
export function snapshotStopTargets(taskId, { readIdentity = readProcessIdentity } = {}) {
  let entry = taskStore.get(taskId);
  if (!entry) return { found: false, running: false, targets: [] };
  let byTask = new Map();
  for (let id of taskTree(taskId)) {
    let pids = new Set(listChildrenForTask(id).map(child => child.pid));
    let pid = taskStore.get(id)?.pid;
    if (pid) pids.add(pid);
    let known = unprovenTargets.get(id) ?? [];
    let targets = [...pids].filter(pid => !known.some(item => item.pid === pid)).map(pid => {
      let identity = readIdentity(pid);
      return { pid, identity, exists: identity !== null || processExists(pid) };
    });
    byTask.set(id, [...known, ...targets]);
  }
  return { found: true, running: entry.status === 'running', targets: [...byTask.values()].flat(), byTask };
}

/**
 * Wait, bounded, until every target has ended. A task that was found but has no recorded process is not proven
 * stopped while it still runs; a task that is not in memory is never proven.
 * @param {{found: boolean, running: boolean, targets: Array<object>}} snapshot
 * @param {{timeoutMs?: number, pollMs?: number, readTable?: typeof readProcessTable, isGroupAlive?: (pid: number) => boolean, sleep?: (ms: number) => Promise<void>, now?: () => number}} [options]
 * @returns {Promise<{ended: boolean, reason: string|null, processes: Array<{pid: number, state: string, startedAt: number|null}>}>}
 */
export async function proveStop(snapshot, {
  timeoutMs = PROOF_TIMEOUT_MS,
  pollMs = PROOF_POLL_MS,
  readTable = readProcessTable,
  isGroupAlive = groupAlive,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms)),
  now = Date.now,
} = {}) {
  if (!snapshot.found) return { ended: false, reason: 'task_not_found', processes: [] };
  if (snapshot.targets.length === 0) {
    return snapshot.running
      ? { ended: false, reason: 'no_process_recorded', processes: [] }
      : { ended: true, reason: null, processes: [] };
  }
  let deadline = now() + timeoutMs;
  let processes = [];
  for (;;) {
    let table = readTable();
    processes = snapshot.targets.map(target => processEnd(target, table, isGroupAlive));
    if (processes.every(item => item.state === 'ended') || now() >= deadline) break;
    await sleep(pollMs);
  }
  let ended = processes.every(item => item.state === 'ended');
  return { ended, reason: ended ? null : 'process_alive_or_unknown', processes };
}

/**
 * Run an existing stop (cancelTask or finishTask) and attach the proof of the end.
 * @param {string} taskId
 * @param {(taskId: string, options?: object) => {content: Array<{type: string, text: string}>, isError?: boolean}} stop
 * @param {object} [options] arguments of the stop
 * @param {object} [deps] injected for tests
 * @returns {Promise<{content: Array<{type: string, text: string}>, isError?: boolean, structuredContent: {stop: object}}>}
 */
export async function stopTaskWithProof(taskId, stop, options = {}, deps = {}) {
  let snapshot = snapshotStopTargets(taskId, deps);
  let stoppedIds = taskTree(taskId);
  let task = taskStore.get(taskId);
  // Known before the wait: another stop of the tree, at the same time or later, must prove the same processes.
  for (let [id, targets] of snapshot.byTask ?? []) if (targets.length) unprovenTargets.set(id, targets);
  let result = stop(taskId, options);
  let proof = await proveStop(snapshot, deps);
  if (proof.ended) for (let id of stoppedIds) unprovenTargets.delete(id);
  try {
    for (let id of stoppedIds) {
      recordStopProof(id, proof);
      let entry = taskStore.get(id);
      if (entry?.status === 'cancelled' && entry.result) entry.result.stop = latestStop(entry.result.stop, proof);
    }
  } catch (error) {
    console.error(`[agent-pool] Could not record the stop proof of ${taskId}: ${error.message}`);
  }
  if (task?.status === 'cancelled') proof = latestStop(task.result?.stop, proof);
  return { ...result, structuredContent: { stop: proof } };
}

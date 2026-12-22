/**
 * Shared in-memory task map, lifecycle notification hook and task metadata snapshot.
 *
 * @module agent-pool/tools/task-store
 */

/** @type {Map<string, {cwd: string, status: string, prompt: string, approvalMode: string, result: object|null, error: string|null, startedAt: number, completedAt: number|null, pollCount: number, waitHint: string|null, pid: number|null, liveEvents: object[], lastEventAt: number|null, eventSeq?: number}>} */
export const taskStore = new Map();

let notifyCallback = null;

export function preview(value, limit) {
  return typeof value === 'string' ? value.substring(0, limit) : '';
}

/**
 * Set a callback that fires on task lifecycle events (for WebSocket push).
 * @param {(taskId: string, type: string, data?: object) => void} cb
 */
export function setNotifyCallback(cb) {
  notifyCallback = cb;
}

/**
 * @param {string} taskId
 * @param {string} type
 * @param {object} [data]
 */
export function notifyTask(taskId, type, data) {
  if (notifyCallback) notifyCallback(taskId, type, data);
}

/**
 * Build a lightweight metadata snapshot for notification callbacks.
 * The portal uses this to mirror task state into StateGraph.
 *
 * @param {string} taskId
 * @returns {object|null}
 */
export function getTaskMeta(taskId) {
  const entry = taskStore.get(taskId);
  if (!entry) return null;
  return {
    status: entry.status,
    prompt: preview(entry.prompt, 200),
    pid: entry.pid,
    approvalMode: entry.approvalMode,
    startedAt: entry.startedAt,
    completedAt: entry.completedAt,
    error: entry.error,
    eventCount: entry.liveEvents?.length ?? 0,
    lastEventAt: entry.lastEventAt,
    softTimeout: entry.result?.softTimeout === true,
    chatId: entry.chatId,
    parentId: entry.parentId,
    agentSlug: entry.agentSlug,
    resourceGroup: entry.resourceGroup,
    provider: entry.provider,
    model: entry.model,
    routing: entry.routing ?? null,
    promptSha256: entry.promptSha256,
    promptBytes: entry.promptBytes,
    modelSha256: entry.modelSha256,
    resourceConfigSha256: entry.resourceConfigSha256,
    runner: entry.runner,
    skill: entry.skill,
    sessionId: entry.sessionId,
    icon: entry.icon,
    color: entry.color,
    description: entry.description,
  };
}

/**
 * Tasks that hold or will soon hold an agent process: running and not waiting for admission.
 *
 * @param {(entry: object) => boolean} [include]
 * @returns {number}
 */
export function countStartedTasks(include = () => true) {
  let count = 0;
  for (const entry of taskStore.values()) {
    if (entry.status === 'running' && !entry.waitingFor && include(entry)) count += 1;
  }
  return count;
}

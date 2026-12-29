/**
 * Task-level waiting for admission: an accepted task that cannot start yet waits as a durable waiter of
 * the admission queue (runner/admission-queue.js), is marked `waitingFor` in the task store and its
 * events, and starts when admitted. The wait runs no model: it re-checks on a timer, at the end of a
 * known window, and at once when a slot is released in this process.
 *
 * @module agent-pool/tools/task-admission
 */
import { admissionEvents, withdrawWaiter } from '../runner/admission-queue.js';
import { endCapacityWait, guardRecord, phaseCount } from '../runner/capacity-wait.js';
import { ADMISSION_RECHECK_MS, waitForHostAdmission } from '../runner/host-admission.js';
import { isShuttingDown } from '../runner/process-shutdown.js';
import { failTask, getTask, pushTaskEvent, setTaskWaiting } from './results.js';

// Sleep until the delay passes or a slot is released, whichever comes first.
function sleepUntilReleased(ms) {
  return new Promise((resolve) => {
    let timer = setTimeout(done, ms);
    timer.unref?.();
    function done() {
      clearTimeout(timer);
      admissionEvents.off('released', done);
      resolve();
    }
    admissionEvents.once('released', done);
  });
}

/**
 * Start a created task once admitted: resolves true at once when `admission` already admitted, else
 * marks the task waiting (shown in its events and task list) and resolves true when `evaluate()`
 * admits, or false when the task was cancelled while it waited or the refusal is terminal (the task
 * then fails with the refusal's message). Once this process shuts down it never resolves: the waiter and its
 * launch spec stay as they are for the next start (admission-queue.js adoptOrphanWaiters).
 *
 * @param {string} taskId
 * @param {{admitted: boolean, terminal?: boolean, reason?: string, message?: string}} admission the decision taken before the task was created
 * @param {() => Promise<{admitted: boolean, terminal?: boolean, reason?: string, message?: string, retryAfterMs?: number|null}>} evaluate
 * @param {{admissionId?: string, recheckMs?: number}} [options]
 * @returns {Promise<boolean>}
 */
export async function startWhenAdmitted(taskId, admission, evaluate, { admissionId = taskId, recheckMs = ADMISSION_RECHECK_MS } = {}) {
  // The record of the wait goes with the task's events: at its start, at a new reason or limit and at its end.
  let capacityWait = admission.capacityWait ?? null;
  let announceEnd = () => {
    if (!capacityWait) return;
    guardRecord('end note', () => pushTaskEvent(taskId, {
      type: 'message',
      role: 'system',
      content: '[WAIT] Wait ended.',
      capacityWait: endCapacityWait(capacityWait, Date.now()),
    }));
  };
  if (isShuttingDown()) return new Promise(() => {});
  if (admission.admitted) {
    announceEnd();
    return true;
  }
  if (admission.terminal) {
    announceEnd();
    failTask(taskId, admission.message);
    return false;
  }
  let announced = null;
  let announce = (refusal) => {
    let said = `${refusal.reason} ${phaseCount(refusal.capacityWait)}`;
    if (said === announced) return;
    announced = said;
    setTaskWaiting(taskId, refusal);
    pushTaskEvent(taskId, {
      type: 'message',
      role: 'system',
      content: `[WAIT] ${refusal.message}`,
      ...(refusal.capacityWait ? { capacityWait: refusal.capacityWait } : {}),
    });
  };
  announce(admission);
  let waited = await waitForHostAdmission(async () => {
    if (isShuttingDown()) return new Promise(() => {});
    let decision = await evaluate();
    capacityWait = decision.capacityWait ?? capacityWait;
    if (decision.admitted) setTaskWaiting(taskId, null);
    else if (!decision.terminal) announce(decision);
    return decision;
  }, {
    isCancelled: () => getTask(taskId)?.status !== 'running',
    recheckMs,
    sleep: sleepUntilReleased,
  });
  if (isShuttingDown()) return new Promise(() => {});
  announceEnd();
  if (!waited.admitted) await withdrawWaiter(admissionId);
  if (waited.refusal) {
    setTaskWaiting(taskId, null);
    failTask(taskId, waited.refusal.message);
  }
  return waited.admitted;
}

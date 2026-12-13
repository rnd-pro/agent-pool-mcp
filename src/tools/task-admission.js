/**
 * Task-level waiting for admission: an accepted task that cannot start yet waits as a durable waiter of
 * the admission queue (runner/admission-queue.js), is marked `waitingFor` in the task store and its
 * events, and starts when admitted. The wait runs no model: it re-checks on a timer, at the end of a
 * known window, and at once when a slot is released in this process.
 *
 * @module agent-pool/tools/task-admission
 */
import { admissionEvents, withdrawWaiter } from '../runner/admission-queue.js';
import { ADMISSION_RECHECK_MS, waitForHostAdmission } from '../runner/host-admission.js';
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
 * then fails with the refusal's message).
 *
 * @param {string} taskId
 * @param {{admitted: boolean, terminal?: boolean, reason?: string, message?: string}} admission the decision taken before the task was created
 * @param {() => Promise<{admitted: boolean, terminal?: boolean, reason?: string, message?: string, retryAfterMs?: number|null}>} evaluate
 * @param {{admissionId?: string, recheckMs?: number}} [options]
 * @returns {Promise<boolean>}
 */
export async function startWhenAdmitted(taskId, admission, evaluate, { admissionId = taskId, recheckMs = ADMISSION_RECHECK_MS } = {}) {
  if (admission.admitted) return true;
  if (admission.terminal) {
    failTask(taskId, admission.message);
    return false;
  }
  let announced = null;
  let announce = (refusal) => {
    setTaskWaiting(taskId, refusal);
    if (refusal.reason === announced) return;
    announced = refusal.reason;
    pushTaskEvent(taskId, { type: 'message', role: 'system', content: `[WAIT] ${refusal.message}` });
  };
  announce(admission);
  let waited = await waitForHostAdmission(async () => {
    let decision = await evaluate();
    if (decision.admitted) setTaskWaiting(taskId, null);
    return decision;
  }, {
    isCancelled: () => getTask(taskId)?.status !== 'running',
    onWait: announce,
    recheckMs,
    sleep: sleepUntilReleased,
  });
  if (!waited.admitted) await withdrawWaiter(admissionId);
  if (waited.refusal) {
    setTaskWaiting(taskId, null);
    failTask(taskId, waited.refusal.message);
  }
  return waited.admitted;
}

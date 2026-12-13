/**
 * Task-level waiting for host admission: an accepted task that the host cannot start yet waits in
 * the task store (marked `waitingFor`, announced in its events) and starts when admitted.
 *
 * @module agent-pool/tools/task-admission
 */
import { waitForHostAdmission } from '../runner/host-admission.js';
import { failTask, getTask, pushTaskEvent, setTaskWaiting } from './results.js';

/**
 * Start a created task once the host admits it: resolves true at once when `admission` already
 * admitted, else marks the task waiting (shown in its events and task list) and resolves true when
 * `evaluate()` admits, or false when the task was cancelled while it waited or the refusal is terminal
 * (the task then fails with the refusal's message).
 *
 * @param {string} taskId
 * @param {ReturnType<typeof import('../runner/host-admission.js').evaluateHostAdmission>} admission the decision taken before the task was created
 * @param {() => ReturnType<typeof import('../runner/host-admission.js').evaluateHostAdmission>} evaluate
 * @returns {Promise<boolean>}
 */
export async function startWhenAdmitted(taskId, admission, evaluate) {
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
  let waited = await waitForHostAdmission(() => {
    let decision = evaluate();
    // Cleared in the same synchronous step as the decision, so two waiters never both take the last slot.
    if (decision.admitted) setTaskWaiting(taskId, null);
    return decision;
  }, {
    isCancelled: () => getTask(taskId)?.status !== 'running',
    onWait: announce,
  });
  if (waited.refusal) {
    setTaskWaiting(taskId, null);
    failTask(taskId, waited.refusal.message);
  }
  return waited.admitted;
}

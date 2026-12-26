import { updateTaskResult } from '../tools/results.js';
import { reportResumeFailure } from './missing-session.js';

/**
 * Read the end of a run once its process and output have closed. A run whose end cannot be read fails with the reason:
 * an exception in the event handler would end the process of the pool and leave the task running.
 *
 * @param {import('node:child_process').ChildProcess} child
 * @param {{provider: string, taskId?: string|null, sessionId?: string|null, resolve: (result: object) => void}} run
 * @param {(code: number|null, signal: string|null) => void} finish
 */
export function onRunClosed(child, { provider, taskId, sessionId, resolve }, finish) {
  child.on('close', (code, signal) => {
    try {
      finish(code, signal);
    } catch (error) {
      console.error(`[agent-pool] The end of a ${provider} run could not be read: ${error.stack}`);
      let result = reportResumeFailure({
        sessionId: sessionId ?? null,
        response: '',
        stats: null,
        toolCalls: [],
        toolResults: [],
        errors: [`The end of the run could not be read: ${error.message}`],
        exitCode: code,
        totalEvents: 0,
        mayHaveActed: true,
        ...(signal ? { signal } : {}),
      }, provider, sessionId);
      // Each takes the result only if it still waits for one.
      if (taskId) updateTaskResult(taskId, result);
      resolve(result);
    }
  });
}

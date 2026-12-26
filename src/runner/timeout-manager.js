import { hasEnded, killGroup } from './process-manager.js';
import { runCeilingSeconds } from './config.js';

/** How long a stopped process and its group have to end and to print their last output. */
const STOPPED_OUTPUT_MS = 10_000;

/**
 * @typedef {object} RunLimitStop
 * @property {'inactivity'|'ceiling'|'steps'} reason the limit that stopped the run
 * @property {number} [limitSeconds] the time limit that was reached
 * @property {number} [elapsedSeconds] time from the start of the process to the stop at a time limit
 * @property {number} [limitSteps] the step limit that was reached
 */

/**
 * Soft inactivity watchdog and run limit of a process. The soft limit (`timeoutMs`) only returns the partial
 * answer; the run goes on. The run limit stops the process once it has been quiet for the route's hard limit
 * (`hardTimeoutMax`, lowered by the caller, and at most `timeoutMs` times the multiplier), or once it has run
 * for the ceiling (`hardTimeoutMax` times the multiplier). Each output chunk calls `kick`, so a run that still
 * progresses is not stopped before the ceiling. The stop is kept on `stopped` for the run's result.
 *
 * @param {number} timeoutMs
 * @param {function} onSoftTimeout
 * @param {object} config
 * @param {object} child
 * @returns {object|null} watchdog object or null if timeoutMs is 0
 */
export function createProcessWatchdog(timeoutMs, onSoftTimeout, config, child) {
  if (timeoutMs <= 0) return null;

  let stopped = null;
  let startedAt = Date.now();
  let lastOutputAt = startedAt;
  let limitTimer = null;
  let multiplier = config.limits.hardTimeoutMultiplier;
  let inactivityMs = Math.min(timeoutMs * multiplier, config.limits.hardTimeoutMax * 1000);
  let ceilingMs = runCeilingSeconds(config.limits.hardTimeoutMax, config) * 1000;

  // Without this a descendant outside the process group keeps the run, and its slot, open for as long as it lives.
  function closeOutput() {
    child.stdout?.destroy();
    child.stderr?.destroy();
  }

  function stopRun(reason, limitMs, elapsedMs) {
    // It ended by itself; only a descendant still holds its output.
    if (hasEnded(child)) return closeOutput();
    stopped = {
      reason,
      limitSeconds: limitMs / 1000,
      elapsedSeconds: Math.round(elapsedMs / 1000),
    };
    console.error(`[timeout-manager] RUN LIMIT (${reason}): stopping PID ${child.pid} after ${stopped.elapsedSeconds}s`);
    killGroup(child.pid);
    limitTimer = setTimeout(closeOutput, STOPPED_OUTPUT_MS);
  }

  function checkRunLimit() {
    limitTimer = null;
    let now = Date.now();
    let quietMs = now - lastOutputAt;
    let elapsedMs = now - startedAt;
    if (elapsedMs >= ceilingMs) return stopRun('ceiling', ceilingMs, elapsedMs);
    if (quietMs >= inactivityMs) return stopRun('inactivity', inactivityMs, elapsedMs);
    limitTimer = setTimeout(checkRunLimit, Math.min(inactivityMs - quietMs, ceilingMs - elapsedMs));
  }

  let watchdog = {
    timer: null,
    kick() {
      lastOutputAt = Date.now();
      if (this.timer) clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        this.timer = null;
        onSoftTimeout();
      }, timeoutMs);
    },
    stop() {
      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = null;
      }
      if (limitTimer) {
        clearTimeout(limitTimer);
        limitTimer = null;
      }
    },
    get stopped() {
      return stopped;
    },
  };

  watchdog.kick();
  limitTimer = setTimeout(checkRunLimit, Math.min(inactivityMs, ceilingMs));

  return watchdog;
}

/**
 * @param {RunLimitStop} stop
 * @returns {string}
 */
export function describeRunLimit(stop) {
  if (stop.reason === 'steps') return `The run was stopped at its limit of ${stop.limitSteps} steps.`;
  return stop.reason === 'ceiling'
    ? `The run was stopped at its ${stop.limitSeconds}s ceiling after ${stop.elapsedSeconds}s.`
    : `The run was stopped after ${stop.limitSeconds}s without output (${stop.elapsedSeconds}s in total).`;
}

/**
 * How a finished process ended, for its result: its signal, the run limit that stopped it, and whether the pool only
 * cleaned up a process that had given its complete final answer.
 *
 * @param {{stopped: RunLimitStop|null}|null} watchdog
 * @param {string|null} signal
 * @param {boolean} isAnswered the stream ended with the end of an answered turn
 * @param {number|null} [limitSteps] the step limit at which the pool stopped the process
 * @returns {{stopped?: RunLimitStop, signal?: string, answeredBeforeStop?: boolean}}
 */
export function runLimitRecord(watchdog, signal, isAnswered, limitSteps = null) {
  let stopped = limitSteps ? { reason: 'steps', limitSteps } : watchdog?.stopped;
  return {
    ...(stopped ? { stopped } : {}),
    ...(signal ? { signal } : {}),
    ...(isAnswered && stopped ? { answeredBeforeStop: true } : {}),
  };
}

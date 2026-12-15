import { killGroup } from './process-manager.js';
import { runCeilingSeconds } from './config.js';

/**
 * @typedef {object} RunLimitStop
 * @property {'inactivity'|'ceiling'} reason the limit that stopped the run
 * @property {number} limitSeconds the limit that was reached
 * @property {number} elapsedSeconds time from the start of the process to the stop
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

  function stopRun(reason, limitMs, elapsedMs) {
    stopped = {
      reason,
      limitSeconds: limitMs / 1000,
      elapsedSeconds: Math.round(elapsedMs / 1000),
    };
    if (child.exitCode === null) {
      console.error(`[timeout-manager] RUN LIMIT (${reason}): stopping PID ${child.pid} after ${stopped.elapsedSeconds}s`);
      killGroup(child.pid);
    }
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
  return stop.reason === 'ceiling'
    ? `The run was stopped at its ${stop.limitSeconds}s ceiling after ${stop.elapsedSeconds}s.`
    : `The run was stopped after ${stop.limitSeconds}s without output (${stop.elapsedSeconds}s in total).`;
}

/**
 * The run limit stop of a finished process, for its result; empty when the process was not stopped by the limit.
 *
 * @param {{stopped: RunLimitStop|null}|null} watchdog
 * @returns {{stopped?: RunLimitStop}}
 */
export function runLimitRecord(watchdog) {
  return watchdog?.stopped ? { stopped: watchdog.stopped } : {};
}

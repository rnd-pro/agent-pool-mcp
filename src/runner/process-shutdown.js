import { AsyncLocalStorage } from 'node:async_hooks';

/** @type {Map<number, {taskId: string, startTime: number, label: string}>} */
const children = new Map();
const pendingEscalations = new Set();
let shutdownEscalations;
let shutdownFailures;
const DEFAULT_KILL_GRACE_MS = 500;

/**
 * @param {number} pid
 * @param {string} taskId
 * @param {string} [label]
 */
export function trackChild(pid, taskId, label = '') {
  children.set(pid, {
    taskId,
    startTime: Date.now(),
    label,
  });
  // A launch that was under way when the shutdown began must not outlive this process.
  if (isShuttingDown()) killGroup(pid);
}

/** @returns {boolean} whether nothing may start here any more */
export function isShuttingDown() {
  return Boolean(shutdownPromise);
}

/**
 * @param {number} pid
 * @returns {boolean}
 */
export function killGroup(pid) {
  return signalGroup(pid, shutdownFailures);
}

function signalGroup(pid, failures) {
  if (!Number.isInteger(pid) || pid <= 0) {
    children.delete(pid);
    failures?.push(new Error('Cannot terminate an invalid worker PID.'));
    return false;
  }
  try {
    process.kill(-pid, 'SIGTERM');
    children.delete(pid);
    scheduleKillEscalation(pid);
    return true;
  } catch (err) {
    if (err.code === 'ESRCH') {
      children.delete(pid);
      return false;
    }
    try {
      process.kill(pid, 'SIGTERM');
      children.delete(pid);
      scheduleKillEscalation(pid, false, err);
      return true;
    } catch (error) {
      failures?.push(err);
      if (error.code !== 'ESRCH') failures?.push(error);
      children.delete(pid);
      return false;
    }
  }
}

function scheduleKillEscalation(pid, group = true, failure) {
  let escalation = {
    failure,
  };
  escalation.done = new Promise((resolve) => {
    escalation.timer = setTimeout(() => {
      try {
        process.kill(group ? -pid : pid, 0);
      } catch (error) {
        pendingEscalations.delete(escalation);
        resolve(error.code === 'ESRCH' ? undefined : error);
        return;
      }
      try {
        process.kill(group ? -pid : pid, 'SIGKILL');
      } catch (error) {
        pendingEscalations.delete(escalation);
        resolve(error.code === 'ESRCH' ? undefined : error);
        return;
      }
      pendingEscalations.delete(escalation);
      resolve();
    }, DEFAULT_KILL_GRACE_MS);
    escalation.timer.unref?.();
  });
  pendingEscalations.add(escalation);
  if (shutdownEscalations) {
    shutdownEscalations.add(escalation);
    escalation.timer.ref?.();
  }
}

/** @param {number} pid */
export function untrackChild(pid) {
  children.delete(pid);
}

/** @returns {number} */
export function killAll() {
  let killed = 0;
  for (const pid of children.keys()) {
    if (killGroup(pid)) killed++;
  }
  return killed;
}

/**
 * @param {string} taskId
 * @returns {{attempted: number, killed: number}}
 */
export function killChildrenForTask(taskId) {
  let attempted = 0;
  let killed = 0;
  for (const [
    pid,
    info,
  ] of [...children.entries()]) {
    if (info.taskId !== taskId) continue;
    attempted++;
    if (killGroup(pid)) killed++;
  }
  return {
    attempted,
    killed,
  };
}

/**
 * @param {string} taskId
 * @returns {Array<{pid: number, taskId: string, startTime: number, label: string}>}
 */
export function listChildrenForTask(taskId) {
  return listChildren().filter((child) => child.taskId === taskId);
}

/** @returns {Array<{pid: number, taskId: string, startTime: number, label: string}>} */
export function listChildren() {
  return [...children.entries()].map(([
    pid,
    info,
  ]) => ({
    pid,
    ...info,
  }));
}

/** @type {Array<(signal: string) => unknown>} */
const shutdownHooks = [];
let shutdownHookContext = new AsyncLocalStorage();
let embeddedShutdown = false;
let embeddedShutdownObserved = false;
let shutdownPromise;
let standaloneShutdown;

/**
 * @param {(signal: string) => unknown} hook
 */
export function addShutdownHook(hook) {
  shutdownHooks.push(hook);
}

/** @returns {void} */
export function enableEmbeddedShutdown() {
  if (shutdownPromise) throw new Error('Cannot enable embedded shutdown after shutdown started.');
  embeddedShutdown = true;
}

/**
 * @param {string} signal
 * @returns {Promise<void>}
 */
export function shutdownPool(signal) {
  if (shutdownHookContext.getStore()?.active) return Promise.resolve();
  if (!shutdownPromise) {
    shutdownEscalations = new Set(pendingEscalations);
    shutdownFailures = [];
    shutdownPromise = Promise.resolve().then(async () => {
      let failures = shutdownFailures;
      let drainChildren = () => {
        for (let pid of children.keys()) {
          signalGroup(pid, failures);
        }
      };
      drainChildren();
      for (let escalation of shutdownEscalations) escalation.timer.ref?.();
      for (let hook of shutdownHooks) {
        let context = {
          active: true,
        };
        try {
          if (await shutdownHookContext.run(context, () => hook(signal)) === false) {
            failures.push(new Error('Agent Pool shutdown hook reported failure.'));
          }
        } catch (error) {
          failures.push(error);
        } finally {
          context.active = false;
        }
      }
      drainChildren();
      for (let escalation of shutdownEscalations) {
        escalation.timer.ref?.();
        let result = await escalation.done;
        if (escalation.failure) failures.push(escalation.failure);
        if (result) failures.push(result);
        drainChildren();
      }
      shutdownEscalations = undefined;
      shutdownFailures = undefined;
      if (failures.length) throw new AggregateError(failures, 'Agent Pool shutdown failed.');
    });
  }
  return shutdownPromise;
}

/**
 * @param {string} signal
 * @returns {void}
 */
export function requestPoolShutdown(signal) {
  if (embeddedShutdown) {
    if (!embeddedShutdownObserved) {
      embeddedShutdownObserved = true;
      (shutdownPromise ?? shutdownPool(signal)).catch(() => {
        console.error('[agent-pool] Embedded shutdown failed. Check worker cleanup before exiting.');
      });
    }
    return;
  }
  if (!standaloneShutdown) {
    // The client can be gone: a write to its closed pipes must not end the process before its workers.
    for (let stream of [
      process.stdout,
      process.stderr,
    ]) stream.on('error', () => {});
    standaloneShutdown = (shutdownPromise ?? shutdownPool(signal)).then(
      () => process.exit(0),
      () => {
        console.error('[agent-pool] Shutdown failed. Check worker cleanup before restarting.');
        process.exit(1);
      },
    );
  }
}

process.on('SIGTERM', () => requestPoolShutdown('SIGTERM'));
process.on('SIGINT', () => requestPoolShutdown('SIGINT'));

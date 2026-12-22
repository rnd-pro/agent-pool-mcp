/**
 * Process Manager — tracks spawned Antigravity CLI processes and ensures cleanup.
 *
 * Fixes zombie process bug: spawns with detached=true, kills with
 * process.kill(-pid) to terminate the entire process group.
 *
 * @module agent-pool/runner/process-manager
 */

import { execFileSync, execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';

import { createSafeJsonFile } from '../isolation/safe-json-file.js';
import { getPortalStatePath } from '../runtime/paths.js';
import { parseDarwinVmStatAvailableBytes, readHostSignals } from '../operations/host-signals.js';
import { memoryConstraint } from '../operations/lease-scheduler.js';
import { agentAdmissionMode, readHostResourcesPolicy } from '../operations/profiles.js';

export { parseDarwinVmStatAvailableBytes };

/** @type {Map<number, {taskId: string, startTime: number, label: string}>} */
const children = new Map();
const DEFAULT_KILL_GRACE_MS = 500;
const MIB = 1024 * 1024;
const DEFAULT_ESTIMATED_TASK_MEMORY_BYTES = 512 * MIB;
const DEFAULT_MEMORY_RESERVE_BYTES = 512 * MIB;
/** 1-minute load per CPU from which new tasks are throttled, and from which none start. */
export const BUSY_LOAD_RATIO = 1;
export const CONSTRAINED_LOAD_RATIO = 1.5;

/**
 * Register a spawned child process for tracking.
 *
 * @param {number} pid - Child process PID
 * @param {string} taskId - Associated task ID
 * @param {string} [label] - Human-readable label
 */
export function trackChild(pid, taskId, label = '') {
  children.set(pid, { taskId, startTime: Date.now(), label });
}

/**
 * Kill an entire process group by PID.
 * Uses negative PID to kill the process group (only works with detached processes).
 *
 * @param {number} pid - Process PID
 * @returns {boolean} Whether kill signal was sent
 */
export function killGroup(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(-pid, 'SIGTERM');
    children.delete(pid);
    scheduleKillEscalation(pid);
    return true;
  } catch (err) {
    // ESRCH = process not found (already dead)
    if (err.code === 'ESRCH') {
      children.delete(pid);
      return false;
    }
    // EPERM = no permission — try simple kill
    try {
      process.kill(pid, 'SIGTERM');
      children.delete(pid);
      scheduleKillEscalation(pid, false);
      return true;
    } catch {
      children.delete(pid);
      return false;
    }
  }
}

function scheduleKillEscalation(pid, group = true) {
  let timer = setTimeout(() => {
    try {
      process.kill(group ? -pid : pid, 0);
    } catch {
      return;
    }

    try {
      process.kill(group ? -pid : pid, 'SIGKILL');
    } catch {
      // Process already exited or cannot be killed; cleanup remains best effort.
    }
  }, DEFAULT_KILL_GRACE_MS);
  timer.unref?.();
}

/**
 * Untrack a child process (called on normal exit).
 *
 * @param {number} pid
 */
export function untrackChild(pid) {
  children.delete(pid);
}

/**
 * Kill all tracked child processes.
 * Called on SIGTERM/SIGINT for graceful shutdown.
 *
 * @returns {number} Number of processes killed
 */
export function killAll() {
  let killed = 0;
  for (const pid of children.keys()) {
    if (killGroup(pid)) killed++;
  }
  return killed;
}

/**
 * Kill all tracked child processes for a specific task.
 *
 * @param {string} taskId
 * @returns {{attempted: number, killed: number}}
 */
export function killChildrenForTask(taskId) {
  let attempted = 0;
  let killed = 0;
  for (const [pid, info] of [...children.entries()]) {
    if (info.taskId !== taskId) continue;
    attempted++;
    if (killGroup(pid)) killed++;
  }
  return { attempted, killed };
}

/**
 * List tracked child processes for a specific task.
 *
 * @param {string} taskId
 * @returns {Array<{pid: number, taskId: string, startTime: number, label: string}>}
 */
export function listChildrenForTask(taskId) {
  return listChildren().filter((child) => child.taskId === taskId);
}

/**
 * Get list of currently tracked processes.
 *
 * @returns {Array<{pid: number, taskId: string, startTime: number, label: string}>}
 */
export function listChildren() {
  return [...children.entries()].map(([pid, info]) => ({ pid, ...info }));
}

/** Shells and process finders whose command line merely mentions the agent path. */
const NOT_AN_AGENT = new Set(['sh', 'bash', 'zsh', 'dash', 'fish', 'pgrep', 'pkill', 'ps', 'grep', 'which']);

/**
 * Counts agent processes in a `ps -axo pid=,args=` table: lines whose program
 * (argv[0]) is the agent binary, or a script interpreter running it as argv[1].
 * A `sh -c "pgrep -f <path>"` wrapper or a grep for the path is not an agent.
 *
 * @param {string} table
 * @param {string} agentPath absolute path of the agent binary
 * @param {{exclude?: number[]}} [options] pids never counted
 * @returns {number}
 */
export function countAgentProcesses(table, agentPath, { exclude = [] } = {}) {
  const name = agentPath.split('/').pop();
  const isAgent = (token) => token === agentPath || token === name || token?.endsWith(`/${name}`);
  let count = 0;
  for (const line of table.split('\n')) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line);
    if (!match || exclude.includes(Number(match[1]))) continue;
    const [program, first] = match[2].trim().split(/\s+/);
    const programName = program.split('/').pop();
    if (NOT_AN_AGENT.has(programName)) continue;
    if (isAgent(program) || (/^(node|bun|deno|python3?)$/.test(programName) && isAgent(first))) count += 1;
  }
  return count;
}

/**
 * Get system-wide Antigravity process load.
 * Counts all `agy` processes on the system, separating ours from external.
 * The agent limit follows the agent admission mode (profiles.js agentAdmissionMode): `cpu` (default,
 * unchanged) or `memory`, enabled only by the policy flag or AGENT_POOL_AGENT_ADMISSION=memory.
 *
 * @param {object} [options]
 * @param {number} [options.runningTaskCount]
 * @param {boolean} [options.scanAgents]
 * @param {'cpu'|'memory'} [options.agentAdmission]
 * @param {ReturnType<typeof readHostSignals>} [options.signals] reuse an existing host snapshot
 * @param {() => ReturnType<typeof readHostSignals>} [options.readSignals]
 * @returns {{total: number, ours: number, external: number, warning: string|null, cpu: object, memory: object, capacity: object}}
 */
export function getSystemLoad(options = {}) {
  let total = 0;
  let notOurs = 0;
  try {
    // scanAgents: false skips the process-table scan (admission checks only need CPU and memory).
    const antigravityPath = options.scanAgents === false
      ? ''
      : execSync('which agy 2>/dev/null || true', { encoding: 'utf-8' }).trim();
    if (antigravityPath) {
      const table = execFileSync('ps', ['-axo', 'pid=,args='], { encoding: 'utf-8' });
      total = countAgentProcesses(table, antigravityPath, { exclude: [process.pid] });
      notOurs = countAgentProcesses(table, antigravityPath, { exclude: [process.pid, ...children.keys()] });
    }
  } catch {
    // ps not available or failed
  }

  const ours = children.size;
  const external = notOurs;
  let signals = options.signals;
  let cpuCount = signals?.cpu.count ?? (os.cpus().length || 1);
  let loadAverage = os.loadavg();
  let load1m = signals?.cpu.load1m.value ?? loadAverage[0];
  let loadRatio1m = load1m / cpuCount;
  let totalMb = signals?.memory.totalMb.value;
  let availableMb = signals?.memory.availableMb.value;
  let totalMemoryBytes = totalMb == null ? os.totalmem() : totalMb * MIB;
  let freeMemoryBytes = os.freemem();
  let availableMemoryBytes = availableMb == null
    ? getAvailableMemoryBytes(totalMemoryBytes, freeMemoryBytes)
    : availableMb * MIB;
  const usedMemoryRatio = totalMemoryBytes > 0
    ? (totalMemoryBytes - availableMemoryBytes) / totalMemoryBytes
    : null;
  const estimatedNewTaskBytes = positiveIntegerEnv(
    'AGENT_POOL_ESTIMATED_TASK_MEMORY_BYTES',
    positiveIntegerEnv('AGENT_POOL_ESTIMATED_TASK_MEMORY_MB', DEFAULT_ESTIMATED_TASK_MEMORY_BYTES / MIB) * MIB,
  );
  const memoryReserveBytes = positiveIntegerEnv(
    'AGENT_POOL_MEMORY_RESERVE_BYTES',
    positiveIntegerEnv('AGENT_POOL_MEMORY_RESERVE_MB', DEFAULT_MEMORY_RESERVE_BYTES / MIB) * MIB,
  );
  const runningTaskCount = nonNegativeInteger(options.runningTaskCount, ours);
  const mode = options.agentAdmission ?? agentAdmissionMode();
  let memoryConstrained = mode === 'memory'
    ? memoryConstraint(signals ?? options.readSignals?.() ?? readHostSignals(), readHostResourcesPolicy())
    : null;
  const capacity = calculateCapacity({
    mode,
    memoryConstrained,
    cpuCount,
    loadRatio1m,
    availableMemoryBytes,
    external,
    trackedChildren: ours,
    runningTaskCount,
    estimatedNewTaskBytes,
    memoryReserveBytes,
  });

  let warning = null;
  if (external > 0) {
    warning = `⚠️ System load: ${external} other Antigravity process${external > 1 ? 'es' : ''} running — responses may be slower.`;
  }

  return {
    total,
    ours,
    external,
    warning,
    cpu: {
      count: cpuCount,
      loadAvg1m: load1m,
      loadAvg5m: loadAverage[1],
      loadAvg15m: loadAverage[2],
      loadRatio1m,
    },
    memory: {
      totalBytes: totalMemoryBytes,
      freeBytes: freeMemoryBytes,
      availableBytes: availableMemoryBytes,
      usedRatio: usedMemoryRatio,
      estimatedNewTaskBytes,
      reserveBytes: memoryReserveBytes,
      availableForNewTasksBytes: capacity.availableForNewTasksBytes,
      requiredForNextTaskBytes: estimatedNewTaskBytes,
      deficitForNextTaskBytes: capacity.deficitForNextTaskBytes,
      estimatedAdditionalTaskSlots: capacity.estimatedAdditionalTaskSlots,
    },
    process: {
      trackedChildren: ours,
    },
    capacity: {
      state: capacity.state,
      reason: capacity.reason,
      recommendedMaxParallelTasks: capacity.recommendedMaxParallelTasks,
      estimatedAdditionalTaskSlots: capacity.estimatedAdditionalTaskSlots,
      mode,
    },
  };
}

/**
 * Calculate host capacity for new agent tasks.
 * `recommendedMaxParallelTasks` is total safe parallelism including already
 * running tracked children; already-started children do not consume memory twice.
 * It is half the CPUs on an idle host and shrinks linearly to 1 while the load per
 * CPU rises from BUSY_LOAD_RATIO to CONSTRAINED_LOAD_RATIO, so a host held busy by
 * other work admits fewer agents instead of any number.
 * In `memory` mode (behind the agent admission flag) an idle host has no CPU-derived cap: the limit is
 * the memory headroom (running agents plus the new ones that fit), scaled down the same way under load,
 * and a pressure or swap constraint refuses new agents.
 *
 * @param {object} input
 * @param {'cpu'|'memory'} [input.mode]
 * @param {string|null} [input.memoryConstrained] memory mode: why memory is constrained (pressure, swap)
 * @param {number} input.cpuCount
 * @param {number} input.loadRatio1m
 * @param {number} input.availableMemoryBytes
 * @param {number} input.external
 * @param {number} input.trackedChildren
 * @param {number} input.runningTaskCount
 * @param {number} input.estimatedNewTaskBytes
 * @param {number} input.memoryReserveBytes
 * @returns {{state: string, reason: string|null, availableForNewTasksBytes: number, deficitForNextTaskBytes: number, estimatedAdditionalTaskSlots: number, recommendedMaxParallelTasks: number}}
 */
export function calculateCapacity(input) {
  const cpuCount = Math.max(1, nonNegativeInteger(input.cpuCount, 1));
  const loadRatio = Number.isFinite(input.loadRatio1m) ? input.loadRatio1m : 0;
  const idleParallelLimit = Math.max(1, Math.floor(cpuCount / 2));
  const loadHeadroom = (CONSTRAINED_LOAD_RATIO - loadRatio) / (CONSTRAINED_LOAD_RATIO - BUSY_LOAD_RATIO);
  const cpuParallelLimit = loadRatio < BUSY_LOAD_RATIO
    ? idleParallelLimit
    : Math.max(1, Math.floor(idleParallelLimit * Math.min(1, Math.max(0, loadHeadroom))));
  const availableMemoryBytes = Math.max(0, nonNegativeInteger(input.availableMemoryBytes, 0));
  const estimatedNewTaskBytes = Math.max(1, nonNegativeInteger(input.estimatedNewTaskBytes, DEFAULT_ESTIMATED_TASK_MEMORY_BYTES));
  const memoryReserveBytes = Math.max(0, nonNegativeInteger(input.memoryReserveBytes, DEFAULT_MEMORY_RESERVE_BYTES));
  const availableForNewTasksBytes = Math.max(0, availableMemoryBytes - memoryReserveBytes);
  const estimatedAdditionalTaskSlots = Math.floor(availableForNewTasksBytes / estimatedNewTaskBytes);
  const deficitForNextTaskBytes = Math.max(0, estimatedNewTaskBytes - availableForNewTasksBytes);
  const currentTaskSlots = Math.max(
    nonNegativeInteger(input.trackedChildren, 0),
    nonNegativeInteger(input.runningTaskCount, 0),
  );
  const memoryParallelLimit = currentTaskSlots + estimatedAdditionalTaskSlots;
  const memoryMode = input.mode === 'memory';
  const memoryModeLimit = loadRatio < BUSY_LOAD_RATIO
    ? memoryParallelLimit
    : Math.max(1, Math.floor(memoryParallelLimit * Math.min(1, Math.max(0, loadHeadroom))));
  const recommendedMaxParallelTasks = memoryMode
    ? Math.max(1, memoryModeLimit)
    : Math.min(cpuParallelLimit, memoryParallelLimit);

  let state = 'available';
  let reason = null;
  if (estimatedAdditionalTaskSlots < 1 || (memoryMode && input.memoryConstrained)) {
    state = 'constrained';
    reason = 'memory';
  } else if (loadRatio >= CONSTRAINED_LOAD_RATIO) {
    state = 'constrained';
    reason = 'cpu';
  } else if (loadRatio >= BUSY_LOAD_RATIO || input.external > 0) {
    state = 'busy';
    reason = input.external > 0 ? 'external_agents' : 'cpu';
  }

  return {
    state,
    reason,
    availableForNewTasksBytes,
    deficitForNextTaskBytes,
    estimatedAdditionalTaskSlots,
    recommendedMaxParallelTasks,
  };
}

function getAvailableMemoryBytes(totalMemoryBytes, fallbackFreeBytes) {
  let available = null;
  if (process.platform === 'linux') {
    available = readLinuxAvailableMemoryBytes();
  } else if (process.platform === 'darwin') {
    available = readDarwinAvailableMemoryBytes();
  }
  if (!Number.isFinite(available) || available <= 0) {
    available = fallbackFreeBytes;
  }
  return Math.min(totalMemoryBytes, Math.max(fallbackFreeBytes, available));
}

function readLinuxAvailableMemoryBytes() {
  try {
    const meminfo = fs.readFileSync('/proc/meminfo', 'utf8');
    const match = meminfo.match(/^MemAvailable:\s+(\d+)\s+kB/im);
    return match ? Number.parseInt(match[1], 10) * 1024 : null;
  } catch {
    return null;
  }
}

function readDarwinAvailableMemoryBytes() {
  try {
    return parseDarwinVmStatAvailableBytes(execSync('vm_stat', { encoding: 'utf-8' }));
  } catch {
    return null;
  }
}

function positiveIntegerEnv(name, fallback) {
  const parsed = Number.parseInt(process.env[name] || '', 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function nonNegativeInteger(value, fallback) {
  return Number.isFinite(value) && value >= 0 ? Math.floor(value) : fallback;
}

/** @type {Array<(signal: string) => void>} */
const shutdownHooks = [];

/** Runs `hook` on SIGTERM/SIGINT after children are killed, before exit. */
export function addShutdownHook(hook) {
  shutdownHooks.push(hook);
}

function runShutdownHooks(signal) {
  for (const hook of shutdownHooks) {
    try { hook(signal); } catch { /* keep exiting */ }
  }
}

// Cleanup on exit signals
process.on('SIGTERM', () => {
  const count = killAll();
  runShutdownHooks('SIGTERM');
  if (count > 0) {
    console.error(`[agent-pool] SIGTERM: killed ${count} child process(es)`);
  }
  process.exit(0);
});

process.on('SIGINT', () => {
  const count = killAll();
  runShutdownHooks('SIGINT');
  if (count > 0) {
    console.error(`[agent-pool] SIGINT: killed ${count} child process(es)`);
  }
  process.exit(0);
});

// ── Rate-limit cooldown / circuit breaker ─────────────────────────────────
// A failed run that reports 429 / RESOURCE_EXHAUSTED opens a cooldown for its
// provider; new dispatches to that provider fail closed (or fall back to the
// next profile) until it elapses. The wait comes from the error itself
// (retryDelayMs, retryDelay, Retry-After, a reset time) and is capped, so a
// bad number cannot lock a provider for years. Windows are persisted to
// AGENT_POOL_COOLDOWN_FILE (default <portal home>/rate-limit-cooldown.json),
// so a restart does not forget them; a successful answer never opens one.

const HTTP_THROTTLE = /(?:^|\bhttp(?:\/[\d.]+)?\s+|\b(?:status(?:[ _-]?code)?|code|error)["']?\s*[:=]?\s*["']?)429(?=$|[ \t,}]|["']|:(?!\d))/im;
const QUOTA_ERROR = /\b(?:too many requests|resource[ _]exhausted|quota[ _](?:exceeded|exhausted|reached)|rate[ _-]?limit(?:ed|[ _-](?:error|exceeded|reached|hit)))\b/i;
const RATE_LIMIT_STATUS = /^(?:error:\s*)?rate[ _-]?limit[.!]?\s*$/im;
const DEFAULT_RATE_LIMIT_MS = 60_000;
const ANY_PROVIDER = '*';

/**
 * @param {string} text
 * @returns {boolean}
 */
export function isRateLimitDiagnostic(text) {
  return HTTP_THROTTLE.test(text) || QUOTA_ERROR.test(text) || RATE_LIMIT_STATUS.test(text);
}

function maxCooldownMs() {
  return positiveIntegerEnv('AGENT_POOL_RATE_LIMIT_MAX_MS', 15 * 60_000);
}

function cooldownStore() {
  let file = process.env.AGENT_POOL_COOLDOWN_FILE || getPortalStatePath('rate-limit-cooldown.json');
  return createSafeJsonFile({ file });
}

/** @returns {Record<string, number>} */
function normalizeWindows(windows, now) {
  if (!windows || typeof windows !== 'object' || Array.isArray(windows)) {
    throw new Error('Invalid cooldown data. Check the provider cooldown file before resuming.');
  }
  let ceiling = now + maxCooldownMs();
  for (let [provider, until] of Object.entries(windows)) {
    if (!Number.isFinite(until) || until <= now) delete windows[provider];
    else if (until > ceiling) windows[provider] = ceiling;
  }
  return windows;
}

/**
 * @param {string} text
 * @param {number} [now]
 * @returns {number|null}
 */
export function parseRetryDelayMs(text, now = Date.now()) {
  let ms = text.match(/retryDelayMs[:"'\s]*(\d+)/i);
  if (ms) return Number(ms[1]);
  let seconds = text.match(/retryDelay[:"'\s]*(\d+)s/i) || text.match(/Retry-After[:"'\s]*(\d+)/i);
  if (seconds) return Number(seconds[1]) * 1000;
  let date = text.match(/Retry-After[:"'\s]*([a-z]{3}, \d\d [a-z]{3} \d{4} \d\d:\d\d:\d\d GMT)/i);
  if (date) {
    let at = Date.parse(date[1]);
    if (at > now) return at - now;
  }
  let resetDuration = text.match(/resets?\s+in\s+(?:(\d+)\s*h)?\s*(?:(\d+)\s*m)?\s*(?:(\d+)\s*s)?/i);
  if (resetDuration && (resetDuration[1] || resetDuration[2] || resetDuration[3])) {
    let totalMs = ((Number(resetDuration[1] || 0) * 3600)
      + (Number(resetDuration[2] || 0) * 60)
      + Number(resetDuration[3] || 0)) * 1000;
    if (totalMs > 0) return totalMs;
  }
  let reset = text.match(/reset(?:s|_at|s_at)?[^0-9]{0,12}(\d{10,13})\b/i);
  if (!reset) return null;
  let raw = Number(reset[1]);
  let at = raw < 1e12 ? raw * 1000 : raw;
  return at > now ? at - now : null;
}

/**
 * @param {{provider?: string, waitMs?: number|null}} [options]
 * @returns {number}
 */
export function recordRateLimit({ provider = ANY_PROVIDER, waitMs = null } = {}) {
  let requested = Number.isFinite(waitMs) && waitMs > 0 ? waitMs : DEFAULT_RATE_LIMIT_MS;
  return cooldownStore().update(windows => {
    let now = Date.now();
    normalizeWindows(windows, now);
    let until = now + Math.min(requested, maxCooldownMs());
    windows[provider] = Math.max(windows[provider] ?? 0, until);
    return windows[provider];
  });
}

/**
 * @param {string} [provider] omitted: whether any provider is cooling down
 * @returns {{active: boolean, until: number, provider: string|null}}
 */
export function getRateLimitCooldown(provider) {
  let store = cooldownStore();
  let snapshot = store.read();
  let windows = snapshot.exists ? snapshot.value : {};
  let now = Date.now();
  // Persist an out-of-range bound once. Reapplying a moving cap on every poll never expires.
  if (windows && Object.values(windows).some(end => end > now + maxCooldownMs())) {
    windows = store.update(current => normalizeWindows(current, now));
  } else {
    normalizeWindows(windows, now);
  }
  let keys = provider ? [provider, ANY_PROVIDER] : Object.keys(windows);
  let until = 0;
  let which = null;
  for (let key of keys) {
    let end = windows[key];
    if (end > until) [until, which] = [end, key];
  }
  return { active: now < until, until, provider: which };
}

/** @param {string} [provider] */
export function clearRateLimitCooldown(provider) {
  cooldownStore().update(windows => {
    normalizeWindows(windows, Date.now());
    for (let key of Object.keys(windows)) {
      if (!provider || key === provider) delete windows[key];
    }
  });
}

/**
 * @param {{exitCode?: number, errors?: string[], stderr?: string, softTimeout?: boolean}} result
 * @param {string} [provider]
 * @returns {boolean}
 */
export function recordRateLimitFromResult(result, provider = ANY_PROVIDER) {
  if (!result || result.softTimeout) return false;
  let errors = Array.isArray(result.errors) ? result.errors : [];
  if (!result.exitCode && !errors.length) return false;
  let text = [...errors, result.stderr].join('\n');
  if (!isRateLimitDiagnostic(text)) return false;
  recordRateLimit({ provider, waitMs: parseRetryDelayMs(text) });
  return true;
}

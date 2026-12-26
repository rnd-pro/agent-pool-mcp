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

import { hostSignalReader, parseDarwinVmStatAvailableBytes } from '../operations/host-signals.js';
import { memoryConstraint } from '../operations/lease-scheduler.js';
import { agentAdmissionMode, readHostResourcesPolicy } from '../operations/profiles.js';
import { ERROR_TEXT, LONGEST_WAIT_MS, OVERLOADED, recordProviderObservation } from './provider-availability.js';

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
/** `kern.memorystatus_vm_pressure_level` of a macOS host without memory pressure. */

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
 * @param {import('node:child_process').ChildProcess} child
 * @returns {boolean} whether the process is gone, by an exit code or by a signal
 */
export function hasEnded(child) {
  return child.exitCode !== null || Boolean(child.signalCode);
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
 * The agent limit follows the agent admission mode (profiles.js agentAdmissionMode): `memory` (default,
 * the measured headroom) or `cpu`, which also caps it at half the CPUs.
 *
 * @param {object} [options]
 * @param {number} [options.runningTaskCount]
 * @param {number} [options.launchingTaskCount] running tasks too young to show in the signals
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
  const mode = options.agentAdmission ?? agentAdmissionMode();
  let signals = options.signals
    ?? (mode === 'memory' ? (options.readSignals ?? hostSignalReader(os.homedir()))() : undefined);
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
  let memoryConstrained = mode === 'memory' ? memoryConstraint(signals, readHostResourcesPolicy()) : null;
  const capacity = calculateCapacity({
    mode,
    memoryConstrained,
    cpuCount,
    loadRatio1m,
    availableMemoryBytes,
    external,
    trackedChildren: ours,
    runningTaskCount,
    launchingTaskCount: options.launchingTaskCount,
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
      pressureLevel: signals?.memory.pressureLevel.unit === 'level' ? signals.memory.pressureLevel.value : null,
      swapUsedRatio: signals?.swap.usedRatio.value ?? null,
      constraint: memoryConstrained?.limit ?? null,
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
 * It is the measured headroom: the running agents plus the new ones that fit in the available memory.
 * It shrinks linearly to 1 while the load per CPU rises from BUSY_LOAD_RATIO to
 * CONSTRAINED_LOAD_RATIO, so a host held busy by other work admits fewer agents instead of any
 * number, and a pressure or swap constraint refuses new agents.
 * The signals lag behind launches, so each launching task still counts one core and its memory
 * estimate on top of them: a burst stops at the free cores and continues as the load is measured.
 * `cpu` mode (the agent admission setting) also caps the limit at half the CPUs.
 *
 * @param {object} input
 * @param {'cpu'|'memory'} [input.mode] default memory
 * @param {string|object|null} [input.memoryConstrained] memory mode: why memory is constrained (pressure, swap)
 * @param {number} input.cpuCount
 * @param {number} input.loadRatio1m
 * @param {number} input.availableMemoryBytes
 * @param {number} input.external
 * @param {number} input.trackedChildren
 * @param {number} input.runningTaskCount
 * @param {number} [input.launchingTaskCount] running tasks too young to show in the signals
 * @param {number} input.estimatedNewTaskBytes
 * @param {number} input.memoryReserveBytes
 * @returns {{state: string, reason: string|null, availableForNewTasksBytes: number, deficitForNextTaskBytes: number, estimatedAdditionalTaskSlots: number, recommendedMaxParallelTasks: number}}
 */
export function calculateCapacity(input) {
  const cpuCount = Math.max(1, nonNegativeInteger(input.cpuCount, 1));
  const loadRatio = Number.isFinite(input.loadRatio1m) ? input.loadRatio1m : 0;
  const launchingTaskCount = nonNegativeInteger(input.launchingTaskCount, 0);
  const expectedLoadRatio = loadRatio + launchingTaskCount / cpuCount;
  const loadHeadroom = Math.min(1, Math.max(0,
    (CONSTRAINED_LOAD_RATIO - expectedLoadRatio) / (CONSTRAINED_LOAD_RATIO - BUSY_LOAD_RATIO)));
  const scaledByLoad = limit => Math.max(1, Math.floor(limit * loadHeadroom));
  const availableMemoryBytes = Math.max(0, nonNegativeInteger(input.availableMemoryBytes, 0));
  const estimatedNewTaskBytes = Math.max(1, nonNegativeInteger(input.estimatedNewTaskBytes, DEFAULT_ESTIMATED_TASK_MEMORY_BYTES));
  const memoryReserveBytes = Math.max(0, nonNegativeInteger(input.memoryReserveBytes, DEFAULT_MEMORY_RESERVE_BYTES));
  const availableForNewTasksBytes = Math.max(0, availableMemoryBytes - memoryReserveBytes);
  const measuredTaskSlots = Math.floor(availableForNewTasksBytes / estimatedNewTaskBytes);
  const estimatedAdditionalTaskSlots = Math.max(0, measuredTaskSlots - launchingTaskCount);
  const deficitForNextTaskBytes = Math.max(0, estimatedNewTaskBytes - availableForNewTasksBytes);
  const currentTaskSlots = Math.max(
    nonNegativeInteger(input.trackedChildren, 0),
    nonNegativeInteger(input.runningTaskCount, 0),
  );
  const memoryParallelLimit = currentTaskSlots + estimatedAdditionalTaskSlots;
  const cpuMode = input.mode === 'cpu';
  const recommendedMaxParallelTasks = Math.min(
    memoryParallelLimit,
    scaledByLoad(cpuMode ? Math.floor(cpuCount / 2) : memoryParallelLimit),
  );

  let state = 'available';
  let reason = null;
  if (measuredTaskSlots < 1 || (!cpuMode && input.memoryConstrained)) {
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

// ── Provider limits of a failed run ───────────────────────────────────────
// A limit in the provider's own error event waits for the reset it names. The
// same words in free text (stderr, a quoted test log) hold the provider back for
// minutes only. Both waits are kept in provider-availability.js, across restarts;
// a successful answer never opens one.

const HTTP_THROTTLE = /(?:^|\bhttp(?:\/[\d.]+)?\s+|\b(?:status(?:[ _-]?code)?|code|error)["']?\s*[:=]?\s*["']?)429(?=$|[ \t,}]|["']|:(?!\d))/im;
const QUOTA_ERROR = /\b(?:too many requests|resource[ _]exhausted|quota[ _](?:exceeded|exhausted|reached)|exceeded your current quota|rate[ _-]?limit(?:ed|[ _-](?:error|exceeded|reached|hit)))\b/i;
const RATE_LIMIT_STATUS = /^(?:error:\s*)?rate[ _-]?limit[.!]?\s*$/im;
const HTTP_OVERLOAD = new RegExp(HTTP_THROTTLE.source.replace('429', '529'), 'im');
const OVERLOAD_ERROR = /\boverloaded_error\b|\b529 overloaded\b/i;
const OUT_OF_CREDITS = /\bout of (?:usage )?credits\b|\bcredit balance is too low\b|\binsufficient[ _](?:quota|credits|balance)\b|\bexceeded your current quota\b/i;
// A limit with one of these ends by itself, also when its text speaks of the plan and the billing.
const ENDS_BY_ITSELF = /\bresource[ _]exhausted\b|\bresets?(?:_at)?\b|retry[ _-]?(?:delay(?:ms)?|after)[:"'\s\\]*(?:\d|[a-z]{3}, \d)|\b(?:re)?try(?: again)?\s+(?:in|at|on)\s+(?:an?\b|\d|\w+ \d)/i;
const LOG_PREFIX = /^(?:\d{4}-\d\d-\d\dT\S+\s+)?(?:ERROR\s+[\w:.]+:\s+|\[error\]\s*)?/i;
const OWN_PREFIX = /^(?:(?:(?:api|llm|provider|http) ?)?error(?: code)?(?::\s*|\s+(?=\d{3}\b))|llm request failed:\s*)+/i;
const OWN_ERROR = /^(?:\{|http\b|status\b|429\b|529\b|you(?:['’]ve (?:hit|reached)| have (?:hit|reached|exceeded|no|run out)|['’]re out| are out| exceeded)\b|your (?:workspace|organization|account|plan|credit|quota|usage)\b|credit balance\b|(?:claude (?:ai )?)?usage limit|rate[ _-]limit|(?:\d+-hour|daily|weekly|monthly|session) limit reached|out of (?:usage credits|credits|extra usage)\b|quota\b|resource[ _]exhausted|too many requests|insufficient|overloaded)/i;
const QUOTED_FAILURE = /\bcommand failed\b|\bassert\w*|\bexpected (?:\d|status|to\b)|\b(?:npm|pnpm|yarn|npx) (?:run )?test|\btests? (?:log|output|run|suite|case|failed)\b/i;
const NOTICE = /^(?:npm (?:notice|warn)\b|\(node:\d+\)|\(Use `node --trace|(?:an? )?(?:new )?(?:update|version)\b.*\bavailable\b|(?:checking for|downloading|installing) ?(?:updates?)?\s*(?:\.{3}|…))/i;
const DEFAULT_RATE_LIMIT_MS = 60_000;
const MAX_TEXT_WAIT_MS = 15 * 60_000;
const USAGE_LIMIT = /\busage limit\b|\bhit your (?:[\w'’-]+ ){0,3}limit\b|\breached your (?:(?:\d+-hour|daily|weekly|monthly|session) )?limit\b|\b(?:\d+-hour|daily|weekly|monthly|session) limit reached\b|\bout of extra usage\b/i;
const MODEL_LIMIT = /\b(?:hit|reached) your (?:(?:[\w'’-]+ ){0,2}(opus|sonnet|haiku|fable) (?:[\d.]+ )?(?:[\w-]+ )?limit\b|(?:[\w-]+ ){0,2}limit for (?:claude )?(opus|sonnet|haiku|fable)\b)/i;
const RELATIVE_RESET = /(?:resets?|(?:re)?try(?: again)?)\s+in\s+(?:(\d+)\s*d[a-z]*)?[\s,]*(?:(\d+)\s*h[a-z]*)?[\s,]*(?:(\d+)\s*m(?!s)[a-z]*)?[\s,]*(?:(\d+(?:\.\d+)?)\s*s[a-z]*)?/i;
const CLOCK_RESET = /try again at (?:([a-z]{3,9} \d{1,2})(?:st|nd|rd|th)?,? (\d{4}),? )?((\d{1,2}):(\d{2})\s*([AP])M)/i;
// Only a bare time, alone or with its zone: a day or an abbreviation behind it names another moment.
const DAY_RESET = /\bresets?(?: at)? (\d{1,2})(?::(\d{2}))?\s*([ap])m(?=\s*(?:\(([^)]*)\)|[.;·∙•|"\n]|$))/i;
const ZONE = /^(?:UTC|[A-Z][A-Za-z]+(?:\/[\w+-]+)+)$/;
const DAY_MINUTES = 24 * 60;
const RECENT_MINUTES = 60;
// A clock time names a whole minute: wait until it is over, and a little longer.
const CLOCK_MARGIN_MS = 65_000;

/**
 * @param {string} text
 * @returns {boolean} whether only a person can end the refusal
 */
export function isOutOfCredits(text) {
  return OUT_OF_CREDITS.test(text) && !ENDS_BY_ITSELF.test(text);
}

function isOverloadDiagnostic(text) {
  return HTTP_OVERLOAD.test(text) || OVERLOAD_ERROR.test(text);
}

/**
 * @param {string} text
 * @returns {boolean}
 */
export function isRateLimitDiagnostic(text) {
  return HTTP_THROTTLE.test(text) || USAGE_LIMIT.test(text) || MODEL_LIMIT.test(text) || QUOTA_ERROR.test(text) || RATE_LIMIT_STATUS.test(text);
}

/**
 * The text from the first limit or overload it names, or null.
 * @param {string} text
 * @returns {string|null}
 */
export function limitExcerpt(text) {
  let found = [OUT_OF_CREDITS, HTTP_OVERLOAD, OVERLOAD_ERROR, HTTP_THROTTLE, USAGE_LIMIT, MODEL_LIMIT, QUOTA_ERROR, RATE_LIMIT_STATUS]
    .map(pattern => text.search(pattern)).filter(index => index >= 0);
  return found.length ? text.slice(Math.min(...found)) : null;
}

// Counted in local wall-clock minutes, so midnight and a clock change need no case of their own.
function clockWaitMs([, day, year, clock, hour, minute, half], now) {
  if (day) return Date.parse(`${day}, ${year} ${clock}`) + CLOCK_MARGIN_MS - now;
  let at = new Date(now);
  let current = at.getHours() * 60 + at.getMinutes();
  let named = (Number(hour) % 12 + (half.toUpperCase() === 'P' ? 12 : 0)) * 60 + Number(minute);
  let ahead = (named - current + DAY_MINUTES) % DAY_MINUTES;
  if (ahead >= DAY_MINUTES - RECENT_MINUTES) return DEFAULT_RATE_LIMIT_MS;
  let wait = at.setHours(0, current + ahead, 0, 0) + CLOCK_MARGIN_MS - now;
  return wait > 0 ? wait : DEFAULT_RATE_LIMIT_MS;
}

function minutesOfDay(at, timeZone) {
  let parts = new Intl.DateTimeFormat('en-US', { timeZone, hour: 'numeric', minute: 'numeric', hourCycle: 'h23' }).formatToParts(at);
  let read = type => Number(parts.find(part => part.type === type).value);
  return read('hour') * 60 + read('minute');
}

/**
 * The wait until the next time of day a text such as "resets 3:30pm (Europe/Berlin)" names. Null when that is not
 * certain: no such time or zone, a clock change on the way, or a time that has just passed, so the text is old.
 *
 * @param {string} text
 * @param {number} now
 * @returns {number|null}
 */
function dayResetWaitMs(text, now) {
  let [, hour, minute = '0', half, zone] = text.match(DAY_RESET) ?? [];
  if (!hour || Number(hour) < 1 || Number(hour) > 12 || Number(minute) > 59 || (zone !== undefined && !ZONE.test(zone))) return null;
  let named = (Number(hour) % 12 + (half.toLowerCase() === 'p' ? 12 : 0)) * 60 + Number(minute);
  try {
    let ahead = (named - minutesOfDay(now, zone) + DAY_MINUTES) % DAY_MINUTES;
    let at = now - now % 60_000 + ahead * 60_000;
    if (ahead >= DAY_MINUTES - RECENT_MINUTES || minutesOfDay(at, zone) !== named) return null;
    return at + CLOCK_MARGIN_MS - now;
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
}

/**
 * @param {string} text
 * @param {number} [now]
 * @returns {number|null}
 */
export function parseRetryDelayMs(text, now = Date.now()) {
  let ms = text.match(/retryDelayMs[:"'\s\\]*(\d+)/i);
  if (ms) return Number(ms[1]);
  let seconds = text.match(/retryDelay[:"'\s\\]*(\d+(?:\.\d+)?)s/i) || text.match(/Retry-After[:"'\s\\]*(\d+)/i);
  if (seconds) return Math.ceil(Number(seconds[1]) * 1000);
  let date = text.match(/Retry-After[:"'\s]*([a-z]{3}, \d\d [a-z]{3} \d{4} \d\d:\d\d:\d\d GMT)/i);
  if (date) {
    let at = Date.parse(date[1]);
    if (at > now) return at - now;
  }
  let [, days, hours, minutes, secs] = (text.match(RELATIVE_RESET) ?? []).map(part => Number(part) || 0);
  let relative = (((days * 24 + hours) * 60 + minutes) * 60 + secs) * 1000;
  if (relative > 0) return Math.ceil(relative);
  let clock = text.match(CLOCK_RESET);
  if (clock) {
    let wait = clockWaitMs(clock, now);
    if (wait > 0) return wait;
  }
  let dayReset = dayResetWaitMs(text, now);
  if (dayReset !== null) return dayReset;
  let reset = text.match(/reset(?:s|_at|s_at)?[^0-9]{0,12}(\d{10,13})\b/i) ?? text.match(/\blimit reached\|(\d{10,13})\b/i);
  if (!reset) return null;
  let raw = Number(reset[1]);
  let at = raw < 1e12 ? raw * 1000 : raw;
  return at > now ? at - now : null;
}

/**
 * @typedef {object} ProviderLimitReport
 * @property {number|null} until epoch ms of the reported reset, null when unknown
 * @property {string} [model] the model family the text names: only its models are limited
 * @property {'credits'} [kind] the account has no credits left: only a person can end it. Without a kind the limit ends by itself
 */

/**
 * @param {string} text an error of the provider itself, never an answer or the output of a tool
 * @returns {ProviderLimitReport|undefined} nothing for an overload: it is no limit of the account
 */
function limitOf(text) {
  if (isOutOfCredits(text)) return { until: null, kind: 'credits' };
  if (isOverloadDiagnostic(text) || !(isRateLimitDiagnostic(text) || OUT_OF_CREDITS.test(text))) return undefined;
  let waitMs = parseRetryDelayMs(text);
  let model = text.match(MODEL_LIMIT)?.slice(1).find(Boolean)?.toLowerCase();
  return {
    until: waitMs > 0 && waitMs < LONGEST_WAIT_MS ? Date.now() + waitMs : null,
    ...(model ? { model } : {}),
  };
}

/**
 * The CLI's own error at the end of a text that can also hold other output, such as stderr. Only indented lines (a
 * stack, a detail) and notices of npm or Node may follow it. The limit has to come first in it: a text that names
 * something else before, or a test, can quote the output of a command.
 *
 * @param {string} text
 * @returns {string}
 */
export function ownError(text) {
  let last = String(text ?? '').trimEnd().split(/\r?\n(?=\S)/).findLast(entry => !NOTICE.test(entry)) ?? '';
  last = last.replace(LOG_PREFIX, '');
  return OWN_ERROR.test(last.replace(OWN_PREFIX, '')) && !QUOTED_FAILURE.test(last.split('\n')[0]) ? last : '';
}

/**
 * @param {string} text
 * @returns {boolean} whether each line is a notice of the CLI or its tools about themselves
 */
export function isNotice(text) {
  return text.split('\n').every(line => !line.trim() || NOTICE.test(line.trim()));
}

/**
 * The limit named by the provider's error event that ended the run, or else by the CLI's own error text. An error the
 * run went on after, tool output and answers are never read here, and a line that was no event says nothing about it.
 *
 * @param {object[]} events the run's stream events
 * @param {string} [ownText] from `ownError`
 * @returns {ProviderLimitReport|undefined}
 */
export function reportedLimit(events, ownText = '') {
  let last = events.findLast(event => event.type !== 'result' && event.role !== 'meta'
    && !event.unreadable && !event.plainText);
  if (last?.type !== 'error' && last?.type !== 'turn.failed') return limitOf(ownText);
  let { message, error } = last;
  let text = [message, error?.message ?? error, error?.data && JSON.stringify(error.data)]
    .filter(part => typeof part === 'string')
    .join('\n');
  return limitOf(text || ownText);
}

/**
 * Hold the provider of a failed run back when the run ended on a limit.
 *
 * @param {{exitCode?: number, errors?: string[], stderr?: string, softTimeout?: boolean, providerLimit?: ProviderLimitReport}} result
 * @param {string} provider
 * @param {string|null} [model] the model that ran
 * @returns {boolean}
 */
export function recordRateLimitFromResult(result, provider, model = null) {
  if (!result || result.softTimeout) return false;
  let errors = Array.isArray(result.errors) ? result.errors : [];
  if (!result.exitCode && !errors.length) return false;
  // No wait ends this one.
  if (result.providerLimit?.kind === 'credits') return false;
  let { until, model: named } = result.providerLimit ?? {};
  let limit = result.providerLimit ? { type: 'usage_limit', until } : null;
  // The reset of one model is of that model only. When another one ran, it says nothing certain about this run.
  if (named) limit = model?.includes(named) ? { type: `usage_limit_${named}`, until } : { type: 'usage_limit', until: null };
  if (!limit) {
    let text = [...errors, result.stderr].join('\n');
    let overloaded = isOverloadDiagnostic(text);
    if (!overloaded && !isRateLimitDiagnostic(text)) return false;
    let waitMs = parseRetryDelayMs(text);
    limit = overloaded && waitMs === null ? { type: OVERLOADED } : {
      type: ERROR_TEXT,
      until: Date.now() + Math.min(waitMs || DEFAULT_RATE_LIMIT_MS, positiveIntegerEnv('AGENT_POOL_RATE_LIMIT_MAX_MS', MAX_TEXT_WAIT_MS)),
    };
  }
  recordProviderObservation(provider, { limit });
  return true;
}

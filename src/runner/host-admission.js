/**
 * Host admission: the one policy that decides whether a new agent process may start now.
 *
 * Every launch path asks it before spawning (pool delegate, consult_peer, scheduler and pipeline
 * steps, and the Portal's direct adapters). A refusal means "not started, wait": it is never a
 * failed run. It names its reason, so a caller can wait for the right signal:
 * - `cooldown`: a provider 429 window; retry at `until`.
 * - `concurrency`: the configured `limits.maxConcurrent` is reached; retry when a task ends.
 * - `host_memory`, `host_cpu`: the host has no memory headroom or its load per CPU is at
 *   CONSTRAINED_LOAD_RATIO; retry when the host recovers.
 * - `host_processes`: the running agent count reached the parallel limit derived from the measured
 *   headroom (`recommendedMaxParallelTasks`); retry when a task ends or the load drops.
 * - `group_capacity`: a resource group's `max_agents` slots are taken (decided by the slot ledger).
 * - `quota`: the provider's quota window was reported used up (provider-availability.js); retry at `until`.
 * - `cli_missing`: the provider's CLI is not on PATH (server.js decides it before the host checks); retry later.
 * - `queued`: capacity is free, but waiters ranked ahead hold it (admission-queue.js); retry when one starts.
 *
 * Three reasons are not a wait but `terminal`; the work must not wait for them and never falls back:
 * `provider_disabled` (the provider is not enabled in the enabled-provider policy, provider-policy.js),
 * `auth_mode` (the provider reported an API key login where the resource policy requires the
 * subscription) and `paid_credits` (it reported extra usage; a charge is not confirmed).
 *
 * AGENT_POOL_ADMISSION=off disables automatic host checks only at full manual budget.
 *
 * @module agent-pool/runner/host-admission
 */
import { CONSTRAINED_LOAD_RATIO, getSystemLoad } from './process-manager.js';
import { isProviderEnabled, readProviderSettings } from './provider-policy.js';
import { availabilityRefusal } from './provider-availability.js';
import { hostBudgetMode, readHostResourcesPolicy } from '../operations/profiles.js';
import { getSlotLedger } from './slot-ledger.js';

const MIB = 1024 * 1024;

export const ADMISSION_REASONS = [
  'cooldown',
  'concurrency',
  'host_memory',
  'host_cpu',
  'host_processes',
  'group_capacity',
  'quota',
  'queued',
  'cli_missing',
  'provider_disabled',
  'auth_mode',
  'paid_credits',
];

/**
 * The wait class of each non-terminal reason: `resource` (host, concurrency, group or queue order) or
 * `quota` (provider window). The Portal adds `dependency`, `context`, `orchestrator` and `approval`
 * waits on its side; a terminal reason is a failure, never a wait.
 */
export const ADMISSION_WAIT_CLASSES = Object.freeze({
  cooldown: 'quota',
  quota: 'quota',
  concurrency: 'resource',
  host_memory: 'resource',
  host_cpu: 'resource',
  host_processes: 'resource',
  group_capacity: 'resource',
  queued: 'resource',
  cli_missing: 'resource',
});

/** Interval of the deterministic re-check while a task waits for admission. */
export const ADMISSION_RECHECK_MS = 15_000;

/**
 * @typedef {object} AdmissionRefusal
 * @property {true} notStarted
 * @property {string} reason one of ADMISSION_REASONS
 * @property {string|null} waitClass ADMISSION_WAIT_CLASSES of the reason; null for a terminal reason
 * @property {string} message human-readable, ends with "Task not started."
 * @property {number|null} until epoch ms when a known window ends (cooldown), else null
 * @property {number|null} retryAfterMs ms until `until`, else null (wait for a task to end or the load to drop)
 * @property {object|null} load compact host snapshot at the decision
 * @property {import('./capacity-wait.js').CapacityLimit|null} limit what the decision compared; null for a known window (`until`)
 *   and for a reason without a figure
 * @property {boolean} [terminal] true when the launch fails instead of waiting (provider_disabled, auth_mode, paid_credits)
 */

/**
 * The same manual limit applies to locked agent launches and to the intake and display pre-checks.
 * @param {object} [options]
 * @param {number} [options.running] live agent slots including reservations
 * @param {number} [options.launching] those of them too young to show in the host signals
 * @param {number} [options.percent]
 * @param {{state: string, recommendedMaxParallelTasks: number}} [options.capacity]
 * @returns {{percent: number, mode: ReturnType<typeof hostBudgetMode>, limit: number, available: number, running: number, draining: boolean}}
 */
export function hostAgentBudget({
  running = getSlotLedger().liveCountSync(),
  launching = getSlotLedger().launchingCountSync(),
  percent = readHostResourcesPolicy().budgetPercent,
  capacity = getSystemLoad({
    runningTaskCount: running,
    launchingTaskCount: launching,
    scanAgents: false,
  }).capacity,
} = {}) {
  let mode = hostBudgetMode(percent);
  let safe = capacity.recommendedMaxParallelTasks;
  let limit = 0;
  if (mode !== 'hold' && capacity.state !== 'constrained' && safe > 0) {
    limit = mode === 'quiet' ? 1 : Math.max(1, Math.floor(safe * percent / 100));
  }
  return {
    percent,
    mode,
    limit,
    available: Math.max(0, limit - running),
    running,
    draining: running > limit,
  };
}

/**
 * @param {ReturnType<typeof getSystemLoad>} load
 * @param {ReturnType<typeof hostAgentBudget>} budget
 */
function compactLoad(load, budget) {
  return {
    cpuCount: load.cpu.count,
    loadRatio1m: Number(load.cpu.loadRatio1m.toFixed(2)),
    availableMemoryBytes: load.memory.availableBytes,
    pressureLevel: load.memory.pressureLevel ?? null,
    swapUsedPct: Number.isFinite(load.memory.swapUsedRatio) ? Math.round(load.memory.swapUsedRatio * 100) : null,
    runningTasks: budget.running,
    parallelLimit: budget.limit,
    state: load.capacity.state,
  };
}

/**
 * What a constrained host was compared with: the memory one more agent needs, else the pressure or swap threshold.
 * @param {ReturnType<typeof getSystemLoad>} load
 * @returns {import('./capacity-wait.js').CapacityLimit|null}
 */
function memoryLimit({ memory }) {
  if (!(memory.deficitForNextTaskBytes > 0)) return memory.constraint ?? null;
  return {
    metric: 'available_mb',
    actual: memory.availableBytes / MIB,
    limit: (memory.reserveBytes + memory.requiredForNextTaskBytes) / MIB,
  };
}

/**
 * @param {string} reason
 * @param {string} message
 * @param {{until?: number|null, load?: object|null, limit?: import('./capacity-wait.js').CapacityLimit|null, now?: number}} [details]
 * @returns {AdmissionRefusal}
 */
export function admissionRefusal(reason, message, {
  until = null,
  load = null,
  limit = null,
  now = Date.now(),
} = {}) {
  return {
    notStarted: true,
    reason,
    waitClass: ADMISSION_WAIT_CLASSES[reason] ?? null,
    message,
    until,
    retryAfterMs: until ? Math.max(0, until - now) : null,
    load,
    limit,
  };
}

/**
 * Decide whether one more agent process may start now.
 *
 * @param {object} [options]
 * @param {number} [options.runningTaskCount] agent tasks this process already runs
 * @param {number} [options.launchingTaskCount] those of them too young to show in the host signals
 * @param {number} [options.maxConcurrent] configured limit, 0 = off
 * @param {number} [options.budgetPercent] current manual share of safe host capacity
 * @param {string|null} [options.provider] provider of the run: it must be enabled, and its 429 cooldown applies
 * @param {string|null} [options.model] a limit of another model does not hold the run
 * @param {() => ReturnType<typeof getSystemLoad>} [options.readLoad] injectable for tests
 * @param {ReturnType<typeof readProviderSettings>} [options.providerSettings]
 * @param {number} [options.now]
 * @returns {{admitted: true, load: object|null} | ({admitted: false} & AdmissionRefusal)}
 */
export function evaluateHostAdmission({
  runningTaskCount = 0,
  launchingTaskCount = 0,
  maxConcurrent = 0,
  budgetPercent = readHostResourcesPolicy().budgetPercent,
  provider = null,
  model = null,
  readLoad = () => getSystemLoad({
    runningTaskCount,
    launchingTaskCount,
    scanAgents: false,
  }),
  providerSettings,
  now = Date.now(),
} = {}) {
  if (provider && !isProviderEnabled(provider, providerSettings ?? readProviderSettings())) {
    return {
      admitted: false,
      ...admissionRefusal('provider_disabled',
        `❌ Provider "${provider}" is disabled on this installation. Task not started; it will not start on this provider.`,
        {
          now,
        }),
      terminal: true,
    };
  }
  if (provider) {
    // The login and quota Claude Code last reported (provider-availability.js): an API key login or
    // extra usage fails this launch instead of queueing it, a used-up quota window waits for its reset.
    let unavailable = availabilityRefusal(provider, {
      now,
      model,
    });
    if (unavailable) {
      return {
        admitted: false,
        ...admissionRefusal(unavailable.reason, unavailable.message, {
          until: unavailable.until,
          now,
        }),
        ...(unavailable.terminal ? { terminal: true } : {}),
      };
    }
  }
  if (maxConcurrent > 0 && runningTaskCount >= maxConcurrent) {
    return {
      admitted: false,
      ...admissionRefusal('concurrency',
        `⚠️ Concurrency limit reached (${runningTaskCount}/${maxConcurrent} active tasks). Task not started; it can start when a task ends.`,
        {
          limit: {
            metric: 'agents',
            actual: runningTaskCount,
            limit: maxConcurrent,
          },
          now,
        }),
    };
  }
  if (process.env.AGENT_POOL_ADMISSION === 'off' && budgetPercent === 100) {
    return {
      admitted: true,
      load: null,
    };
  }

  let load = readLoad();
  let budget = hostAgentBudget({
    running: runningTaskCount,
    percent: budgetPercent,
    capacity: load.capacity,
  });
  let snapshot = compactLoad(load, budget);
  if (budget.mode === 'hold') {
    return {
      admitted: false,
      ...admissionRefusal('host_processes', 'Host budget is 0%. Task not started; raise the budget to resume.', {
        load: snapshot,
        limit: {
          metric: 'budget_agents',
          actual: budget.running,
          limit: budget.limit,
        },
        now,
      }),
    };
  }
  let { capacity } = load;
  if (capacity.state === 'constrained') {
    let reason = capacity.reason === 'memory' ? 'host_memory' : 'host_cpu';
    let detail = reason === 'host_memory'
      ? `${Math.round(load.memory.availableBytes / 1024 / 1024)} MiB available`
      : `load ${snapshot.loadRatio1m} per CPU`;
    return {
      admitted: false,
      ...admissionRefusal(reason,
        `⏸️ Host is constrained (${capacity.reason}: ${detail}). Task not started; it can start when the host recovers.`,
        {
          load: snapshot,
          limit: reason === 'host_memory' ? memoryLimit(load) : {
            metric: 'load_ratio',
            actual: load.cpu.loadRatio1m,
            limit: CONSTRAINED_LOAD_RATIO,
          },
          now,
        }),
    };
  }
  if (!budget.available) {
    return {
      admitted: false,
      ...admissionRefusal('host_processes',
        `⏸️ Host is at its agent limit (${runningTaskCount} running${launchingTaskCount ? `, ${launchingTaskCount} just started` : ''}, limit ${budget.limit} at ${budget.percent}% budget and load ${snapshot.loadRatio1m} per CPU). Task not started; it can start when capacity is free.`,
        {
          load: snapshot,
          limit: {
            metric: 'host_agents',
            actual: budget.running,
            limit: budget.limit,
          },
          now,
        }),
    };
  }
  return {
    admitted: true,
    load: snapshot,
  };
}

/**
 * MCP tool result for a refusal: the text for people and older callers, and the structured
 * refusal in `structuredContent.admission` for callers that wait on it.
 *
 * @param {AdmissionRefusal} refusal
 * @returns {{content: Array<{type: string, text: string}>, isError: true, structuredContent: {admission: AdmissionRefusal}}}
 */
export function admissionRefusalResult(refusal) {
  let admission = {
    ...refusal,
  };
  delete admission.admitted;
  return {
    content: [
      {
        type: 'text',
        text: admission.message,
      },
    ],
    isError: true,
    structuredContent: {
      admission,
    },
  };
}

/**
 * Wait without model calls until `evaluate()` admits: re-check every `recheckMs` (or at the end of a
 * known cooldown), report each new refusal reason once through `onWait`, stop when `isCancelled()` or
 * at once on a terminal refusal (returned as `refusal`).
 *
 * @param {() => ReturnType<typeof evaluateHostAdmission> | Promise<ReturnType<typeof evaluateHostAdmission>>} evaluate
 * @param {object} [options]
 * @param {(refusal: AdmissionRefusal) => void} [options.onWait]
 * @param {() => boolean} [options.isCancelled]
 * @param {number} [options.recheckMs]
 * @param {(ms: number) => Promise<void>} [options.sleep]
 * @returns {Promise<{admitted: boolean, waitedMs: number, cancelled?: boolean, refusal?: AdmissionRefusal}>}
 */
export async function waitForHostAdmission(evaluate, {
  onWait = () => {},
  isCancelled = () => false,
  recheckMs = ADMISSION_RECHECK_MS,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms).unref?.()),
} = {}) {
  let startedAt = Date.now();
  let lastReason = null;
  for (;;) {
    if (isCancelled()) {
      return {
        admitted: false,
        waitedMs: Date.now() - startedAt,
        cancelled: true,
      };
    }
    // A synchronous evaluation stays synchronous: a caller's wake-up registered right after the call
    // must not be missed.
    let decision = evaluate();
    if (typeof decision?.then === 'function') decision = await decision;
    if (decision.admitted) {
      return {
        admitted: true,
        waitedMs: Date.now() - startedAt,
      };
    }
    if (decision.terminal) {
      return {
        admitted: false,
        waitedMs: Date.now() - startedAt,
        refusal: decision,
      };
    }
    if (decision.reason !== lastReason) {
      lastReason = decision.reason;
      onWait(decision);
    }
    let delay = decision.retryAfterMs ? Math.min(Math.max(decision.retryAfterMs, 1_000), recheckMs * 4) : recheckMs;
    await sleep(delay);
  }
}

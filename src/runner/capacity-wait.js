/**
 * The record of one wait for capacity, the same for a board card, an agent task and a registered operation:
 * from when to when, who waited, how often admission was asked, and per reason the readings the decision used
 * with the limit they were compared with. The outer record that holds it (queue entry, waiter, lease, history
 * entry, chat event) names the card, task or lease.
 *
 * Only whitelisted numbers and short codes pass: a message, title, label or command never gets in. A record never
 * stops the admission, start or release it describes: a malformed stored one counts as none, and guardRecord keeps
 * a fault at the record's edge.
 *
 * @module agent-pool/runner/capacity-wait
 */

/** Phases (changes of the reason or limit) one record keeps: the first and the newest ones. */
export const PHASE_LIMIT = 8;

const WAITER_KINDS = [
  'card',
  'agent',
  'operation',
];
const READING_KEYS = [
  'availableMb',
  'pressureLevel',
  'swapUsedPct',
  'loadRatio',
  'cpuCount',
  'runningAgents',
];
/** Limits that are measured, not set: they move at every check, and a wait is not written again for that. */
const MEASURED_LIMITS = [
  'host_agents',
  'requests_ahead',
  'retry_at',
  'cpu_needed',
  'ram_mb_needed',
  'gpu_needed',
  'disk_mb_needed',
];
/** Reasons whose `until` is the end of a provider window; any other one is only the next try. */
const WINDOW_REASONS = [
  'cooldown',
  'quota',
];
const CODE_RE = /^[a-z]+(?:_[a-z]+)*(?::[a-z]+)?$/;
const PROFILE_RE = /^[a-z][a-z0-9_-]*$/;
const MIB = 1024 * 1024;

/**
 * @typedef {object} CapacityLimit
 * @property {string} metric what was compared (available_mb, load_ratio, agents, reset_at, ...)
 * @property {number} [actual]
 * @property {number} [limit]
 */

/**
 * @typedef {object} CapacityWaitPhase
 * @property {string} reason
 * @property {number} at
 * @property {number|null} until null while it is the reason
 * @property {Record<string, number>} readings at `at`
 * @property {CapacityLimit|null} limit
 */

/**
 * @typedef {object} CapacityWait
 * @property {number} startedAt
 * @property {number|null} endedAt null while it waits
 * @property {{kind: string, profile?: string}|null} waiter
 * @property {number} attempts
 * @property {CapacityWaitPhase[]} phases
 * @property {number} [dropped] phases left out between the first and the kept ones
 */

/**
 * @typedef {object} CapacityDecision
 * @property {string} reason
 * @property {CapacityLimit|null} [limit]
 * @property {number|null} [until] end of a known window; the limit when no other is given
 * @property {Record<string, number|null>} [readings]
 * @property {object|null} [load] host snapshot of an agent refusal (host-admission.js)
 */

/** @type {Set<string>} the edges whose fault was reported */
let reported = new Set();

/**
 * Run a step that only reads or writes a wait record: a fault is reported once per edge and never reaches the caller.
 * @template T
 * @param {string} edge
 * @param {() => T} step
 * @param {T|null} [fallback]
 * @returns {T|null}
 */
export function guardRecord(edge, step, fallback = null) {
  try {
    return step();
  } catch (error) {
    if (!reported.has(edge)) {
      reported.add(edge);
      console.error(`[capacity-wait] ${edge}: a wait record failed and is left out (${error.message}). Later faults here are not repeated.`);
    }
    return fallback;
  }
}

/**
 * @param {unknown} value
 * @returns {number|null}
 */
function rounded(value) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 100) / 100 : null;
}

/**
 * @param {unknown} value
 * @param {RegExp} [form]
 * @returns {string|null}
 */
function code(value, form = CODE_RE) {
  return typeof value === 'string' && value.length <= 40 && form.test(value) ? value : null;
}

/**
 * @param {Record<string, unknown>|null|undefined} source
 * @param {string[]} keys
 * @returns {Record<string, number>}
 */
function numbers(source, keys) {
  let result = {};
  for (let key of keys) {
    let value = rounded(source?.[key]);
    if (value !== null) result[key] = value;
  }
  return result;
}

function cleanPhase(phase) {
  let metric = code(phase?.limit?.metric);
  return {
    reason: code(phase?.reason) ?? 'other',
    at: rounded(phase?.at) ?? 0,
    until: rounded(phase?.until),
    readings: numbers(phase?.readings, READING_KEYS),
    limit: metric ? {
      metric,
      ...numbers(phase.limit, ['actual', 'limit']),
    } : null,
  };
}

/**
 * The record with only its whitelisted fields, or null when it is none or malformed.
 * @param {any} wait
 * @returns {CapacityWait|null}
 */
export function cleanCapacityWait(wait) {
  let startedAt = rounded(wait?.startedAt);
  let attempts = rounded(wait?.attempts);
  if (startedAt === null || attempts === null || !Array.isArray(wait.phases)) return null;
  if (wait.phases.some(phase => rounded(phase?.at) === null)) return null;
  let profile = code(wait.waiter?.profile, PROFILE_RE);
  let dropped = rounded(wait.dropped);
  return {
    startedAt,
    endedAt: rounded(wait.endedAt),
    waiter: WAITER_KINDS.includes(wait.waiter?.kind) ? {
      kind: wait.waiter.kind,
      ...(profile ? { profile } : {}),
    } : null,
    attempts,
    phases: wait.phases.map(cleanPhase),
    ...(dropped ? { dropped } : {}),
  };
}

/**
 * The readings of an agent refusal's host snapshot.
 * @param {object|null|undefined} load
 * @returns {Record<string, number|null>}
 */
function loadReadings(load) {
  return {
    availableMb: Number.isFinite(load?.availableMemoryBytes) ? Math.round(load.availableMemoryBytes / MIB) : null,
    pressureLevel: load?.pressureLevel ?? null,
    swapUsedPct: load?.swapUsedPct ?? null,
    loadRatio: load?.loadRatio1m ?? null,
    cpuCount: load?.cpuCount ?? null,
    runningAgents: load?.runningTasks ?? null,
  };
}

/**
 * The readings of the host signals an operation decision used.
 * @param {import('../operations/host-signals.js').HostSignals} signals
 * @returns {Record<string, number|null>}
 */
export function signalReadings(signals) {
  let { pressureLevel } = signals.memory;
  let swapUsed = signals.swap.usedRatio.value;
  return {
    availableMb: signals.memory.availableMb.value,
    pressureLevel: pressureLevel.unit === 'level' ? pressureLevel.value : null,
    swapUsedPct: swapUsed === null ? null : Math.round(swapUsed * 100),
    loadRatio: signals.cpu.loadRatio1m.value,
    cpuCount: signals.cpu.count,
  };
}

/**
 * Whether a repeated refusal says something new: another reason, another thing compared, or another set limit.
 * @param {CapacityWaitPhase|undefined} last
 * @param {CapacityWaitPhase} next
 * @returns {boolean}
 */
function startsPhase(last, next) {
  if (last?.reason !== next.reason || last.limit?.metric !== next.limit?.metric) return true;
  return !MEASURED_LIMITS.includes(next.limit?.metric) && last.limit?.limit !== next.limit?.limit;
}

/**
 * One more refused attempt: starts the record, adds a phase when the refusal says something new, else only counts.
 * @param {CapacityWait|null|undefined} previous a malformed one counts as none
 * @param {CapacityDecision} decision
 * @param {number} now
 * @param {{kind: string, profile?: string}} [waiter]
 * @returns {CapacityWait|null} null only when the record could not be made (guardRecord)
 */
export function continueCapacityWait(previous, decision, now, waiter) {
  return guardRecord('continue', () => {
    let stored = cleanCapacityWait(previous);
    let wait = stored && !stored.endedAt ? stored : {
      startedAt: now,
      waiter: null,
      attempts: 0,
      phases: [],
    };
    let phases = [...wait.phases];
    let last = phases.at(-1);
    // The clock may have been set back.
    let at = Math.max(now, last?.at ?? wait.startedAt);
    let next = cleanPhase({
      reason: decision.reason,
      at,
      readings: decision.readings ?? loadReadings(decision.load),
      limit: decision.limit ?? (decision.until ? {
        metric: WINDOW_REASONS.includes(decision.reason) ? 'reset_at' : 'retry_at',
        actual: now,
        limit: decision.until,
      } : null),
    });
    if (startsPhase(last, next)) {
      if (last) phases[phases.length - 1] = {
        ...last,
        until: at,
      };
      phases.push(next);
    }
    let excess = Math.max(0, phases.length - PHASE_LIMIT);
    phases.splice(1, excess);
    return cleanCapacityWait({
      ...wait,
      waiter: wait.waiter ?? waiter,
      attempts: wait.attempts + 1,
      phases,
      dropped: (wait.dropped ?? 0) + excess,
    });
  });
}

/**
 * Close the record; a closed one keeps its end.
 * @param {CapacityWait|null|undefined} wait
 * @param {number} at
 * @returns {CapacityWait|null} null without a well-formed record
 */
export function endCapacityWait(wait, at) {
  return guardRecord('end', () => {
    let stored = cleanCapacityWait(wait);
    if (!stored || stored.endedAt) return stored;
    let last = stored.phases.at(-1);
    let endedAt = Math.max(at, stored.startedAt, last?.at ?? 0);
    if (last) last.until = endedAt;
    return {
      ...stored,
      endedAt,
    };
  });
}

/**
 * The reason and limit changes of a record so far: a writer reports a wait again only when it grows.
 * @param {CapacityWait|null|undefined} wait
 * @returns {number}
 */
export function phaseCount(wait) {
  return wait ? wait.phases.length + (wait.dropped ?? 0) : 0;
}

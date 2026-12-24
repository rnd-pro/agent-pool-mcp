/**
 * The record of one wait for capacity, the same for a board card, an agent task and a registered operation:
 * from when to when, who waited, how often admission was asked, and per reason the readings the decision used
 * with the limit they were compared with. The outer record that holds it (queue entry, waiter, lease, history
 * entry, chat event) names the card, task or lease.
 *
 * Only whitelisted numbers and short codes pass: a message, title, label or command never gets in.
 *
 * @module agent-pool/runner/capacity-wait
 */

/** Reason changes one record keeps: the first and the newest ones. */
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
const CODE_RE = /^[a-z][a-z0-9_:-]{0,39}$/;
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

/**
 * @param {unknown} value
 * @returns {number|null}
 */
function rounded(value) {
  return typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 100) / 100 : null;
}

/**
 * @param {unknown} value
 * @returns {string|null}
 */
function code(value) {
  return typeof value === 'string' && CODE_RE.test(value) ? value : null;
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
 * The record with only its whitelisted fields, or null when it is none.
 * @param {any} wait
 * @returns {CapacityWait|null}
 */
export function cleanCapacityWait(wait) {
  let startedAt = rounded(wait?.startedAt);
  if (startedAt === null) return null;
  let profile = code(wait.waiter?.profile);
  let dropped = rounded(wait.dropped);
  return {
    startedAt,
    endedAt: rounded(wait.endedAt),
    waiter: WAITER_KINDS.includes(wait.waiter?.kind) ? {
      kind: wait.waiter.kind,
      ...(profile ? { profile } : {}),
    } : null,
    attempts: rounded(wait.attempts) ?? 0,
    phases: (Array.isArray(wait.phases) ? wait.phases : []).map(cleanPhase),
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
 * One more refused attempt: starts the record, adds a phase when the reason changed, else only counts.
 * @param {CapacityWait|null|undefined} previous
 * @param {CapacityDecision} decision
 * @param {number} now
 * @param {{kind: string, profile?: string}} [waiter]
 * @returns {CapacityWait}
 */
export function continueCapacityWait(previous, decision, now, waiter) {
  let wait = previous && !previous.endedAt ? previous : {
    startedAt: now,
    attempts: 0,
    phases: [],
  };
  let phases = [...wait.phases];
  let last = phases.at(-1);
  if (last?.reason !== decision.reason) {
    if (last) phases[phases.length - 1] = {
      ...last,
      until: now,
    };
    phases.push({
      reason: decision.reason,
      at: now,
      until: null,
      readings: decision.readings ?? loadReadings(decision.load),
      limit: decision.limit ?? (decision.until ? {
        metric: 'reset_at',
        actual: now,
        limit: decision.until,
      } : null),
    });
  }
  let excess = Math.max(0, phases.length - PHASE_LIMIT);
  phases.splice(1, excess);
  return cleanCapacityWait({
    ...wait,
    endedAt: null,
    waiter: wait.waiter ?? waiter,
    attempts: wait.attempts + 1,
    phases,
    dropped: (wait.dropped ?? 0) + excess,
  });
}

/**
 * Close the record; a closed one keeps its end.
 * @param {CapacityWait|null|undefined} wait
 * @param {number} at
 * @returns {CapacityWait|null}
 */
export function endCapacityWait(wait, at) {
  if (!wait || wait.endedAt) return wait ?? null;
  let endedAt = Math.max(at, wait.startedAt);
  return cleanCapacityWait({
    ...wait,
    endedAt,
    phases: wait.phases.map((phase, index) => index === wait.phases.length - 1 ? {
      ...phase,
      until: Math.max(endedAt, phase.at),
    } : phase),
  });
}

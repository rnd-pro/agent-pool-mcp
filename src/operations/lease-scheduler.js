/**
 * Operation admission: which waiting operation leases may start now. Pure functions over the leases, the
 * host signals and the policy, so every process decides the same way inside the ledger lock, and tests
 * decide with injected metrics.
 *
 * Capacity (per dimension, no fixed count of heavy operations):
 * - CPU cores: CPU count x cpuLoadTarget minus the reserve; measured load that granted leases do not
 *   explain (load minus the cores of leases past their ramp window) is external work and is subtracted;
 * - memory: total minus the reserve, by reservation accounting, and never more than measured available
 *   memory minus the reserve and minus leases still ramping up; above the pressure threshold, or the
 *   swap threshold while the system reports pressure (host-capacity.js), no
 *   lease that needs memory starts, except that high swap alone lets a light one start in its lane when the available
 *   memory covers it;
 * - GPU: one share; a measured utilization at gpuBusyPct holds GPU leases;
 * - disk: measured free space minus the reserve and the expected writes of active leases;
 * - exclusive keys (the shared browser): one holder at a time.
 * The manual share scales both lanes after reserves. A reduction leaves active leases in place.
 * A missing metric falls back to reservation accounting for its dimension and a wait on it says
 * `metric_unknown:<dimension>`; it never blocks for good. A request larger than the whole budget is
 * clamped to it, so it runs alone instead of never.
 *
 * Order: nested requests first (an operation of a running parent never deadlocks behind new work), then
 * priority raised by one step per agingMs waited, then the project with the smaller dominant share of
 * CPU or memory, then the oldest request. The first waiter that does not fit is the head; later waiters may
 * backfill, but once the head has waited agingMs, only where they take nothing the head still needs.
 * Light operations use a bounded light lane beside the main budget, so they keep moving while heavy work
 * waits, and heavy work is never starved by them.
 *
 * @module agent-pool/operations/lease-scheduler
 */
import { ACTIVE_STATES, DIMENSIONS, activeSince, computeCapacity, sumVectors } from './host-capacity.js';
import { hostBudgetMode } from './profiles.js';

export { ACTIVE_STATES, computeCapacity, memoryConstraint } from './host-capacity.js';

/** Wait reasons of an operation lease. */
export const OPERATION_WAIT_REASONS = Object.freeze([
  'host_cpu',
  'host_memory',
  'host_gpu',
  'disk_space',
  'exclusive_held',
  'queued',
  'metric_unknown',
]);

const DIMENSION_REASONS = {
  cpu: 'host_cpu',
  ramMb: 'host_memory',
  gpu: 'host_gpu',
  diskMb: 'disk_space',
};

const DIMENSION_LABELS = {
  cpu: 'cpu',
  ramMb: 'memory',
  gpu: 'gpu',
  diskMb: 'disk',
};

/** What a dimension's need is compared with its free amount as, in a wait's `limit`. */
const NEED_METRICS = {
  cpu: 'cpu_needed',
  ramMb: 'ram_mb_needed',
  gpu: 'gpu_needed',
  diskMb: 'disk_mb_needed',
};

/** Load per CPU from which the light lane holds too (the host is constrained). */
const CONSTRAINED_LOAD_RATIO = 1.5;

/**
 * @typedef {import('./profiles.js').ResourceVector} ResourceVector
 * @typedef {import('./profiles.js').HostResourcesPolicy} HostResourcesPolicy
 * @typedef {import('./host-signals.js').HostSignals} HostSignals
 */

/**
 * @typedef {object} WaitState
 * @property {string} reason one of OPERATION_WAIT_REASONS
 * @property {string|null} dimension the dimension that does not fit (cpu, memory, gpu, disk), or the key
 * @property {string} detail short human-readable cause
 * @property {import('../runner/capacity-wait.js').CapacityLimit} limit what the decision compared
 * @property {Array<{leaseId: string, taskId: string|null, project: string|null, since: number|null}>} blockedBy
 * @property {number} position 1-based place in the admission order
 */

/**
 * Each project's dominant share of the main CPU or memory budget.
 * @param {object[]} leases the leases that hold resources
 * @param {{cpu: number, ramMb: number}} budget
 * @returns {Map<string|null, number>}
 */
export function projectShares(leases, budget) {
  let shares = new Map();
  for (let lease of leases) {
    let key = lease.project ?? null;
    let entry = shares.get(key) ?? {
      cpu: 0,
      ramMb: 0,
    };
    entry.cpu += Number(lease.vector?.cpu) || 0;
    entry.ramMb += Number(lease.vector?.ramMb) || 0;
    shares.set(key, entry);
  }
  let dominant = new Map();
  for (let [key, entry] of shares) {
    let cpu = budget.cpu > 0 ? entry.cpu / budget.cpu : 0;
    let ram = Number.isFinite(budget.ramMb) && budget.ramMb > 0 ? entry.ramMb / budget.ramMb : 0;
    dominant.set(key, Math.max(cpu, ram));
  }
  return dominant;
}

/**
 * @param {object} lease
 * @param {number} now
 * @param {number} agingMs
 * @returns {number}
 */
export function effectivePriority(lease, now, agingMs) {
  return (Number(lease.priority) || 0) + Math.floor(Math.max(0, now - lease.requestedAt) / agingMs);
}

/**
 * Admission order of waiting leases.
 * @param {object[]} waiters
 * @param {Map<string|null, number>} shares
 * @param {number} now
 * @param {number} agingMs
 * @returns {object[]}
 */
export function orderWaiters(waiters, shares, now, agingMs) {
  return [...waiters].sort((a, b) => {
    if (Boolean(a.nested) !== Boolean(b.nested)) return a.nested ? -1 : 1;
    let pa = effectivePriority(a, now, agingMs);
    let pb = effectivePriority(b, now, agingMs);
    if (pa !== pb) return pb - pa;
    let sa = shares.get(a.project ?? null) ?? 0;
    let sb = shares.get(b.project ?? null) ?? 0;
    if (sa !== sb) return sa - sb;
    if (a.requestedAt !== b.requestedAt) return a.requestedAt - b.requestedAt;
    return a.leaseId < b.leaseId ? -1 : a.leaseId > b.leaseId ? 1 : 0;
  });
}

/**
 * A request may consume the entire manual share when it fits the physical headroom. In particular,
 * shrinking the share must never make a build fit into less measured RAM or disk than it requires.
 * @param {object} lease
 * @param {ReturnType<typeof computeCapacity>} capacity
 * @param {ReturnType<typeof computeCapacity>['headroom']} headroom
 * @returns {{cpu: number, ramMb: number, gpu: number, diskMb: number}}
 */
function needOf(lease, capacity, headroom) {
  let { budget } = capacity;
  let cpu = Math.min(Number(lease.vector?.cpu) || 0, capacity.mainCpuBudget);
  let ramMb = Math.min(Number(lease.vector?.ramMb) || 0, capacity.mainRamBudget);
  let diskMb = Number(lease.vector?.diskMb) || 0;
  return {
    cpu: cpu > headroom.cpu ? cpu : Math.min(cpu, budget.cpu),
    ramMb: ramMb > headroom.ramMb ? ramMb : Math.min(ramMb, budget.ramMb),
    gpu: Math.min(Number(lease.vector?.gpu) || 0, budget.gpu),
    diskMb: diskMb > headroom.diskMb ? diskMb : Math.min(diskMb, budget.diskMb),
  };
}

/**
 * The need of a waiter past the aging limit while the load is below the CPU count and the main lane is empty, or holds
 * only services that ran longer than that limit with less than half of its cores: they do not end by themselves, so
 * neither they nor external load can keep it waiting for good, and it takes the free cores it finds. Work that ends
 * keeps the budget strict. Memory, disk, GPU and exclusive keys still have to fit.
 * @param {ReturnType<typeof needOf>} need
 * @param {{cpu: number}} free
 * @param {ReturnType<typeof computeCapacity>} capacity
 * @param {object[]} activeLeases
 * @param {{waitedMs: number, now: number, agingMs: number}} time
 * @returns {ReturnType<typeof needOf>}
 */
function relaxCpuNeed(need, free, capacity, activeLeases, { waitedMs, now, agingMs }) {
  let main = activeLeases.filter(lease => lease.lane !== 'light' && lease.vector?.cpu > 0);
  let lasting = main.every(lease => isService(lease, activeLeases) && now - activeSince(lease) >= agingMs)
    && sumVectors(main).cpu < capacity.budget.cpu / 2;
  if (waitedMs < agingMs || (main.length && !lasting) || capacity.loadRatio === null || capacity.loadRatio >= 1) return need;
  return {
    ...need,
    cpu: Math.min(need.cpu, Math.max(0, free.cpu)),
  };
}

/**
 * @param {object} lease
 * @param {object[]} activeLeases
 * @returns {boolean} a dev server whose reservation no other operation uses
 */
function isService(lease, activeLeases) {
  return lease.profile === 'dev-server' && !lease.inheritedFrom && !activeLeases.some(other => other.within === lease.leaseId);
}

function blockerOf(lease) {
  return {
    leaseId: lease.leaseId,
    taskId: lease.taskId ?? null,
    project: lease.project ?? null,
    since: lease.grantedAt ?? null,
  };
}

/**
 * Why `lease` does not fit `free` now, or null when it fits.
 * @param {object} lease
 * @param {ReturnType<typeof needOf>} need
 * @param {{cpu: number, ramMb: number, gpu: number, diskMb: number}} free
 * @param {ReturnType<typeof computeCapacity>} capacity
 * @param {object[]} activeLeases
 * @returns {Omit<WaitState, 'position'>|null}
 */
function misfit(lease, need, free, capacity, activeLeases) {
  for (let key of lease.vector?.exclusive ?? []) {
    let holder = capacity.held.get(key);
    if (holder && holder.leaseId !== lease.leaseId) {
      return {
        reason: 'exclusive_held',
        dimension: key,
        detail: `${key} is held by ${holder.taskId ?? holder.leaseId}`,
        limit: {
          metric: 'exclusive_holders',
          actual: 1,
          limit: 1,
        },
        blockedBy: [blockerOf(holder)],
      };
    }
  }
  if (need.ramMb > 0 && capacity.memoryConstrained) {
    return {
      reason: 'host_memory',
      dimension: 'memory',
      ...capacity.memoryConstrained,
      blockedBy: [],
    };
  }
  if (need.gpu > 0 && capacity.gpuBusy) {
    return {
      reason: 'host_gpu',
      dimension: 'gpu',
      ...capacity.gpuBusy,
      blockedBy: [],
    };
  }
  for (let dim of DIMENSIONS) {
    if (need[dim] <= free[dim] + 1e-9) continue;
    let label = DIMENSION_LABELS[dim];
    let blockedBy = activeLeases.filter(other => (Number(other.vector?.[dim]) || 0) > 0).map(blockerOf);
    let limit = {
      metric: NEED_METRICS[dim],
      actual: need[dim],
      limit: free[dim],
    };
    if (capacity.unknown.has(dim)) {
      return {
        reason: 'metric_unknown',
        dimension: label,
        detail: `${label} metric unavailable; decided by reservation accounting (${formatAmount(dim, need[dim])} needed, ${formatAmount(dim, free[dim])} free)`,
        limit,
        blockedBy,
      };
    }
    return {
      reason: DIMENSION_REASONS[dim],
      dimension: label,
      detail: `${formatAmount(dim, need[dim])} needed, ${formatAmount(dim, Math.max(0, free[dim]))} free`,
      limit,
      blockedBy,
    };
  }
  return null;
}

/**
 * The wait of a light request that high swap keeps out of the main lane: what the light lane misses, and the swap.
 * @param {Omit<WaitState, 'position'>} swap
 * @param {Omit<WaitState, 'position'>|null} lane null when only the CPU load closes the lane
 * @returns {Omit<WaitState, 'position'>}
 */
function lightWait(swap, lane) {
  let missing = lane?.detail ?? 'the CPU load is too high';
  return {
    ...(lane ?? swap),
    detail: `light lane: ${missing}${lane?.dimension === 'memory' ? ' after the reserve' : ''} (${swap.detail})`,
  };
}

function formatAmount(dim, value) {
  if (!Number.isFinite(value)) return 'unbounded';
  if (dim === 'cpu') return `${Math.round(value * 10) / 10} cores`;
  if (dim === 'gpu') return `${Math.round(value * 100)}% GPU`;
  return `${Math.round(value)} MB`;
}

/**
 * Does granting `candidate` take something the starving head still needs?
 * @param {ReturnType<typeof needOf>} candidate
 * @param {object} candidateLease
 * @param {ReturnType<typeof needOf>} head
 * @param {object} headLease
 * @param {{cpu: number, ramMb: number, gpu: number, diskMb: number}} free
 * @returns {boolean}
 */
function takesFromHead(candidate, candidateLease, head, headLease, free) {
  let headKeys = new Set(headLease.vector?.exclusive ?? []);
  if ((candidateLease.vector?.exclusive ?? []).some(key => headKeys.has(key))) return true;
  return DIMENSIONS.some(dim => head[dim] > 0 && candidate[dim] > 0 && free[dim] - candidate[dim] < head[dim]);
}

/**
 * Decide the waiting leases: which are granted now (and in which lane), and the wait state of the rest.
 *
 * @param {object[]} leases every lease (any state)
 * @param {HostSignals} signals
 * @param {HostResourcesPolicy} policy
 * @param {number} now
 * @returns {{grants: Array<{leaseId: string, lane: 'main'|'light'}>, waits: Record<string, WaitState>, capacity: ReturnType<typeof computeCapacity>}}
 */
export function planGrants(leases, signals, policy, now) {
  let capacity = computeCapacity(signals, policy, leases, now);
  let mode = hostBudgetMode(policy.budgetPercent);
  let headroom = { ...capacity.headroom };
  let free = {
    ...capacity.free,
  };
  let laneFree = {
    ...capacity.laneFree,
  };
  let activeLeases = leases.filter(lease => ACTIVE_STATES.includes(lease.state));
  let waiters = leases.filter(lease => lease.state === 'waiting' && !lease.cancelRequestedAt);
  let grants = [];
  let waits = {};
  let head = null;
  let headNeed = null;
  let headStarving = false;
  let laneOpen = !(capacity.loadRatio !== null && capacity.loadRatio >= CONSTRAINED_LOAD_RATIO);
  // Used swap says little about the memory left, so a light request goes by the memory available now.
  let laneCapacity = capacity.memoryConstrained?.limit.metric === 'swap_pct' && !capacity.unknown.has('ramMb')
    ? {
      ...capacity,
      memoryConstrained: null,
    } : capacity;
  let grant = (lease, lane, need) => {
    grants.push({
      leaseId: lease.leaseId,
      lane,
    });
    let pool = lane === 'light' ? laneFree : free;
    for (let dim of DIMENSIONS) pool[dim] -= need[dim];
    let other = lane === 'light' ? free : laneFree;
    other.diskMb -= need.diskMb;
    headroom.diskMb -= Number(lease.vector?.diskMb) || 0;
    headroom.ramMb -= Number(lease.vector?.ramMb) || 0;
    other.ramMb = Math.min(other.ramMb, headroom.ramMb);
    for (let key of lease.vector?.exclusive ?? []) capacity.held.set(key, lease);
    activeLeases.push({
      ...lease,
      lane,
      grantedAt: now,
    });
  };
  let position = 0;
  let remaining = waiters;
  // Re-ordered after each decision: a grant raises its project's share, so the next free capacity goes to
  // the project with the smaller share.
  while (remaining.length) {
    let [lease, ...rest] = orderWaiters(remaining, projectShares(activeLeases, capacity.budget), now, policy.agingMs);
    remaining = rest;
    if (mode === 'hold' || (mode === 'quiet' && activeLeases.length && !lease.nested)) {
      waits[lease.leaseId] = {
        reason: 'queued',
        dimension: null,
        detail: mode === 'hold' ? 'Host budget is 0%' : 'Quiet host budget allows one operation at a time',
        limit: {
          metric: 'operations',
          actual: activeLeases.length,
          limit: mode === 'hold' ? 0 : 1,
        },
        blockedBy: mode === 'hold' ? [] : activeLeases.map(blockerOf),
        position: ++position,
      };
      continue;
    }
    let need = needOf(lease, capacity, headroom);
    let laneProblem = lease.light ? misfit(lease, need, laneFree, laneCapacity, activeLeases) : null;
    if (lease.light && laneOpen && !laneProblem) {
      grant(lease, 'light', need);
      continue;
    }
    need = relaxCpuNeed(need, free, capacity, activeLeases, {
      waitedMs: now - lease.requestedAt,
      now,
      agingMs: policy.agingMs,
    });
    let problem = misfit(lease, need, free, capacity, activeLeases);
    if (!problem && (!head || !headStarving || !takesFromHead(need, lease, headNeed, head, free))) {
      grant(lease, 'main', need);
      continue;
    }
    if (problem && lease.light && laneCapacity !== capacity) problem = lightWait(problem, laneProblem);
    position += 1;
    if (!head) {
      head = lease;
      headNeed = need;
      headStarving = now - lease.requestedAt >= policy.agingMs;
    }
    waits[lease.leaseId] = problem
      ? {
        ...problem,
        position,
      }
      : {
        reason: 'queued',
        dimension: null,
        detail: `held for ${head.taskId ?? head.leaseId}, which has waited longer than the aging limit`,
        limit: {
          metric: 'requests_ahead',
          actual: position - 1,
          limit: 0,
        },
        blockedBy: [blockerOf(head)],
        position,
      };
  }
  return {
    grants,
    waits,
    capacity,
  };
}

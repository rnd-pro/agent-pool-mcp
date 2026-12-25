/**
 * Free capacity of the host for operation leases: the budget less what active leases reserve and what other work uses
 * (the rules are in lease-scheduler.js, which decides with it).
 *
 * @module agent-pool/operations/host-capacity
 */
import { isKnown } from './host-signals.js';
import { mainCpuBudget as mainCpuBudgetOf } from './profiles.js';

/** Lease states that hold resources. */
export const ACTIVE_STATES = Object.freeze(['granted', 'running', 'cleanup', 'orphaned']);

export const DIMENSIONS = [
  'cpu',
  'ramMb',
  'gpu',
  'diskMb',
];

/** macOS pressure level of a host without memory pressure. */
const NORMAL_PRESSURE_LEVEL = 1;
/** macOS pressure level of a warning: the system compresses or swaps, but may still have available pages. */
const PRESSURE_WARNING_LEVEL = 2;

/**
 * @typedef {import('./profiles.js').ResourceVector} ResourceVector
 * @typedef {import('./profiles.js').HostResourcesPolicy} HostResourcesPolicy
 * @typedef {import('./host-signals.js').HostSignals} HostSignals
 */

/**
 * What constrains memory beyond the available-pages figure (pressure level or used swap), or null.
 * The pressure threshold applies to the macOS level signal only. Below it the available-pages figure decides;
 * without that figure the warning level constrains too. macOS grows its swap file on demand and keeps it after the
 * pressure has gone, so its used share says nothing while the kernel reports normal pressure; where the swap size is
 * fixed (Linux), or the level is unknown, the share always counts.
 *
 * @param {HostSignals} signals
 * @param {{pressureHighLevel: number, swapHighRatio: number}} policy
 * @returns {{detail: string, limit: import('../runner/capacity-wait.js').CapacityLimit}|null}
 */
export function memoryConstraint(signals, policy) {
  let pressure = signals.memory.pressureLevel;
  let threshold = isKnown(signals.memory.availableMb)
    ? policy.pressureHighLevel
    : Math.min(policy.pressureHighLevel, PRESSURE_WARNING_LEVEL);
  if (isKnown(pressure) && pressure.unit === 'level' && pressure.value >= threshold) {
    return {
      detail: `memory pressure level ${pressure.value}`,
      limit: {
        metric: 'pressure_level',
        actual: pressure.value,
        limit: threshold,
      },
    };
  }
  if (isKnown(pressure) && pressure.unit === 'level' && pressure.value === NORMAL_PRESSURE_LEVEL) return null;
  let swap = signals.swap.usedRatio;
  if (isKnown(swap) && swap.value >= policy.swapHighRatio) {
    return {
      detail: `swap ${Math.round(swap.value * 100)}% used`,
      limit: {
        metric: 'swap_pct',
        actual: swap.value * 100,
        limit: policy.swapHighRatio * 100,
      },
    };
  }
  return null;
}

export function sumVectors(leases, filter = () => true) {
  let total = {
    cpu: 0,
    ramMb: 0,
    gpu: 0,
    diskMb: 0,
  };
  for (let lease of leases) {
    if (!filter(lease)) continue;
    for (let dim of DIMENSIONS) total[dim] += Number(lease.vector?.[dim]) || 0;
  }
  return total;
}

/**
 * @param {object} lease
 * @returns {number}
 */
export function activeSince(lease) {
  return lease.startedAt ?? lease.grantedAt ?? lease.requestedAt;
}

/**
 * Free capacity of the main budget and the light lane, with what is unknown.
 *
 * @param {HostSignals} signals
 * @param {HostResourcesPolicy} policy
 * @param {object[]} leases every lease (any state)
 * @param {number} now
 */
export function computeCapacity(signals, policy, leases, now) {
  let active = leases.filter(lease => ACTIVE_STATES.includes(lease.state));
  let main = sumVectors(active, lease => lease.lane !== 'light');
  let lane = sumVectors(active, lease => lease.lane === 'light');
  let ramping = sumVectors(active, lease => now - activeSince(lease) < policy.rampMs);
  let ramped = sumVectors(active, lease => now - activeSince(lease) >= policy.rampMs);
  let unknown = new Set();

  let mainCpuBudget = mainCpuBudgetOf(policy, signals.cpu.count);
  let externalCpu = 0;
  if (isKnown(signals.cpu.load1m)) externalCpu = Math.max(0, signals.cpu.load1m.value - ramped.cpu);
  else unknown.add('cpu');
  let loadRatio = isKnown(signals.cpu.loadRatio1m) ? signals.cpu.loadRatio1m.value : null;

  let ramBudget = isKnown(signals.memory.totalMb) ? Math.max(0, signals.memory.totalMb.value - policy.reserve.ramMb) : Infinity;
  let mainRamBudget = Math.max(1, ramBudget - policy.lightLane.ramMb);
  let measuredRam = Infinity;
  if (isKnown(signals.memory.availableMb)) measuredRam = signals.memory.availableMb.value - policy.reserve.ramMb - ramping.ramMb;
  else unknown.add('ramMb');

  let memoryConstrained = memoryConstraint(signals, policy);

  let gpuBusy = null;
  if (isKnown(signals.gpu.utilizationPct)) {
    if (signals.gpu.utilizationPct.value >= policy.gpuBusyPct) {
      gpuBusy = {
        detail: `GPU ${signals.gpu.utilizationPct.value}% busy`,
        limit: {
          metric: 'gpu_pct',
          actual: signals.gpu.utilizationPct.value,
          limit: policy.gpuBusyPct,
        },
      };
    }
  } else unknown.add('gpu');

  let diskBudget = Infinity;
  if (isKnown(signals.disk.freeMb)) diskBudget = Math.max(0, signals.disk.freeMb.value - policy.reserve.diskMb);
  else unknown.add('diskMb');

  let share = policy.budgetPercent / 100;
  let budget = {
    cpu: mainCpuBudget * share,
    ramMb: share ? mainRamBudget * share : 0,
    gpu: share,
    diskMb: share ? diskBudget * share : 0,
  };
  let headroom = {
    cpu: mainCpuBudget - externalCpu,
    ramMb: measuredRam,
    diskMb: diskBudget - main.diskMb - lane.diskMb,
  };
  let free = {
    cpu: Math.min(budget.cpu, headroom.cpu) - main.cpu,
    ramMb: Math.min(budget.ramMb - main.ramMb, measuredRam),
    gpu: gpuBusy ? 0 : budget.gpu - main.gpu - lane.gpu,
    diskMb: budget.diskMb - main.diskMb - lane.diskMb,
  };
  let laneFree = {
    cpu: policy.lightLane.cpu * share - lane.cpu,
    ramMb: Math.min(policy.lightLane.ramMb * share - lane.ramMb, measuredRam),
    gpu: 0,
    diskMb: free.diskMb,
  };
  let held = new Map();
  for (let lease of active) {
    for (let key of lease.vector?.exclusive ?? []) held.set(key, lease);
  }
  return {
    budget,
    headroom,
    mainCpuBudget,
    mainRamBudget,
    free,
    laneFree,
    used: main,
    laneUsed: lane,
    externalCpu,
    loadRatio,
    memoryConstrained,
    gpuBusy,
    unknown,
    held,
  };
}

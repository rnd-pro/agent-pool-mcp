/**
 * Read-only view of host resources for `agent-pool op status` and the Portal's Runtime Control: host
 * signals, the budget, active leases with their process ownership, waiters in admission order with their
 * reasons, the bounded history, the agent slots and the Sandbox backend's host probe. Reads the ledger without
 * its lock and writes nothing to it (the probe, cached per process, compiles a probe profile in the system temp
 * folder once).
 *
 * @module agent-pool/operations/snapshot
 */
import { OperationLedger, publicLease } from './operation-ledger.js';
import { ACTIVE_STATES, computeCapacity } from './lease-scheduler.js';
import { sandboxBackend } from '../isolation/sandbox/sandbox-backend.js';
import { hostAgentBudget } from '../runner/host-admission.js';
import { isLaunching } from '../runner/slot-ledger.js';
import { getSystemLoad } from '../runner/process-manager.js';

function round(value, digits = 1) {
  if (!Number.isFinite(value)) return null;
  let scale = 10 ** digits;
  return Math.round(value * scale) / scale;
}

/**
 * @param {object} [options]
 * @param {OperationLedger} [options.operations]
 * @param {number} [options.historyLimit] newest entries returned
 * @param {number} [options.now]
 * @param {import('../isolation/sandbox/sandbox-backend.js').SandboxBackend} [options.backend]
 * @returns {object}
 */
export function hostResourcesSnapshot({ operations = new OperationLedger(), historyLimit = 50, now = Date.now(), backend = sandboxBackend() } = {}) {
  let signals = operations.signals();
  let policy = operations.policy();
  let data = operations.read();
  let leases = Object.values(data.operations);
  let capacity = computeCapacity(signals, policy, leases, now);
  let active = leases.filter(lease => ACTIVE_STATES.includes(lease.state)).map(publicLease)
    .sort((a, b) => (a.grantedAt ?? 0) - (b.grantedAt ?? 0));
  let waiting = leases.filter(lease => lease.state === 'waiting').map(publicLease)
    .sort((a, b) => (a.wait?.position ?? Infinity) - (b.wait?.position ?? Infinity) || a.requestedAt - b.requestedAt);
  let history = operations.history().slice(-historyLimit).reverse();
  let slots = Object.values(data.slots);
  let launching = slots.filter(slot => isLaunching(slot.reservedAt, now)).length;
  return {
    sampledAt: signals.sampledAt,
    host: operations.host,
    signals,
    budget: hostAgentBudget({
      running: slots.length,
      launching,
      percent: policy.budgetPercent,
      capacity: getSystemLoad({
        runningTaskCount: slots.length,
        launchingTaskCount: launching,
        scanAgents: false,
        signals,
      }).capacity,
    }),
    policy: {
      reserve: policy.reserve,
      lightLane: policy.lightLane,
      cpuLoadTarget: policy.cpuLoadTarget,
      agingMs: policy.agingMs,
      heartbeatMs: policy.heartbeatMs,
      pressureHighLevel: policy.pressureHighLevel,
      swapHighRatio: policy.swapHighRatio,
      agentAdmission: policy.agentAdmission,
      profiles: policy.profiles,
    },
    capacity: {
      budget: {
        cpu: round(capacity.budget.cpu),
        ramMb: round(capacity.budget.ramMb, 0),
        gpu: round(capacity.budget.gpu, 2),
        diskMb: round(capacity.budget.diskMb, 0),
      },
      free: {
        cpu: round(capacity.free.cpu),
        ramMb: round(capacity.free.ramMb, 0),
        gpu: round(capacity.free.gpu, 2),
        diskMb: round(capacity.free.diskMb, 0),
      },
      laneFree: {
        cpu: round(capacity.laneFree.cpu),
        ramMb: round(capacity.laneFree.ramMb, 0),
      },
      externalCpu: round(capacity.externalCpu),
      memoryConstrained: capacity.memoryConstrained?.detail ?? null,
      gpuBusy: capacity.gpuBusy?.detail ?? null,
      unknown: [...capacity.unknown],
      exclusiveHeld: Object.fromEntries([...capacity.held].map(([key, lease]) => [key, lease.leaseId])),
    },
    sandbox: backend.probe(),
    leases: active,
    waiting,
    history,
    agents: {
      slots: slots.length,
      byProject: slots.reduce((counts, slot) => {
        let key = slot.project ?? '';
        counts[key] = (counts[key] ?? 0) + 1;
        return counts;
      }, {}),
      waiters: Object.keys(data.waiters).length,
    },
  };
}

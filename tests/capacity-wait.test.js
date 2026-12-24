// Every wait for capacity is one record with the reason, the readings and the limit of the decision, for agents
// and for registered operations, also over a restart. Metrics, clock and processes are injected.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { injectedSignals } from '../src/operations/host-signals.js';
import { ADOPTION_WINDOW_MS, OperationLedger, publicLease } from '../src/operations/operation-ledger.js';
import { resolveHostResourcesPolicy, resolveVector } from '../src/operations/profiles.js';
import { admitAgent, adoptOrphanWaiters, releaseAgent, writeWaiterSpec } from '../src/runner/admission-queue.js';
import { cleanCapacityWait, continueCapacityWait, endCapacityWait, PHASE_LIMIT } from '../src/runner/capacity-wait.js';
import { admissionRefusal, evaluateHostAdmission } from '../src/runner/host-admission.js';
import { getSystemLoad } from '../src/runner/process-manager.js';
import { SlotLedger } from '../src/runner/slot-ledger.js';
import { cancelTask, createTask, getTask } from '../src/tools/results.js';
import { startWhenAdmitted } from '../src/tools/task-admission.js';

const START = 1_000_000;
const DEAD_PID = 2147483646;
const HOST = {
  cpuCount: 10,
  load1m: 2,
  totalMb: 24576,
  availableMb: 20000,
  pressureLevel: 1,
  swapTotalMb: 1000,
  swapUsedMb: 200,
  gpuUtilizationPct: 0,
  diskFreeMb: 100_000,
};

describe('capacity wait form', () => {
  it('keeps one phase per reason change, counts every attempt and closes once', () => {
    let refusal = (reason, actual) => ({
      reason,
      limit: {
        metric: 'agents',
        actual,
        limit: 4,
      },
      readings: {
        loadRatio: 0.5,
      },
    });
    let wait = continueCapacityWait(null, refusal('concurrency', 4), 10, { kind: 'agent' });
    wait = continueCapacityWait(wait, refusal('concurrency', 5), 20);
    wait = continueCapacityWait(wait, refusal('host_cpu', 6), 30);
    wait = endCapacityWait(wait, 45);
    assert.deepEqual(endCapacityWait(wait, 99), wait, 'a closed wait keeps its end');
    assert.equal(wait.attempts, 3);
    assert.deepEqual([wait.startedAt, wait.endedAt], [10, 45]);
    assert.deepEqual(wait.phases.map(phase => [phase.reason, phase.at, phase.until, phase.limit.actual]), [
      ['concurrency', 10, 30, 4],
      ['host_cpu', 30, 45, 6],
    ]);
  });

  it('stays bounded when the reason keeps changing', () => {
    let wait = null;
    for (let turn = 0; turn < 40; turn += 1) {
      wait = continueCapacityWait(wait, { reason: turn % 2 ? 'host_cpu' : 'host_memory' }, turn);
    }
    assert.equal(wait.phases.length, PHASE_LIMIT);
    assert.equal(wait.dropped, 40 - PHASE_LIMIT);
    assert.equal(wait.phases[0].at, 0);
    assert.equal(wait.phases.at(-1).at, 39);
  });

  it('keeps only codes and numbers', () => {
    let clean = cleanCapacityWait({
      startedAt: 1,
      endedAt: null,
      attempts: 1,
      note: 'secret-value',
      waiter: {
        kind: 'agent',
        profile: 'token secret-value',
        title: 'secret-value',
      },
      phases: [{
        reason: 'failed: secret-value',
        at: 1,
        until: null,
        message: 'secret-value',
        readings: {
          loadRatio: 'secret-value',
          command: 'secret-value',
          cpuCount: 10,
        },
        limit: {
          metric: 'secret-value here',
          actual: 'secret-value',
          limit: 1,
        },
      }],
    });
    assert.equal(JSON.stringify(clean).includes('secret'), false);
    assert.equal(clean.phases[0].reason, 'other');
    assert.deepEqual(clean.phases[0].readings, { cpuCount: 10 });
    assert.equal(cleanCapacityWait(null), null);
    assert.equal(cleanCapacityWait({ startedAt: 'x' }), null);
  });
});

describe('capacity waits of agents', () => {
  let dir;
  let clock;
  let ledger;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capacity-wait-agent-'));
    clock = START;
    ledger = new SlotLedger({ dir, now: () => clock });
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function hostWith(metrics, budgetPercent = 100) {
    return options => evaluateHostAdmission({
      ...options,
      provider: null,
      budgetPercent,
      readLoad: () => getSystemLoad({
        runningTaskCount: options.runningTaskCount,
        launchingTaskCount: options.launchingTaskCount,
        scanAgents: false,
        agentAdmission: 'memory',
        signals: injectedSignals({ ...HOST, ...metrics }),
      }),
    });
  }

  let refused = (reason, extra) => () => ({
    admitted: false,
    ...admissionRefusal(reason, 'Fixture text that must not be stored.', { ...extra, now: clock }),
  });

  const CASES = [
    ['host_memory by free memory', 'host_memory', { metrics: { availableMb: 900 } }, { metric: 'available_mb', actual: 900, limit: 1024 }, { availableMb: 900 }],
    ['host_memory by pressure', 'host_memory', { metrics: { pressureLevel: 4 } }, { metric: 'pressure_level', actual: 4, limit: 4 }, { pressureLevel: 4 }],
    ['host_memory by swap', 'host_memory', { metrics: { pressureLevel: 2, swapUsedMb: 950 } }, { metric: 'swap_pct', actual: 95, limit: 90 }, { swapUsedPct: 95 }],
    ['host_cpu', 'host_cpu', { metrics: { load1m: 16 } }, { metric: 'load_ratio', actual: 1.6, limit: 1.5 }, { loadRatio: 1.6, cpuCount: 10 }],
    ['host_processes', 'host_processes', { metrics: {}, budgetPercent: 1, holders: 1 }, { metric: 'agents', actual: 1, limit: 1 }, { runningAgents: 1 }],
    ['concurrency', 'concurrency', { metrics: {}, holders: 2, request: { maxConcurrent: 2 } }, { metric: 'agents', actual: 2, limit: 2 }, {}],
    ['group_capacity', 'group_capacity', { metrics: {}, holders: 1, request: { groupKey: 'g', groupLimit: 1 } }, { metric: 'group_agents', actual: 1, limit: 1 }, {}],
    ['quota', 'quota', { evaluate: refused('quota', { until: START + 5000 }) }, { metric: 'reset_at', actual: START, limit: START + 5000 }, {}],
    ['cooldown', 'cooldown', { evaluate: refused('cooldown', { until: START + 9000 }) }, { metric: 'reset_at', actual: START, limit: START + 9000 }, {}],
  ];
  for (let [name, reason, setup, limit, readings] of CASES) {
    it(`records ${name} once, with its readings, over a restart`, async () => {
      let evaluate = setup.evaluate ?? hostWith(setup.metrics, setup.budgetPercent);
      let free = () => ({ admitted: true, load: null });
      for (let index = 0; index < (setup.holders ?? 0); index += 1) {
        await admitAgent({ admissionId: `holder-${index}`, groupKey: 'g' }, { ledger, evaluate: free });
      }
      let request = { admissionId: 'task-1', taskId: 'task-1', durable: true, ...setup.request };
      let stopped = new SlotLedger({ dir, selfPid: DEAD_PID, now: () => clock });
      let first = await admitAgent(request, { ledger: stopped, evaluate });
      assert.equal(first.reason, reason);
      assert.deepEqual(first.capacityWait.phases[0].limit, limit);
      for (let [key, value] of Object.entries(readings)) assert.equal(first.capacityWait.phases[0].readings[key], value, key);

      // Another process takes the waiting task over and asks again.
      writeWaiterSpec('task-1', { tool: 'delegate_task', args: {}, taskId: 'task-1' }, { ledger });
      assert.deepEqual(await adoptOrphanWaiters(() => {}, { ledger }), ['task-1']);
      clock += 1000;
      let second = await admitAgent(request, { ledger, evaluate });
      assert.equal(second.capacityWait.startedAt, START);
      assert.equal(second.capacityWait.attempts, 2);
      assert.equal(second.capacityWait.phases.length, 1);

      for (let index = 0; index < (setup.holders ?? 0); index += 1) await releaseAgent(`holder-${index}`, { ledger });
      clock += 1000;
      let admitted = await admitAgent(request, { ledger, evaluate: free });
      assert.equal(admitted.admitted, true);
      assert.equal(admitted.capacityWait.endedAt, START + 2000);
      assert.equal(admitted.capacityWait.waiter.kind, 'agent');
      assert.equal(JSON.stringify(admitted.capacityWait).includes('Fixture'), false);
    });
  }

  it('records the queue order as requests ahead against free slots', async () => {
    let load = limit => () => ({ admitted: true, load: { parallelLimit: limit, cpuCount: 10, loadRatio1m: 0.2 } });
    await admitAgent({ admissionId: 'first', taskId: 'first', durable: true }, { ledger, evaluate: refused('host_cpu') });
    clock += 10;
    let second = await admitAgent({ admissionId: 'second', taskId: 'second', durable: true }, { ledger, evaluate: load(1) });
    assert.equal(second.reason, 'queued');
    assert.deepEqual(second.capacityWait.phases[0].limit, { metric: 'requests_ahead', actual: 1, limit: 1 });
    assert.equal(second.capacityWait.phases[0].readings.loadRatio, 0.2);
  });

  it('keeps no record for a board waiter, whose queue entry has it', async () => {
    let board = await admitAgent({ admissionId: 'board-1' }, { ledger, evaluate: hostWith({ load1m: 16 }) });
    assert.equal(board.capacityWait, undefined);
    assert.deepEqual(board.limit, { metric: 'load_ratio', actual: 1.6, limit: 1.5 });
    assert.equal(board.load.swapUsedPct, 20);
  });

  it('reports a task wait at its start, at a reason change and at its end only', async () => {
    let taskId = `capacity-wait-${process.pid}`;
    let request = { admissionId: taskId, taskId, durable: true };
    let metrics = { load1m: 16 };
    let calls = 0;
    let decide = () => {
      calls += 1;
      return admitAgent(request, { ledger, evaluate: options => hostWith(metrics)(options) });
    };
    let first = await decide();
    createTask(taskId, 'p', null, 'yolo', dir, 'tester', null, null, null, null, null, { admissionId: taskId });
    let started = startWhenAdmitted(taskId, first, decide, { admissionId: taskId, recheckMs: 5 });
    let until = async (condition) => {
      while (!condition()) await new Promise(resolve => setTimeout(resolve, 2));
    };
    await until(() => calls >= 4);
    metrics = { availableMb: 900 };
    let changed = calls;
    await until(() => calls >= changed + 4);
    metrics = {};
    assert.equal(await started, true);
    let events = getTask(taskId).liveEvents.filter(event => event.capacityWait);
    assert.deepEqual(events.map(event => event.capacityWait.phases.map(phase => phase.reason)), [
      ['host_cpu'],
      ['host_cpu', 'host_memory'],
      ['host_cpu', 'host_memory'],
    ]);
    assert.deepEqual(events.map(event => event.capacityWait.endedAt === null), [true, true, false]);
    assert.ok(events.at(-1).capacityWait.attempts >= 8);
    cancelTask(taskId);
  });

  it('closes the record of an adopted task that starts at once', async () => {
    let taskId = `capacity-adopted-${process.pid}`;
    let request = { admissionId: taskId, taskId, durable: true };
    await admitAgent(request, { ledger, evaluate: hostWith({ load1m: 16 }) });
    clock += 500;
    let admission = await admitAgent(request, { ledger, evaluate: hostWith({}) });
    createTask(taskId, 'p', null, 'yolo', dir, 'tester', null, null, null, null, null, { admissionId: taskId });
    assert.equal(await startWhenAdmitted(taskId, admission, () => admission, { admissionId: taskId }), true);
    let [event] = getTask(taskId).liveEvents.filter(item => item.capacityWait);
    assert.equal(event.capacityWait.endedAt, START + 500);
    cancelTask(taskId);
  });
});

describe('capacity waits of operations', () => {
  let dir;
  let clock;
  let metrics;
  let policy;
  let processes;
  let ops;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capacity-wait-op-'));
    clock = START;
    metrics = {};
    policy = resolveHostResourcesPolicy({ rampMs: 0 });
    processes = new Map();
    ops = open();
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  // A new instance over the same directory is what a restart leaves.
  function open() {
    return new OperationLedger({
      ledger: new SlotLedger({ dir, now: () => clock }),
      readSignals: () => injectedSignals({ ...HOST, ...metrics }),
      readPolicy: () => policy,
      readTable: () => ({ readAt: clock, rows: new Map(processes) }),
      pidExists: pid => processes.has(pid),
      now: () => clock,
      host: 'test-host',
    });
  }

  function request(profile, pid, key = `key-${pid}`) {
    let startedAt = START - 1000;
    processes.set(pid, { pid, ppid: 1, pgid: pid, startedAt, rssKb: 1, cpuPct: 0, cpuSeconds: 0, name: 'node' });
    let { vector, light } = resolveVector(policy, profile);
    return {
      key,
      explicitKey: true,
      profile,
      vector,
      light,
      holder: { pid, startedAt, name: 'node' },
      taskId: `T-${pid}`,
      label: 'fixture label',
      command: 'fixture-command',
    };
  }

  const CASES = [
    ['host_memory', 'build', { pressureLevel: 4 }, { metric: 'pressure_level', actual: 4, limit: 4 }],
    ['host_memory', 'build', { swapUsedMb: 950 }, { metric: 'swap_pct', actual: 95, limit: 90 }],
    ['host_memory', 'build', { availableMb: 100 }, { metric: 'ram_mb_needed' }],
    ['host_cpu', 'build', { load1m: 9.5 }, { metric: 'cpu_needed' }],
    ['host_gpu', 'render', { gpuUtilizationPct: 95 }, { metric: 'gpu_pct', actual: 95, limit: 85 }],
    ['disk_space', 'build', { diskFreeMb: 1 }, { metric: 'disk_mb_needed' }],
  ];
  for (let [reason, profile, held, limit] of CASES) {
    it(`records ${reason} (${limit.metric}) once, over a restart, and keeps it in the history`, async () => {
      metrics = held;
      let { lease } = await ops.request(request(profile, 500));
      assert.equal(lease.state, 'waiting');
      let [phase] = lease.capacityWait.phases;
      assert.equal(phase.reason, reason);
      for (let [key, value] of Object.entries(limit)) assert.equal(phase.limit[key], value);
      if (limit.actual === undefined) assert.ok(phase.limit.actual > phase.limit.limit);
      assert.equal(phase.readings.swapUsedPct, held.swapUsedMb ? 95 : 20);
      assert.deepEqual(lease.capacityWait.waiter, { kind: 'operation', profile });

      clock += 1000;
      ops = open();
      await ops.heartbeat(lease.leaseId);
      metrics = {};
      ops.invalidate();
      clock += 1000;
      let granted = await ops.heartbeat(lease.leaseId);
      assert.equal(granted.state, 'granted');
      assert.equal(granted.capacityWait.startedAt, START);
      assert.equal(granted.capacityWait.endedAt, START + 2000);
      assert.equal(granted.capacityWait.phases.length, 1);
      clock += 5000;
      let entry = await ops.release(lease.leaseId, { exitReason: 'success', exitCode: 0 });
      assert.deepEqual(entry.capacityWait, granted.capacityWait);
      assert.equal(JSON.stringify(entry.capacityWait).includes('fixture'), false);
      assert.deepEqual(publicLease(granted).capacityWait, granted.capacityWait);
    });
  }

  it('records a held exclusive resource, the quiet budget and a start without a wait', async () => {
    let first = await ops.request(request('browser', 600));
    assert.equal(first.lease.capacityWait ?? null, null, 'an operation that starts at once waited for nothing');
    let second = await ops.request(request('browser', 601));
    assert.equal(second.lease.capacityWait.phases[0].reason, 'exclusive_held');
    assert.deepEqual(second.lease.capacityWait.phases[0].limit, { metric: 'exclusive_holders', actual: 1, limit: 1 });
    policy = { ...policy, budgetPercent: 1 };
    clock += 10;
    let third = await ops.heartbeat(second.lease.leaseId);
    assert.deepEqual(third.capacityWait.phases.map(phase => phase.reason), ['exclusive_held', 'queued']);
    assert.deepEqual(third.capacityWait.phases[1].limit, { metric: 'operations', actual: 1, limit: 1 });
  });

  it('ends the wait of a lost holder when the holder was lost', async () => {
    metrics = { pressureLevel: 4 };
    let { lease } = await ops.request(request('build', 700));
    processes.delete(700);
    clock += 1000;
    await ops.reconcile();
    clock += ADOPTION_WINDOW_MS + 1;
    await ops.reconcile();
    let entry = ops.history().at(-1);
    assert.equal(entry.leaseId, lease.leaseId);
    assert.equal(entry.exitReason, 'abandoned_waiting');
    assert.equal(entry.capacityWait.endedAt, START + 1000);
  });
});

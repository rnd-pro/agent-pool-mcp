// Every wait for capacity is one record with the reason, the readings and the limit of the decision, for agents
// and for registered operations, also over a restart. Metrics, clock and processes are injected.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { injectedSignals } from '../src/operations/host-signals.js';
import { ADOPTION_WINDOW_MS, OperationLedger, publicLease } from '../src/operations/operation-ledger.js';
import { commandHash, commandRunOn } from '../src/operations/checkout-commit.js';
import { appendHistory, readHistory, readWaitHistory, WAIT_LIMIT } from '../src/operations/operation-records.js';
import { resolveHostResourcesPolicy, resolveVector } from '../src/operations/profiles.js';
import { admitAgent, adoptOrphanWaiters, releaseAgent, writeWaiterSpec } from '../src/runner/admission-queue.js';
import { cleanCapacityWait, continueCapacityWait, endCapacityWait, guardRecord, PHASE_LIMIT, phaseCount } from '../src/runner/capacity-wait.js';
import { admissionRefusal, evaluateHostAdmission } from '../src/runner/host-admission.js';
import { getSystemLoad } from '../src/runner/process-manager.js';
import { SlotLedger } from '../src/runner/slot-ledger.js';
import { cancelTask, createTask, getTask, pushTaskEvent } from '../src/tools/results.js';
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
    assert.equal(phaseCount(wait), 40, 'a writer still sees that the record grows');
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

describe('capacity wait form under wrong data', () => {
  let refused = {
    reason: 'host_cpu',
  };

  it('counts a malformed stored record as none, without an exception', () => {
    let malformed = [
      { startedAt: 1 },
      { startedAt: 1, phases: [] },
      { startedAt: 1, attempts: 1, phases: null },
      { startedAt: 1, attempts: 1, phases: [null] },
      { startedAt: 1, attempts: 1, phases: 'x' },
      { startedAt: 'x', attempts: 1, phases: [] },
      'text',
      7,
    ];
    for (let stored of malformed) {
      let next = continueCapacityWait(stored, refused, 50, { kind: 'agent' });
      assert.deepEqual([next.startedAt, next.attempts, next.phases.length], [50, 1, 1]);
      assert.equal(endCapacityWait(stored, 60), null);
      assert.equal(cleanCapacityWait(stored), null);
    }
  });

  it('never throws into its caller and says once what failed', () => {
    let lines = [];
    let real = console.error;
    console.error = line => lines.push(line);
    try {
      let broken = Object.defineProperty({}, 'reason', { get: () => { throw new Error('fixture'); } });
      assert.equal(continueCapacityWait(null, broken, 1), null);
      assert.equal(continueCapacityWait(null, broken, 1), null);
      assert.equal(guardRecord('fixture edge', () => { throw new Error('fixture'); }, 'fallback'), 'fallback');
      assert.equal(guardRecord('fixture edge', () => { throw new Error('fixture'); }), null);
    } finally {
      console.error = real;
    }
    assert.equal(lines.length, 2, 'one line per edge');
  });

  it('starts a phase for another limit or cause of the same reason, not for a measured one', () => {
    let step = (wait, metric, limit, actual, at) => continueCapacityWait(wait, { reason: 'host_memory', limit: { metric, limit, actual } }, at);
    let wait = step(null, 'pressure_level', 4, 4, 10);
    wait = step(wait, 'pressure_level', 4, 5, 20);
    wait = step(wait, 'swap_pct', 90, 95, 30);
    wait = step(wait, 'swap_pct', 80, 95, 40);
    assert.deepEqual(wait.phases.map(phase => [phase.at, phase.limit.metric, phase.limit.limit]), [[10, 'pressure_level', 4], [30, 'swap_pct', 90], [40, 'swap_pct', 80]]);
    assert.equal(step(step(null, 'load_ratio', 90, 95, 1), 'swap_pct', 90, 95, 2).phases.length, 2, 'the same number of another metric');
    for (let metric of ['ram_mb_needed', 'cpu_needed', 'requests_ahead', 'host_agents', 'retry_at']) {
      let measured = step(step(null, metric, 1, 1, 1), metric, 2, 1, 2);
      assert.equal(measured.phases.length, 1, `${metric} moves at every check`);
    }
  });

  it('starts a new record after a closed one, and names the end of a window or only the next try', () => {
    let closed = endCapacityWait(continueCapacityWait(null, { reason: 'quota', until: 90 }, 1), 5);
    let next = continueCapacityWait(closed, { reason: 'cli_missing', until: 95 }, 10);
    assert.deepEqual([next.startedAt, next.attempts, next.phases.length], [10, 1, 1]);
    assert.deepEqual([closed, next].map(wait => wait.phases[0].limit.metric), ['reset_at', 'retry_at']);
  });

  it('repeats no phase for a reason that is no code, and keeps the order of times when the clock is set back', () => {
    let wait = null;
    for (let at of [100, 101, 102]) wait = continueCapacityWait(wait, { reason: 'Not a code' }, at);
    assert.deepEqual(wait.phases.map(phase => phase.reason), ['other']);
    wait = continueCapacityWait(wait, { reason: 'host_cpu' }, 50);
    assert.deepEqual([wait.phases[0].until, wait.phases[1].at], [100, 100]);
    assert.equal(endCapacityWait(wait, 20).endedAt, 100);
    assert.equal(continueCapacityWait(null, { reason: 'sk-abcdefghij' }, 1).phases[0].reason, 'other');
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
    ['host_processes', 'host_processes', { metrics: {}, budgetPercent: 1, holders: 1 }, { metric: 'host_agents', actual: 1, limit: 1 }, { runningAgents: 1 }],
    ['a budget of 0', 'host_processes', { metrics: {}, budgetPercent: 0 }, { metric: 'budget_agents', actual: 0, limit: 0 }, {}],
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

  it('announces another limit of the same reason', async () => {
    let taskId = `capacity-limit-${process.pid}`;
    let request = { admissionId: taskId, taskId, durable: true };
    let metrics = { pressureLevel: 4 };
    let calls = 0;
    let decide = () => {
      calls += 1;
      return admitAgent(request, { ledger, evaluate: options => hostWith(metrics)(options) });
    };
    let first = await decide();
    createTask(taskId, 'p', null, 'yolo', dir, 'tester', null, null, null, null, null, { admissionId: taskId });
    let started = startWhenAdmitted(taskId, first, decide, { admissionId: taskId, recheckMs: 5 });
    metrics = { availableMb: 900 };
    while (calls < 5) await new Promise(resolve => setTimeout(resolve, 2));
    metrics = {};
    await started;
    let events = getTask(taskId).liveEvents.filter(event => event.capacityWait);
    assert.deepEqual(events.map(event => event.capacityWait.phases.map(phase => phase.limit.metric)), [
      ['pressure_level'],
      ['pressure_level', 'available_mb'],
      ['pressure_level', 'available_mb'],
    ]);
    cancelTask(taskId);
  });

  it('numbers the events of an adopted task after those of every earlier process', async () => {
    let request = { admissionId: 'task-1', taskId: 'task-1', durable: true };
    let numbers = [];
    let evaluate = hostWith({ load1m: 16 });
    for (let turn = 0; turn < 3; turn += 1) {
      let stopped = new SlotLedger({ dir, selfPid: DEAD_PID, now: () => clock });
      await admitAgent(request, { ledger: stopped, evaluate });
      writeWaiterSpec('task-1', { tool: 'delegate_task', args: {}, taskId: 'task-1' }, { ledger });
      await adoptOrphanWaiters((_spec, { eventSeq }) => {
        let taskId = `capacity-seq-${process.pid}-${turn}`;
        createTask(taskId, 'p', null, 'yolo', dir, 'tester', null, null, null, null, null, { eventSeq });
        for (let note = 0; note < 3; note += 1) pushTaskEvent(taskId, { type: 'message' });
        numbers.push(...getTask(taskId).liveEvents.map(event => event.seq));
        cancelTask(taskId);
      }, { ledger });
      await admitAgent(request, { ledger, evaluate });
    }
    assert.ok(numbers[0] > 1000, 'after the notes of the first process');
    assert.deepEqual(numbers, [...new Set(numbers)].sort((a, b) => a - b));
    assert.equal(numbers.length, 9);
  });

  it('admits and refuses alike when the stored record is malformed', async () => {
    let request = { admissionId: 'task-1', taskId: 'task-1', durable: true };
    await admitAgent(request, { ledger, evaluate: hostWith({ load1m: 16 }) });
    await ledger.transaction((data) => { data.waiters['task-1'].capacityWait = { startedAt: 1 }; });
    let refusedAgain = await admitAgent(request, { ledger, evaluate: hostWith({ load1m: 16 }) });
    assert.equal(refusedAgain.capacityWait.startedAt, clock);
    await ledger.transaction((data) => { data.waiters['task-1'].capacityWait = { startedAt: 1 }; });
    assert.equal((await admitAgent(request, { ledger, evaluate: hostWith({}) })).admitted, true);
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
    ['host_memory', 'build', { pressureLevel: 2, swapUsedMb: 950 }, { metric: 'swap_pct', actual: 95, limit: 90 }],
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

  it('grants and releases other operations while a stored record is malformed', async () => {
    metrics = { pressureLevel: 4 };
    let { lease } = await ops.request(request('build', 800));
    await ops.ledger.transaction((data) => { data.operations[lease.leaseId].capacityWait = { startedAt: 1 }; });
    let other = await ops.request(request('light-test', 801));
    assert.equal(other.lease.state, 'waiting');
    await ops.ledger.transaction((data) => { data.operations[lease.leaseId].capacityWait = { startedAt: 1 }; });
    metrics = {};
    ops.invalidate();
    assert.equal((await ops.heartbeat(lease.leaseId)).state, 'granted');
    assert.equal((await ops.release(lease.leaseId, { exitReason: 'success', exitCode: 0 })).capacityWait, null);
  });

  describe('history', () => {
    const DAY = 24 * 60 * 60_000;
    let entry = (leaseId, endedAt, waited) => ({
      leaseId,
      endedAt,
      capacityWait: waited ? { startedAt: endedAt - 500, endedAt: endedAt - 400, attempts: 1, phases: [] } : null,
    });
    let file = () => JSON.parse(fs.readFileSync(path.join(dir, 'operation-history.json'), 'utf8'));
    let ids = () => readHistory(dir).map(item => item.leaseId);
    let waitIds = limit => readWaitHistory(dir, limit).waits.map(item => item.leaseId);
    let completeFrom = limit => readWaitHistory(dir, limit).completeFrom;

    it('returns the newest entries without a gap, and keeps the cut waits of 24 hours apart', () => {
      let now = 10 * DAY;
      appendHistory(dir, [entry('old', now - DAY - 1000, true), entry('wait-1', now - 5000, true), entry('plain-1', now - 4000, false), entry('wait-2', now - 3000, true)], 3, now);
      assert.deepEqual(ids(), ['wait-1', 'plain-1', 'wait-2']);
      assert.equal(completeFrom(3), now - DAY - 1400, 'a wait was cut');
      appendHistory(dir, [entry('plain-2', now, false), entry('plain-3', now, false), entry('plain-4', now, false)], 3, now);
      assert.deepEqual(ids(), ['plain-2', 'plain-3', 'plain-4']);
      assert.deepEqual(waitIds(3), ['wait-1', 'wait-2']);
      assert.equal(completeFrom(3), now - DAY - 1400);
      assert.ok(readHistory(dir).every(item => !('capacityWait' in item)), 'an entry is what it was without the records');
      appendHistory(dir, [entry('plain-5', now + DAY, false)], 3, now + DAY);
      assert.deepEqual(waitIds(3), [], 'after 24 hours they go');
      assert.equal(completeFrom(3), now - 3400);
    });

    it('proves nothing with a success that waited once a later failure left the history', () => {
      let commit = 'a'.repeat(40);
      let argv = ['npm', 'test'];
      let run = { commandHash: commandHash(argv), commit, startCommit: commit };
      let now = 10 * DAY;
      appendHistory(dir, [{ ...entry('success', now, true), ...run, exitReason: 'success', exitCode: 0 }], 200, now);
      appendHistory(dir, [{ ...entry('failure', now + 1, false), ...run, exitReason: 'failed', exitCode: 1 }], 200, now + 1);
      assert.equal(commandRunOn(readHistory(dir), { commit, argv }).leaseId, 'failure');
      for (let index = 0; index < 200; index += 1) appendHistory(dir, [entry(`later-${index}`, now + 2 + index, false)], 200, now + 2 + index);
      assert.equal(commandRunOn(readHistory(dir), { commit, argv }), null);
      assert.deepEqual(waitIds(200), ['success'], 'its wait is still listed');
      let [kept] = file().waits;
      assert.deepEqual(Object.keys(kept).sort(), ['capacityWait', 'endedAt', 'leaseId', 'startedAt']);
      assert.equal(commandRunOn(file().waits, { commit, argv }), null);
    });

    it('bounds the kept waits by a fixed number, whatever the history limit is', () => {
      let now = 10 * DAY;
      let count = WAIT_LIMIT + 5;
      let many = Array.from({ length: count }, (_, index) => ({ ...entry(`w-${index}`, now + index, true), requestedAt: now + index - 500, grantedAt: now + index - 400, waitReasons: ['host_cpu'] }));
      appendHistory(dir, many, 10_000, now + count);
      let { waits } = file();
      assert.deepEqual([waits.length, waits[0].leaseId, waits.at(-1).leaseId], [WAIT_LIMIT, 'w-5', `w-${count - 1}`]);
      assert.equal(ids().length, count);
      assert.equal(completeFrom(10_000), now + 4 - 400);
      let listed = readWaitHistory(dir, 10_000).waits;
      assert.deepEqual([listed.length, listed.filter(wait => !wait.capacityWait).length], [count, 5], 'an entry still tells that it waited');
      appendHistory(dir, [entry('plain', now + count, false)], 10_000, now + count);
      assert.equal(file().waits[0].leaseId, 'w-5', 'a cut wait does not come back');
    });

    it('keeps the record of an entry that is still in the history after 24 hours', () => {
      let now = 10 * DAY;
      appendHistory(dir, [entry('wait-1', now, true)], 2, now);
      appendHistory(dir, [entry('plain-1', now + 3 * DAY, false)], 2, now + 3 * DAY);
      assert.deepEqual([file().waits.length, completeFrom(2)], [1, null]);
      appendHistory(dir, [entry('plain-2', now + 3 * DAY, false)], 2, now + 3 * DAY);
      assert.deepEqual([file().waits.length, completeFrom(2)], [0, now - 400]);
    });

    it('keeps no wait of an operation that started at once', () => {
      appendHistory(dir, [{ leaseId: 'at-once', requestedAt: 5, grantedAt: 5, endedAt: 9, waitReasons: ['host_cpu'], capacityWait: null }], 2, 9);
      assert.deepEqual(waitIds(2), []);
    });

    it('keeps the wait of an operation that ran long after it', () => {
      let now = 10 * DAY;
      appendHistory(dir, [entry('first', now - DAY - 1000, true), entry('plain-1', now, false)], 1, now);
      let long = { ...entry('long', now, true), capacityWait: { startedAt: now - 2 * DAY, endedAt: now - 2 * DAY + 5, attempts: 1, phases: [] } };
      appendHistory(dir, [long], 1, now);
      assert.deepEqual([waitIds(1), readWaitHistory(dir, 1).waits[0].capacityWait.attempts], [['long'], 1]);
    });

    it('reads a history of an older version, and its waits without readings', () => {
      let now = 10 * DAY;
      let old = (entries, extra) => fs.writeFileSync(path.join(dir, 'operation-history.json'), JSON.stringify({ entries, ...extra }));
      let first = { leaseId: 'first', requestedAt: now - 9900, grantedAt: now - 9800, endedAt: now - 9700, waitReasons: ['host_cpu'] };
      let older = { leaseId: 'older', requestedAt: now - 9000, queueMs: 4000, endedAt: now - 1000, waitReasons: ['host_cpu'] };
      let granted = { leaseId: 'granted', requestedAt: now - 9000, grantedAt: now - 8000, queueMs: 1000, endedAt: now - 900, waitReasons: ['host_cpu'] };
      let abandoned = { leaseId: 'abandoned', requestedAt: now - 9000, grantedAt: null, queueMs: null, endedAt: now - 800, waitReasons: ['host_cpu'] };
      old([first, older, granted, abandoned]);
      assert.equal(completeFrom(5), null);
      assert.equal(completeFrom(4), now - 9700, 'a full one is complete from its oldest entry only');
      let spans = () => readWaitHistory(dir, 4).waits.map(wait => [wait.leaseId, wait.startedAt, wait.endedAt]);
      let expected = [['older', now - 9000, now - 5000], ['granted', now - 9000, now - 8000], ['abandoned', now - 9000, null]];
      assert.deepEqual(spans(), [['first', now - 9900, now - 9800], ...expected]);
      appendHistory(dir, [1, 2, 3, 4].map(index => entry(`plain-${index}`, now, false)), 4, now);
      assert.deepEqual(ids(), ['plain-1', 'plain-2', 'plain-3', 'plain-4']);
      assert.deepEqual(spans(), expected);
      assert.equal(completeFrom(4), now - 9700);
    });

    it('loses only listed waits when an older version writes the file again', () => {
      let now = 10 * DAY;
      appendHistory(dir, [entry('wait-1', now - 5000, true), entry('plain-1', now - 4000, false), entry('plain-2', now - 3000, false)], 2, now);
      assert.deepEqual(waitIds(2), ['wait-1']);
      let { entries } = file();
      fs.writeFileSync(path.join(dir, 'operation-history.json'), JSON.stringify({ entries: [...entries, entry('plain-3', now, false)].slice(-2) }));
      assert.deepEqual([ids(), waitIds(2), completeFrom(2)], [['plain-2', 'plain-3'], [], now - 3000]);
      appendHistory(dir, [entry('wait-2', now, true)], 2, now);
      assert.deepEqual([ids(), waitIds(2), completeFrom(2)], [['plain-3', 'wait-2'], ['wait-2'], now - 3000]);
    });

    it('reads and writes a history whose kept waits are damaged', () => {
      for (let waits of ['x', null, [null, 7, { leaseId: 'x' }]]) {
        fs.writeFileSync(path.join(dir, 'operation-history.json'), JSON.stringify({ entries: [entry('plain', 5, false)], waits, waitsCompleteFrom: 'x' }));
        assert.deepEqual([ids(), waitIds(3), completeFrom(3)], [['plain'], [], null]);
        appendHistory(dir, [entry('next', 6, false)], 3, 6);
        assert.deepEqual([ids(), file().waits], [['plain', 'next'], []]);
      }
    });
  });

  it('ends the wait of a lost holder when the holder was lost', async () => {
    metrics = { pressureLevel: 4 };
    let { lease } = await ops.request(request('build', 700));
    processes.delete(700);
    clock += 1000;
    await ops.reconcile();
    clock += ADOPTION_WINDOW_MS + 1;
    await ops.reconcile();
    assert.equal(ops.history().at(-1).leaseId, lease.leaseId);
    assert.equal(ops.history().at(-1).exitReason, 'abandoned_waiting');
    assert.equal(ops.waitHistory().waits.at(-1).endedAt, START + 1000);
  });
});

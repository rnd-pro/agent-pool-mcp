import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { LAUNCH_SETTLE_MS, SlotLedger } from '../src/runner/slot-ledger.js';
import {
  WAITER_TTL_MS,
  admissionQueueSnapshot,
  admitAgent,
  adoptOrphanWaiters,
  releaseAgent,
  writeWaiterSpec,
} from '../src/runner/admission-queue.js';
import { admissionRefusal, evaluateHostAdmission } from '../src/runner/host-admission.js';
import { calculateCapacity } from '../src/runner/process-manager.js';
import { createTask, getTask, setTaskPid, completeTask, cancelTask } from '../src/tools/results.js';
import { startWhenAdmitted } from '../src/tools/task-admission.js';

const QUEUE_MODULE = fileURLToPath(new URL('../src/runner/admission-queue.js', import.meta.url));
const LEDGER_MODULE = fileURLToPath(new URL('../src/runner/slot-ledger.js', import.meta.url));
const DEAD_PID = 2147483646;

// Host admission with a fixed agent limit and a switchable load state, counting its calls.
function host({ limit = 2, constrained = false } = {}) {
  let state = {
    limit,
    constrained,
    calls: 0,
  };
  state.evaluate = ({ runningTaskCount, now }) => {
    state.calls += 1;
    if (state.constrained) {
      return {
        admitted: false,
        ...admissionRefusal('host_cpu', '⏸️ Host is constrained (cpu: load 1.4 per CPU). Task not started.', { now }),
      };
    }
    if (runningTaskCount >= state.limit) {
      return {
        admitted: false,
        ...admissionRefusal('host_processes', '⏸️ Host is at its agent limit.', { now }),
      };
    }
    return {
      admitted: true,
      load: {
        parallelLimit: state.limit,
        runningTasks: runningTaskCount,
      },
    };
  };
  return state;
}

describe('admission queue: one durable, fair queue and limiter', () => {
  let dir;
  let ledger;
  let clock;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'admission-queue-'));
    clock = 1_000_000;
    ledger = new SlotLedger({
      dir,
      now: () => clock,
    });
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('takes the first unlimited profile in order, else waits for the earliest reset', async () => {
    let answers = {
      a: admissionRefusal('quota', 'a', { until: 9_000 }),
      b: admissionRefusal('cooldown', 'b', { until: 5_000 }),
      c: { ...admissionRefusal('paid_credits', 'c'), terminal: true },
      d: null,
      busy: admissionRefusal('host_cpu', 'busy'),
    };
    let asked = [];
    let ask = (id, provider, fallbacks) => admitAgent({
      admissionId: id,
      provider,
      fallbacks: fallbacks.map(name => ({ provider: name })),
    }, {
      ledger,
      evaluate: options => {
        asked.push(options.provider);
        return answers[options.provider] ? { admitted: false, ...answers[options.provider] } : { admitted: true, load: null };
      },
    });
    assert.equal((await ask('one', 'a', ['b', 'c'])).until, 5_000);
    assert.equal((await ask('one', 'a', ['busy', 'd'])).reason, 'host_cpu');
    assert.equal((await ask('two', 'c', ['d'])).terminal, true, 'paid credits never move on');
    asked.length = 0;
    assert.equal((await ask('one', 'a', ['b', 'd'])).admitted, true);
    assert.deepEqual(asked, ['a', 'b', 'd']);
  });

  it('gives a freed slot to the project with fewer running agents, after priority', async () => {
    let load = host({ limit: 2 });
    let admit = request => admitAgent(request, { ledger, evaluate: load.evaluate });
    assert.equal((await admit({ admissionId: 'site-1', project: 'site' })).admitted, true);
    assert.equal((await admit({ admissionId: 'site-2', project: 'site' })).admitted, true);
    // Full: three waiters. site-3 asked first, docs-1 later, an urgent site-4 last.
    let site3 = await admit({ admissionId: 'site-3', project: 'site' });
    clock += 10;
    let docs1 = await admit({ admissionId: 'docs-1', project: 'docs' });
    clock += 10;
    let urgent = await admit({ admissionId: 'site-4', project: 'site', priority: 'critical' });
    assert.deepEqual([site3.reason, docs1.reason, urgent.reason], ['host_processes', 'host_processes', 'host_processes']);
    assert.equal(site3.waitClass, 'resource');

    let snapshot = await admissionQueueSnapshot({ ledger });
    assert.deepEqual(snapshot.waiters.map(waiter => waiter.admissionId), ['site-4', 'docs-1', 'site-3']);

    // One slot frees: the older site-3 asks first but is behind two waiters and is told so.
    await releaseAgent('site-1', { ledger });
    let early = await admit({ admissionId: 'site-3', project: 'site' });
    assert.equal(early.admitted, false);
    assert.equal(early.reason, 'queued');
    assert.equal(early.position, 3);
    assert.equal((await admit({ admissionId: 'docs-1', project: 'docs' })).admitted, false, 'priority comes first');
    assert.equal((await admit({ admissionId: 'site-4', project: 'site', priority: 'critical' })).admitted, true);

    // Next free slot: docs (no running agent) goes before the older site request (two running).
    await releaseAgent('site-2', { ledger });
    assert.equal((await admit({ admissionId: 'site-3', project: 'site' })).reason, 'queued');
    assert.equal((await admit({ admissionId: 'docs-1', project: 'docs' })).admitted, true);
    snapshot = await admissionQueueSnapshot({ ledger });
    assert.deepEqual(snapshot.runningByProject, { site: 1, docs: 1 });
    assert.deepEqual(snapshot.waiters.map(waiter => waiter.admissionId), ['site-3']);
  });

  it('reserves atomically: concurrent requests in two processes never exceed the limit', async () => {
    let script = `
      import { SlotLedger } from ${JSON.stringify(LEDGER_MODULE)};
      import { admitAgent } from ${JSON.stringify(QUEUE_MODULE)};
      let ledger = new SlotLedger({ dir: process.argv[1] });
      let evaluate = ({ runningTaskCount }) => runningTaskCount >= 3
        ? { admitted: false, notStarted: true, reason: 'host_processes', message: 'full' }
        : { admitted: true, load: { parallelLimit: 3 } };
      let results = await Promise.all(Array.from({ length: 4 }, (_, i) => admitAgent({
        admissionId: process.argv[2] + '-' + i,
        project: process.argv[2],
      }, { ledger, evaluate })));
      console.log(JSON.stringify(results.filter(result => result.admitted).length));
    `;
    let run = name => new Promise((resolve, reject) => {
      let child = spawn(process.execPath, ['--input-type=module', '-e', script, dir, name], { stdio: ['ignore', 'pipe', 'inherit'] });
      let out = '';
      child.stdout.on('data', chunk => { out += chunk; });
      child.on('error', reject);
      child.on('exit', () => resolve(Number(out.trim())));
    });
    let [a, b] = await Promise.all([run('alpha'), run('beta')]);
    assert.equal(a + b, 3);
    let slots = JSON.parse(fs.readFileSync(path.join(dir, 'slots.json'), 'utf8')).slots;
    assert.equal(Object.keys(slots).length, 3);
  });

  it('admits a burst by measured capacity, queues the rest with a reason and starts it as launches settle and slots free', async () => {
    let signals = {
      loadRatio1m: 0.1,
      availableMemoryBytes: 64 * 1024 ** 3,
    };
    // The real policy on an injected 14-core host.
    let evaluate = options => evaluateHostAdmission({
      ...options,
      budgetPercent: 100,
      readLoad: () => ({
        cpu: {
          count: 14,
          loadRatio1m: signals.loadRatio1m,
        },
        memory: {
          availableBytes: signals.availableMemoryBytes,
        },
        capacity: calculateCapacity({
          cpuCount: 14,
          ...signals,
          external: 0,
          trackedChildren: 0,
          runningTaskCount: options.runningTaskCount,
          launchingTaskCount: options.launchingTaskCount,
          estimatedNewTaskBytes: 512 * 1024 ** 2,
          memoryReserveBytes: 512 * 1024 ** 2,
        }),
      }),
    });
    let requests = Array.from({ length: 40 }, (_, index) => `run-${String(index).padStart(2, '0')}`);
    let admitted = new Set();
    let pass = async () => {
      let reasons = [];
      for (let admissionId of requests.filter(id => !admitted.has(id))) {
        let decision = await admitAgent({ admissionId, taskId: admissionId }, { ledger, evaluate });
        if (!decision.admitted) {
          reasons.push(decision.reason);
          continue;
        }
        admitted.add(admissionId);
        await ledger.redeem({ admissionId, taskId: admissionId, pid: process.pid });
      }
      return reasons;
    };

    let refused = await pass();
    let first = admitted.size;
    assert.ok(first > 8 && first < 40, `${first} started at once`);
    assert.equal(refused.length, 40 - first);
    assert.ok(refused.every(reason => reason === 'host_processes'));
    await pass();
    assert.equal(admitted.size, first, 'no launch storm: the idle measurement does not show the burst yet');

    clock += LAUNCH_SETTLE_MS;
    signals.loadRatio1m = 0.4;
    await pass();
    let second = admitted.size;
    assert.ok(second > first, 'settled launches free the headroom they were expected to use');

    // The host gets busy: nothing starts, the reason changes, and nobody loses their place.
    clock += LAUNCH_SETTLE_MS;
    signals.loadRatio1m = 1.6;
    assert.deepEqual([...new Set(await pass())], ['host_cpu']);
    signals = {
      loadRatio1m: 0.4,
      availableMemoryBytes: 600 * 1024 ** 2,
    };
    assert.deepEqual([...new Set(await pass())], ['host_memory']);
    assert.equal(admitted.size, second);
    signals.availableMemoryBytes = 64 * 1024 ** 3;
    while (admitted.size < 40) {
      let before = admitted.size;
      await pass();
      assert.ok(admitted.size > before, 'every settled wave starts more');
      clock += LAUNCH_SETTLE_MS;
    }
    assert.deepEqual((await admissionQueueSnapshot({ ledger })).waiters, []);
  });

  it('classifies waits apart from failures and keeps no waiter for a terminal refusal', async () => {
    let quota = await admitAgent({ admissionId: 'q-1', provider: 'claude' }, {
      ledger,
      evaluate: ({ now }) => ({ admitted: false, ...admissionRefusal('cooldown', 'cooldown', { now, until: now + 60_000 }) }),
    });
    assert.equal(quota.waitClass, 'quota');
    let disabled = await admitAgent({ admissionId: 'd-1', provider: 'codex' }, {
      ledger,
      evaluate: ({ now }) => ({ admitted: false, ...admissionRefusal('provider_disabled', 'disabled', { now }), terminal: true }),
    });
    assert.equal(disabled.terminal, true);
    assert.equal(disabled.waitClass, null);
    let snapshot = await admissionQueueSnapshot({ ledger });
    assert.deepEqual(snapshot.waiters.map(waiter => [waiter.admissionId, waiter.waitClass]), [['q-1', 'quota']]);
  });

  it('a quota waiter does not hold a place ahead of capacity waiters', async () => {
    let load = host({ limit: 1 });
    await admitAgent({ admissionId: 'run-1' }, { ledger, evaluate: load.evaluate });
    await admitAgent({ admissionId: 'q-1', priority: 'critical' }, {
      ledger,
      evaluate: ({ now }) => ({ admitted: false, ...admissionRefusal('cooldown', 'cooldown', { now }) }),
    });
    await releaseAgent('run-1', { ledger });
    assert.equal((await admitAgent({ admissionId: 'next' }, { ledger, evaluate: load.evaluate })).admitted, true);
  });

  it('drops a board waiter that stopped refreshing', async () => {
    let load = host({ limit: 1 });
    await admitAgent({ admissionId: 'run-1' }, { ledger, evaluate: load.evaluate });
    await admitAgent({ admissionId: 'board-a', priority: 'high' }, { ledger, evaluate: load.evaluate });
    await releaseAgent('run-1', { ledger });
    assert.equal((await admitAgent({ admissionId: 'chat-b' }, { ledger, evaluate: load.evaluate })).reason, 'queued');
    clock += WAITER_TTL_MS + 1;
    assert.equal((await admitAgent({ admissionId: 'chat-b' }, { ledger, evaluate: load.evaluate })).admitted, true);
  });

  it('admits a waiting task when the host recovers, re-checking without any model call', async () => {
    let load = host({ limit: 2, constrained: true });
    let taskId = `recover-${process.pid}`;
    let request = { admissionId: taskId, project: 'site', taskId, durable: true };
    let first = await admitAgent(request, { ledger, evaluate: load.evaluate });
    assert.equal(first.reason, 'host_cpu');
    createTask(taskId, 'p', null, 'yolo', dir, 'tester', null, null, null, null, null, { admissionId: taskId });
    let runnerCalls = 0;
    let started = startWhenAdmitted(taskId, first, () => admitAgent(request, { ledger, evaluate: load.evaluate }), {
      admissionId: taskId,
      recheckMs: 20,
    }).then((ok) => {
      if (ok) runnerCalls += 1;
      return ok;
    });
    await new Promise(resolve => setTimeout(resolve, 70));
    assert.equal(getTask(taskId).waitingFor.reason, 'host_cpu');
    assert.equal(runnerCalls, 0);
    load.constrained = false;
    assert.equal(await started, true);
    assert.equal(runnerCalls, 1);
    assert.equal(getTask(taskId).waitingFor, null);
    assert.ok(load.calls >= 3, 'deterministic re-checks only');
    setTaskPid(taskId, process.pid);
    completeTask(taskId, { response: 'done' });
  });

  it('wakes a waiting task at once when a slot is released in this process', async () => {
    let load = host({ limit: 1 });
    let shared = new SlotLedger({ dir: path.join(dir, 'shared') });
    let holder = await admitAgent({ admissionId: 'holder' }, { ledger: shared, evaluate: load.evaluate });
    assert.equal(holder.admitted, true);
    let taskId = `wake-${process.pid}`;
    let request = { admissionId: taskId, taskId, durable: true };
    let first = await admitAgent(request, { ledger: shared, evaluate: load.evaluate });
    createTask(taskId, 'p', null, 'yolo', dir, 'tester');
    let startedAt = Date.now();
    let started = startWhenAdmitted(taskId, first, () => admitAgent(request, { ledger: shared, evaluate: load.evaluate }), {
      admissionId: taskId,
      recheckMs: 60_000,
    });
    await new Promise(resolve => setTimeout(resolve, 30));
    await releaseAgent('holder', { ledger: shared });
    assert.equal(await started, true);
    assert.ok(Date.now() - startedAt < 5_000, 'woken by the release, not the 60 s re-check');
    cancelTask(taskId);
  });

  it('adopts a waiting task of a stopped Agent Pool process once after a restart', async () => {
    let load = host({ limit: 0 });
    let orphanLedger = new SlotLedger({ dir, selfPid: DEAD_PID, now: () => clock });
    let refused = await admitAgent({ admissionId: 'task-9', taskId: 'task-9', project: 'docs', durable: true }, { ledger: orphanLedger, evaluate: load.evaluate });
    assert.equal(refused.admitted, false);
    writeWaiterSpec('task-9', { tool: 'delegate_task', args: { prompt: 'p' }, taskId: 'task-9' }, { ledger });
    let snapshot = await admissionQueueSnapshot({ ledger });
    assert.equal(snapshot.waiters[0].orphaned, true);

    let resumed = [];
    let adopted = await adoptOrphanWaiters(spec => resumed.push(spec), { ledger });
    assert.deepEqual(adopted, ['task-9']);
    assert.deepEqual(resumed, [{ tool: 'delegate_task', args: { prompt: 'p' }, taskId: 'task-9' }]);
    assert.deepEqual(await adoptOrphanWaiters(spec => resumed.push(spec), { ledger }), [], 'adopted once');
    snapshot = await admissionQueueSnapshot({ ledger });
    assert.equal(snapshot.waiters[0].orphaned, false);
  });
});

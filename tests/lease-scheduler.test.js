// Operation admission decided with injected metrics (audit acceptance A1, A2, A8, A9, A10): no host load is
// produced; a discrete-event simulation drives planGrants() over fixture minutes.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { injectedSignals, present } from '../src/operations/host-signals.js';
import { planGrants, computeCapacity } from '../src/operations/lease-scheduler.js';
import { SHARED_BROWSER_KEY, assumedCpuShare, resolveHostResourcesPolicy, resolveVector } from '../src/operations/profiles.js';

const AMPLE = {
  cpuCount: 14,
  load1m: 0,
  totalMb: 24576,
  availableMb: 20000,
  pressureLevel: 1,
  swapTotalMb: 7168,
  swapUsedMb: 1000,
  gpuUtilizationPct: 0,
  diskFreeMb: 100_000,
};

function policyWith(overrides = {}) {
  return resolveHostResourcesPolicy({
    rampMs: 0,
    ...overrides,
  });
}

let seq = 0;
function lease(policy, profile, { project = 'P', taskId = null, priority = 1, requestedAt = 0, overrides = {} } = {}) {
  let { vector, light } = resolveVector(policy, profile, overrides);
  seq += 1;
  return {
    leaseId: `op-${String(seq).padStart(4, '0')}`,
    profile,
    vector,
    light,
    state: 'waiting',
    project,
    taskId: taskId ?? `${project}-${profile}-${seq}`,
    priority,
    requestedAt,
  };
}

/**
 * Run leases with fixed durations: grant with planGrants at every event, release at the end of each run.
 * @returns {{leases: object[], trace: Array<{at: number, granted: string[]}>}}
 */
function simulate({ leases, durations, policy, signals = injectedSignals(AMPLE), until = 3_600_000, arrivals = [] }) {
  let all = [...leases];
  let pendingArrivals = [...arrivals].sort((a, b) => a.requestedAt - b.requestedAt);
  let now = 0;
  let trace = [];
  let ends = new Map();
  for (;;) {
    while (pendingArrivals.length && pendingArrivals[0].requestedAt <= now) all.push(pendingArrivals.shift());
    let plan = planGrants(all, signals, policy, now);
    for (let { leaseId, lane } of plan.grants) {
      let item = all.find(entry => entry.leaseId === leaseId);
      item.state = 'running';
      item.lane = lane;
      item.grantedAt = now;
      item.startedAt = now;
      ends.set(leaseId, now + durations(item));
    }
    for (let [leaseId, wait] of Object.entries(plan.waits)) all.find(entry => entry.leaseId === leaseId).wait = wait;
    if (plan.grants.length) trace.push({ at: now, granted: plan.grants.map(item => item.leaseId) });
    let nextEnd = Math.min(...ends.values());
    let nextArrival = pendingArrivals.length ? pendingArrivals[0].requestedAt : Infinity;
    let next = Math.min(nextEnd, nextArrival);
    if (!Number.isFinite(next) || next > until) break;
    now = next;
    for (let [leaseId, end] of [...ends]) {
      if (end > now) continue;
      ends.delete(leaseId);
      let item = all.find(entry => entry.leaseId === leaseId);
      item.state = 'done';
      item.endedAt = now;
    }
  }
  return {
    leases: all,
    trace,
  };
}

const mean = values => values.reduce((sum, value) => sum + value, 0) / values.length;
const median = (values) => {
  let sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.floor((sorted.length - 1) / 2)];
};

describe('operation admission with injected metrics', () => {
  it('holds both lanes at zero and lets one independent operation run in Quiet', () => {
    let policy = policyWith({ budgetPercent: 0 });
    let requests = ['build', 'browser', 'light-test'].map(profile => lease(policy, profile));
    let signals = injectedSignals(AMPLE);
    let held = planGrants(requests, signals, policy, policy.agingMs);
    assert.deepEqual(held.grants, []);
    for (let item of requests) assert.match(held.waits[item.leaseId].detail, /0%/);
    let quiet = planGrants(requests, signals, policyWith({ budgetPercent: 10 }), 0);
    assert.equal(quiet.grants.length, 1);
    assert.equal(quiet.grants[0].leaseId, requests[0].leaseId);
    let full = planGrants(requests, signals, policyWith(), 0);
    assert.equal(full.grants.length, 3);
  });

  it('scales reservations after reserves without relaxing physical pressure or write requirements', () => {
    let policy = policyWith({ budgetPercent: 50 });
    let capacity = computeCapacity(injectedSignals(AMPLE), policy, [], 0);
    assert.deepEqual(capacity.budget, {
      cpu: 5,
      ramMb: 9728,
      gpu: 0.5,
      diskMb: 44880,
    });
    let quiet = policyWith({ budgetPercent: 1 });
    let waitFor = (profile, metrics) => {
      let item = lease(quiet, profile);
      let plan = planGrants([item], injectedSignals({ ...AMPLE, ...metrics }), quiet, 0);
      return plan.waits[item.leaseId]?.reason;
    };
    assert.equal(waitFor('build', { availableMb: 5600 }), 'host_memory');
    assert.equal(waitFor('native-build', { availableMb: 6000 }), 'host_memory');
    assert.equal(waitFor('build', { diskFreeMb: 10800 }), 'disk_space');
    assert.equal(waitFor('build', { load1m: 9 }), 'host_cpu');
    assert.equal(waitFor('render', { gpuUtilizationPct: 90 }), 'host_gpu');
    assert.equal(waitFor('render', {}), undefined);
  });

  it('A1: competing projects progress fairly and light tests keep moving while builds queue', (t) => {
    let policy = policyWith();
    let leases = [];
    for (let project of ['P', 'Q']) {
      for (let index = 0; index < 3; index++) leases.push(lease(policy, 'build', { project, requestedAt: 0 }));
      for (let index = 0; index < 5; index++) leases.push(lease(policy, 'light-test', { project, requestedAt: 0 }));
    }
    let { leases: done, trace } = simulate({
      leases,
      policy,
      durations: item => (item.profile === 'build' ? 60_000 : 3_000),
    });
    let wait = item => item.grantedAt - item.requestedAt;
    let firstRelease = Math.min(...done.filter(item => item.endedAt !== undefined).map(item => item.endedAt));
    for (let project of ['P', 'Q']) {
      let firstGrant = Math.min(...done.filter(item => item.project === project).map(item => item.grantedAt));
      assert.ok(firstGrant <= firstRelease, `${project} gets an operation within one release cycle`);
    }
    let buildWait = project => mean(done.filter(item => item.project === project && item.profile === 'build').map(wait));
    let [waitP, waitQ] = [buildWait('P'), buildWait('Q')];
    assert.ok(Math.max(waitP, waitQ) <= 2 * Math.max(1, Math.min(waitP, waitQ)), `build waits P ${waitP} Q ${waitQ}`);
    let lightWaits = done.filter(item => item.profile === 'light-test').map(wait);
    t.diagnostic(`A1 mean build wait P ${waitP} ms, Q ${waitQ} ms; median light-test wait ${median(lightWaits)} ms; first release at ${firstRelease} ms`);
    assert.ok(median(lightWaits) < 5_000, `median light wait ${median(lightWaits)} ms`);
    assert.ok(done.some(item => item.profile === 'build' && wait(item) > 0), 'builds did queue');
    assert.ok(trace.length > 0);
  });

  it('A2: the shared browser has one holder; the others wait on exclusive_held with the holder task', () => {
    let policy = policyWith();
    let leases = [1, 2, 3].map(index => lease(policy, 'browser', { project: `B${index}`, requestedAt: index }));
    let plan = planGrants(leases, injectedSignals(AMPLE), policy, 10);
    assert.equal(plan.grants.length, 1);
    let holder = leases.find(item => item.leaseId === plan.grants[0].leaseId);
    for (let item of leases.filter(entry => entry !== holder)) {
      let wait = plan.waits[item.leaseId];
      assert.equal(wait.reason, 'exclusive_held');
      assert.equal(wait.dimension, SHARED_BROWSER_KEY);
      assert.equal(wait.blockedBy[0].taskId, holder.taskId);
    }
    let { trace, leases: done } = simulate({
      leases: leases.map(item => ({ ...item, state: 'waiting' })),
      policy,
      durations: () => 10_000,
    });
    // No two holders at once: grants are one at a time, each at the previous release.
    assert.deepEqual(trace.map(step => step.granted.length), [1, 1, 1]);
    let intervals = done.map(item => [item.grantedAt, item.endedAt]).sort((a, b) => a[0] - b[0]);
    for (let index = 1; index < intervals.length; index++) assert.ok(intervals[index][0] >= intervals[index - 1][1]);
  });

  it('A8: without a GPU metric, renders are granted by reservation accounting and wait on metric_unknown:gpu', () => {
    let policy = policyWith();
    let signals = injectedSignals({
      ...AMPLE,
      gpuUtilizationPct: null,
    });
    let renders = [lease(policy, 'render', { requestedAt: 0 }), lease(policy, 'render', { project: 'Q', requestedAt: 1 })];
    let plan = planGrants(renders, signals, policy, 5);
    assert.equal(plan.grants.length, 1);
    let wait = plan.waits[renders[1].leaseId];
    assert.equal(wait.reason, 'metric_unknown');
    assert.equal(wait.dimension, 'gpu');
    let { leases: done } = simulate({
      leases: renders.map(item => ({ ...item, state: 'waiting' })),
      policy,
      signals,
      durations: () => 20_000,
    });
    assert.ok(done.every(item => item.state === 'done'), 'nothing blocks permanently');
  });

  it('A8: a measured busy GPU holds GPU leases with host_gpu', () => {
    let policy = policyWith();
    let plan = planGrants([lease(policy, 'render')], injectedSignals({ ...AMPLE, gpuUtilizationPct: 95 }), policy, 0);
    assert.equal(plan.grants.length, 0);
    assert.equal(Object.values(plan.waits)[0].reason, 'host_gpu');
  });

  it('A9: aging grants a normal build within the aging limit under a stream of high-priority light tests', (t) => {
    let run = (agingMs) => {
      let policy = policyWith({ agingMs });
      let build = lease(policy, 'build', { project: 'B', priority: 1, requestedAt: 10_000 });
      let arrivals = [];
      // 30 fixture minutes of high-priority light tests, 3.5 per second for 3 s each: about 10.5 cores of
      // the 12 the main budget and the light lane hold together, so freed cores keep going to them.
      for (let at = 0; at < 30 * 60_000; at += 286) {
        arrivals.push(lease(policy, 'light-test', { project: 'L', priority: 2, requestedAt: at }));
      }
      let { leases: done } = simulate({
        leases: [],
        arrivals: [build, ...arrivals],
        policy,
        durations: item => (item.profile === 'build' ? 60_000 : 3_000),
        until: 30 * 60_000,
      });
      return done.find(item => item.leaseId === build.leaseId);
    };
    let aged = run(5 * 60_000);
    assert.ok(Number.isFinite(aged.grantedAt), 'the build was granted');
    let waited = aged.grantedAt - aged.requestedAt;
    assert.ok(waited <= 5 * 60_000 + 3_000, `granted after ${waited} ms (aging limit 300000 ms plus one light test)`);
    t.diagnostic(`A9 build granted after ${waited} ms with agingMs 300000`);
    let notAged = run(24 * 3_600_000);
    assert.ok(!Number.isFinite(notAged.grantedAt), 'without aging the same stream starves the build for 30 minutes');
  });

  it('A10: no fixed cap; with ample headroom 12 light operations run at once', () => {
    let policy = policyWith();
    let leases = Array.from({ length: 12 }, (_, index) => lease(policy, 'light-test', { project: `A${index}` }));
    let plan = planGrants(leases, injectedSignals({ ...AMPLE, cpuCount: 32, totalMb: 65536, availableMb: 60000 }), policy, 0);
    assert.equal(plan.grants.length, 12);
    let heavy = Array.from({ length: 6 }, (_, index) => lease(policy, 'heavy-test', { project: `H${index}` }));
    let heavyPlan = planGrants(heavy, injectedSignals({ ...AMPLE, cpuCount: 32, totalMb: 65536, availableMb: 60000 }), policy, 0);
    assert.equal(heavyPlan.grants.length, 6, 'heavy operations follow the budget, not a fixed count');
  });

  it('memory pressure or high swap holds memory-heavy leases with host_memory; light lane is bounded', () => {
    let policy = policyWith();
    let swapped = injectedSignals({ ...AMPLE, swapUsedMb: 7000, pressureLevel: 2 });
    let plan = planGrants([lease(policy, 'build')], swapped, policy, 0);
    assert.equal(Object.values(plan.waits)[0].reason, 'host_memory');
    assert.match(Object.values(plan.waits)[0].detail, /swap 98% used/);
    let capacity = computeCapacity(injectedSignals(AMPLE), policy, [], 0);
    assert.equal(capacity.laneFree.cpu, 2);
  });

  it('a nearly full swap file that macOS keeps after the pressure has gone holds nothing; pressure still does', () => {
    let policy = policyWith();
    // Measured on a 24 GB host after its pressure had gone: 9.4 of 10.2 GB swap, level 1, 72% of the memory free.
    let measured = {
      ...AMPLE,
      totalMb: 24576,
      availableMb: 24576 * 0.72,
      pressureLevel: 1,
      swapTotalMb: 10.2 * 1024,
      swapUsedMb: 9.4 * 1024,
    };
    let waitOf = (signals, profile = 'heavy-test') => Object.values(planGrants([lease(policy, profile)], signals, policy, 0).waits)[0]?.detail;
    for (let profile of ['heavy-test', 'build', 'browser', 'light-test']) assert.equal(waitOf(injectedSignals(measured), profile), undefined, profile);
    assert.equal(waitOf(injectedSignals({ ...measured, pressureLevel: 2 })), 'swap 92% used');
    assert.equal(waitOf(injectedSignals({ ...measured, pressureLevel: 4 })), 'memory pressure level 4');
    assert.match(waitOf(injectedSignals({ ...measured, availableMb: 6000 })), /3072 MB needed, 1904 MB free/);
    assert.equal(waitOf(injectedSignals({ ...measured, pressureLevel: null })), 'swap 92% used', 'without a level the swap counts');
    let linux = injectedSignals(measured);
    linux.memory.pressureLevel = present(1, '% stalled (avg10)', '/proc/pressure/memory');
    assert.equal(waitOf(linux), 'swap 92% used', 'a swap of a fixed size counts');
  });

  it('a bundler build starts in the memory it needs, while a native build waits for more', () => {
    let policy = policyWith();
    let bundler = lease(policy, 'build');
    let native = lease(policy, 'native-build');
    let { grants, waits } = planGrants([native, bundler], injectedSignals({ ...AMPLE, availableMb: policy.reserve.ramMb + 2363 }), policy, 0);
    assert.deepEqual(grants.map(item => item.leaseId), [bundler.leaseId]);
    assert.equal(waits[native.leaseId].reason, 'host_memory');
    assert.match(waits[native.leaseId].detail, /4096 MB needed/);
  });

  it('high swap lets a light request start on the memory available now, while heavy ones wait', () => {
    let policy = policyWith();
    let plan = (values) => {
      let light = lease(policy, 'light-test');
      let heavy = lease(policy, 'heavy-test');
      let { grants, waits } = planGrants([heavy, light], injectedSignals({ ...AMPLE, swapUsedMb: 6666, pressureLevel: 2, ...values }), policy, 0);
      return {
        granted: grants.map(item => item.lane),
        light: waits[light.leaseId],
        heavy: waits[heavy.leaseId],
      };
    };
    let enough = plan({ availableMb: 4096 + 512 });
    assert.deepEqual(enough.granted, ['light']);
    assert.match(enough.heavy.detail, /^swap 93% used$/);
    let short = plan({ availableMb: 4096 + 500 });
    assert.deepEqual(short.granted, []);
    assert.equal(short.light.reason, 'host_memory');
    assert.match(short.light.detail, /light lane: 512 MB needed, 500 MB free after the reserve \(swap 93% used\)/);
    assert.deepEqual(plan({ availableMb: null }).granted, [], 'without the figure the swap decides');
    assert.deepEqual(plan({ pressureLevel: 4 }).granted, [], 'critical pressure holds every request');
    assert.match(plan({ load1m: 22 }).light.detail, /CPU load is too high \(swap 93% used\)/);
  });

  it('a suite that does not state its workers starts beside a lasting small operation; two never run together', () => {
    let policy = policyWith();
    let share = assumedCpuShare(policy, AMPLE.cpuCount);
    let suite = () => lease(policy, 'heavy-test', { overrides: { parallel: share } });
    let service = {
      ...lease(policy, 'dev-server'),
      state: 'running',
      startedAt: 0,
    };
    let { grants } = planGrants([service, suite(), suite()], injectedSignals(AMPLE), policy, 0);
    assert.equal(grants.length, 1);
    for (let cpuCount of [1, 2, 4, 6, 8, 10, 14, 32, 64]) {
      let { budget } = computeCapacity(injectedSignals({ ...AMPLE, cpuCount }), policy, [], 0);
      let part = assumedCpuShare(policy, cpuCount);
      assert.ok(part >= 1 && (part < budget.cpu || budget.cpu === 1), `${part} of ${budget.cpu}`);
      if (budget.cpu >= 3) assert.ok(part * 2 > budget.cpu, `${part} of ${budget.cpu}`);
    }
    assert.equal(assumedCpuShare(policyWith({ budgetPercent: 50 }), 14), 3);
  });

  it('an aged request waits for work, however long it runs', () => {
    let policy = policyWith();
    let now = policy.agingMs * 2;
    let whole = lease(policy, 'heavy-test', { overrides: { parallel: 10 }, requestedAt: now - policy.agingMs });
    let grantsBeside = (profile, cpu, values = {}, more = []) => planGrants([{
      ...lease(policy, profile, { overrides: { cpu } }),
      state: 'running',
      lane: 'main',
      startedAt: now - policy.agingMs,
      ...values,
    }, ...more, whole], injectedSignals(AMPLE), policy, now).grants.length;
    assert.equal(grantsBeside('heavy-test', 4), 0);
    assert.equal(grantsBeside('light-test', 1), 0);
    assert.equal(grantsBeside('dev-server', 4), 1);
    assert.equal(grantsBeside('dev-server', 4, { inheritedFrom: 'op-ended' }), 1, 'a service left behind holds only its own cores');
    let inside = {
      ...lease(policy, 'heavy-test', { overrides: { cpu: 0 } }),
      state: 'running',
      startedAt: 0,
      within: 'op-service',
    };
    assert.equal(grantsBeside('dev-server', 4, { leaseId: 'op-service' }, [inside]), 0, 'work runs inside the service');
  });

  it('an aged request for the whole lane passes a small service that lasts, not a large or a recent one', () => {
    let policy = policyWith();
    let now = policy.agingMs * 2;
    let granted = (cpu, startedAt, values = {}) => {
      let holder = {
        ...lease(policy, 'dev-server', { overrides: { cpu } }),
        state: 'running',
        startedAt,
      };
      let whole = lease(policy, 'heavy-test', { overrides: { parallel: 10 }, requestedAt: now - policy.agingMs });
      return planGrants([holder, whole], injectedSignals({ ...AMPLE, ...values }), policy, now).grants.length === 1;
    };
    assert.equal(granted(1, 0), true);
    assert.equal(granted(4, 0), true);
    assert.equal(granted(5, 0), false);
    assert.equal(granted(1, now - 1000), false);
    assert.equal(granted(1, 0, { load1m: 14 }), false);
  });

  it('a memory pressure warning leaves the decision to the available memory; a critical level holds', () => {
    let policy = policyWith();
    let waitOf = signals => Object.values(planGrants([lease(policy, 'heavy-test')], injectedSignals({ ...AMPLE, ...signals }), policy, 0).waits)[0];
    assert.equal(waitOf({ pressureLevel: 2 }), undefined);
    assert.equal(waitOf({ pressureLevel: 2, availableMb: 5000 }).reason, 'host_memory');
    assert.equal(waitOf({ pressureLevel: 2, availableMb: null }).detail, 'memory pressure level 2');
    assert.equal(waitOf({ pressureLevel: 4 }).detail, 'memory pressure level 4');
  });

  it('measured external load reduces the CPU budget and the reason names it', () => {
    let policy = policyWith();
    let plan = planGrants([lease(policy, 'build')], injectedSignals({ ...AMPLE, load1m: 9 }), policy, 0);
    let wait = Object.values(plan.waits)[0];
    assert.equal(wait.reason, 'host_cpu');
    assert.match(wait.detail, /4 cores needed, 1 cores free/);
  });

  it('external load does not hold an aged request that would run alone below the CPU count', () => {
    let policy = policyWith();
    let grantsAt = (now, load1m, others = []) => planGrants(
      [lease(policy, 'heavy-test'), ...others],
      injectedSignals({ ...AMPLE, cpuCount: 8, load1m }),
      policy,
      now,
    ).grants.length;
    let running = { ...lease(policy, 'dev-server'), state: 'running', lane: 'main', grantedAt: policy.agingMs - 1000, startedAt: policy.agingMs - 1000 };
    assert.equal(grantsAt(0, 3), 0, 'a fresh request waits for its cores');
    assert.equal(grantsAt(policy.agingMs, 3), 1);
    assert.equal(grantsAt(policy.agingMs, 8), 0, 'a loaded host still holds it');
    assert.equal(grantsAt(policy.agingMs, 3, [running]), 0, 'it does not join a main-lane lease that started lately');
  });

  it('clamps a request larger than the budget, so it runs alone instead of never', () => {
    let policy = policyWith();
    let big = lease(policy, 'build', { overrides: { parallel: 64 } });
    let plan = planGrants([big], injectedSignals(AMPLE), policy, 0);
    assert.equal(plan.grants.length, 1);
  });
});

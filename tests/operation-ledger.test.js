// Durable operation leases in the slot ledger with an injected clock, process table and metrics: idempotency,
// adoption after a restart, PID reuse, heartbeat expiry, orphaned trees, cancel and the bounded history
// (audit acceptance A4 and parts of A7). No real process is signalled.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { SlotLedger } from '../src/runner/slot-ledger.js';
import { injectedSignals } from '../src/operations/host-signals.js';
import { OperationLedger, ADOPTION_WINDOW_MS, sanitizeLabel } from '../src/operations/operation-ledger.js';
import { resolveHostResourcesPolicy, resolveVector } from '../src/operations/profiles.js';

const SIGNALS = injectedSignals({
  cpuCount: 14,
  load1m: 0,
  totalMb: 24576,
  availableMb: 20000,
  pressureLevel: 1,
  swapTotalMb: 7168,
  swapUsedMb: 100,
  gpuUtilizationPct: 0,
  diskFreeMb: 100_000,
});

function fixture({ historyLimit = 200 } = {}) {
  let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'op-ledger-'));
  let clock = { now: 1_000_000 };
  let processes = new Map();
  let policy = resolveHostResourcesPolicy({ rampMs: 0, historyLimit });
  let make = () => new OperationLedger({
    ledger: new SlotLedger({ dir, now: () => clock.now }),
    readSignals: () => SIGNALS,
    readPolicy: () => policy,
    readTable: () => ({ readAt: clock.now, rows: new Map(processes) }),
    pidExists: pid => processes.has(pid),
    now: () => clock.now,
    host: 'test-host',
  });
  let spawnProcess = (pid, name = 'node', { pgid = pid, startedAt = clock.now - 1000 } = {}) => {
    let row = { pid, ppid: 1, pgid, startedAt, rssKb: 1000, cpuPct: 0, cpuSeconds: 0, name };
    processes.set(pid, row);
    return { pid, startedAt, name };
  };
  return { dir, clock, processes, policy, make, spawnProcess };
}

function request(policy, holder, profile = 'build', extra = {}) {
  let { vector, light } = resolveVector(policy, profile);
  return {
    key: extra.key ?? `auto:${Math.random()}`,
    explicitKey: Boolean(extra.key),
    profile,
    vector,
    light,
    holder,
    project: extra.project ?? 'P',
    taskId: extra.taskId ?? 'T-1',
    label: extra.label ?? 'fixture',
    command: 'npm',
  };
}

describe('operation leases in the slot ledger', () => {
  let ctx;
  beforeEach(() => {
    ctx = fixture();
  });
  afterEach(() => {
    fs.rmSync(ctx.dir, { recursive: true, force: true });
  });

  it('grants at once when the vector fits and keeps the slots untouched', async () => {
    let ops = ctx.make();
    let holder = ctx.spawnProcess(500);
    let { lease } = await ops.request(request(ctx.policy, holder));
    assert.equal(lease.state, 'granted');
    assert.equal(lease.lane, 'main');
    let stored = JSON.parse(fs.readFileSync(path.join(ctx.dir, 'slots.json'), 'utf8'));
    assert.deepEqual(stored.slots, {});
    assert.ok(stored.operations[lease.leaseId]);
  });

  it('is idempotent on the key: the same holder gets its lease, another holder is a duplicate', async () => {
    let ops = ctx.make();
    let holder = ctx.spawnProcess(500);
    let first = await ops.request(request(ctx.policy, holder, 'build', { key: 'T-1:build' }));
    let again = await ops.request(request(ctx.policy, holder, 'build', { key: 'T-1:build' }));
    assert.equal(again.lease.leaseId, first.lease.leaseId);
    let other = await ops.request(request(ctx.policy, ctx.spawnProcess(501), 'build', { key: 'T-1:build' }));
    assert.equal(other.lease, null);
    assert.equal(other.duplicate.active.leaseId, first.lease.leaseId);
    assert.equal(Object.keys(ops.read().operations).length, 1);
  });

  it('returns the recorded result of a finished request with the same explicit key (no second run)', async () => {
    let ops = ctx.make();
    let holder = ctx.spawnProcess(500);
    let { lease } = await ops.request(request(ctx.policy, holder, 'build', { key: 'T-1:build' }));
    await ops.release(lease.leaseId, { exitReason: 'success', exitCode: 0 });
    let repeat = await ops.request(request(ctx.policy, ctx.spawnProcess(502), 'build', { key: 'T-1:build' }));
    assert.equal(repeat.lease, null);
    assert.equal(repeat.duplicate.finished.leaseId, lease.leaseId);
    assert.equal(repeat.duplicate.finished.exitCode, 0);
  });

  describe('inside the process tree of another operation', () => {
    let ops;
    let outer;
    // The wrapper 600 runs the tree of 601, in which 602 asks for a lease.
    let outerLease = async (profile) => {
      ({ lease: outer } = await ops.request(request(ctx.policy, ctx.spawnProcess(600), profile, { key: 'outer' })));
      return outer;
    };
    let startTree = async () => {
      let identity = ctx.spawnProcess(601);
      ctx.processes.get(601).ppid = 600;
      await ops.markRunning(outer.leaseId, {
        rootPid: 601,
        pgid: 601,
        startedAt: identity.startedAt,
        name: 'node',
        identity,
      });
    };
    let ask = (profile, extra = {}) => ops.request({
      ...request(ctx.policy, ctx.spawnProcess(602), profile, extra),
      insideParent: true,
      ...extra,
    });
    beforeEach(() => {
      ops = ctx.make();
      let spawnProcess = ctx.spawnProcess;
      ctx.spawnProcess = (pid, ...rest) => {
        let identity = spawnProcess(pid, ...rest);
        if (pid === 602) ctx.processes.get(pid).ppid = 601;
        return identity;
      };
    });

    it('uses the lease of its parent, and gives nothing back twice', async () => {
      await outerLease('browser');
      await startTree();
      let { lease } = await ask('browser');
      assert.deepEqual([lease.state, lease.within, lease.vector.cpu, lease.vector.exclusive], ['granted', outer.leaseId, 0, []]);
      let entry = await ops.release(lease.leaseId, { exitReason: 'success', exitCode: 0 });
      assert.equal(entry.within, outer.leaseId);
      let other = await ops.request(request(ctx.policy, ctx.spawnProcess(700), 'browser'));
      assert.equal(other.lease.wait.reason, 'exclusive_held', 'the parent still holds the browser');
    });

    it('waits a moment for a parent whose tree is not recorded yet', async () => {
      await outerLease('browser');
      ctx.spawnProcess(601);
      ctx.processes.get(601).ppid = 600;
      assert.equal((await ask('browser')).starting, true);
      await startTree();
      assert.equal((await ask('browser')).lease.within, outer.leaseId);
    });

    it('is refused at once when the parent reserved too little or has the same key', async () => {
      await outerLease('light-test');
      await startTree();
      await assert.rejects(ask('heavy-test'), { code: 'nested_lease', message: /4 cores needed, 1 reserved/ });
      await assert.rejects(ask('browser', { nested: true, key: 'outer' }), /same key/);
      let beside = await ask('heavy-test', { nested: true });
      assert.deepEqual([beside.lease.state, beside.lease.within, beside.lease.vector.cpu], ['granted', undefined, 4]);
      assert.equal(Object.keys(ops.read().operations).length, 2);
    });

    it('is refused more capacity than the host has beside the parent', async () => {
      await outerLease('browser');
      await startTree();
      let vector = { ...outer.vector, cpu: 9 };
      await assert.rejects(ask('browser', { nested: true, vector }), { code: 'nested_lease' });
    });

    describe('that ends before the operations inside it', () => {
      let second;
      let active = () => Object.values(ops.read().operations).filter(lease => lease.state !== 'waiting');
      let held = () => active().reduce((sum, lease) => sum + lease.vector.cpu, 0);
      // 602 and 603 start operations in groups of their own, 610 and 611.
      let startInside = async (pid, root) => {
        let holder = ctx.spawnProcess(pid);
        ctx.processes.get(pid).ppid = 601;
        let { lease } = await ops.request({
          ...request(ctx.policy, holder, 'browser'),
          insideParent: true,
        });
        let identity = ctx.spawnProcess(root);
        ctx.processes.get(root).ppid = pid;
        await ops.markRunning(lease.leaseId, {
          rootPid: root,
          pgid: root,
          startedAt: identity.startedAt,
          name: 'node',
          identity,
        });
        return lease;
      };
      let endParent = {
        'by itself': async () => {
          ctx.processes.delete(601);
          await ops.release(outer.leaseId, { exitReason: 'success', exitCode: 0 });
          ctx.processes.delete(600);
        },
        'after its wrapper was killed': async () => {
          ctx.processes.delete(600);
          ctx.clock.now += 1000;
          await ops.reconcile();
          ctx.processes.delete(601);
        },
        'together with its wrapper': async () => {
          ctx.processes.delete(600);
          ctx.processes.delete(601);
        },
      };
      beforeEach(async () => {
        await outerLease('browser');
        await startTree();
        second = (await ops.request(request(ctx.policy, ctx.spawnProcess(700), 'browser'))).lease;
      });
      for (let [how, endOuter] of Object.entries(endParent)) {
        it(`${how}: its reservation goes with the last of them, once`, async () => {
          let inside = [await startInside(602, 610), await startInside(603, 611)];
          await endOuter();
          for (let pid of [602, 603]) ctx.processes.get(pid).ppid = 1;
          ctx.clock.now += 1000;
          let waits = await ops.heartbeat(second.leaseId);
          assert.deepEqual([waits.state, waits.wait.reason, held()], ['waiting', 'exclusive_held', outer.vector.cpu]);

          let nested = await ops.request({
            ...request(ctx.policy, ctx.spawnProcess(620), 'browser'),
            insideParent: true,
          });
          assert.equal(nested.lease.state, 'waiting', 'a stranger still queues');
          await ops.release(nested.lease.leaseId, { exitReason: 'cancelled_waiting' });
          for (let [pid, root] of [[621, 610], [622, 611]]) {
            let holder = ctx.spawnProcess(pid);
            ctx.processes.get(pid).ppid = root;
            let { lease } = await ops.request({
              ...request(ctx.policy, holder, 'browser'),
              insideParent: true,
            });
            assert.deepEqual([lease.state, held()], ['granted', outer.vector.cpu], 'work in either tree uses the reservation');
            await ops.release(lease.leaseId, { exitReason: 'success', exitCode: 0 });
          }

          await ops.release(inside[0].leaseId, { exitReason: 'success', exitCode: 0 });
          assert.deepEqual([(await ops.get(second.leaseId)).state, held()], ['waiting', outer.vector.cpu]);
          ctx.processes.delete(603);
          ctx.processes.delete(611);
          ctx.clock.now += 1000;
          await ops.reconcile();
          assert.deepEqual(active().map(lease => lease.leaseId), [second.leaseId]);
          let ended = ops.history().filter(entry => [outer, ...inside].some(lease => lease.leaseId === entry.leaseId));
          assert.deepEqual(ended.map(entry => entry.leaseId), [outer.leaseId, ...inside.map(lease => lease.leaseId)]);
          assert.ok(ended.slice(1).every(entry => entry.within));
        });
      }
    });

    // An operation in a group of its own below `parentPid`; its holder is `pid`.
    let nest = async (parentPid, pid, root, profile, extra = {}) => {
      let holder = ctx.spawnProcess(pid);
      ctx.processes.get(pid).ppid = parentPid;
      let { lease } = await ops.request({
        ...request(ctx.policy, holder, profile, extra),
        insideParent: true,
        ...extra,
      });
      if (lease.state !== 'granted') return lease;
      let identity = ctx.spawnProcess(root);
      ctx.processes.get(root).ppid = pid;
      await ops.markRunning(lease.leaseId, {
        rootPid: root,
        pgid: root,
        startedAt: identity.startedAt,
        name: 'node',
        identity,
      });
      return ops.get(lease.leaseId);
    };

    it('uses the reservation of the nearest operation around it', async () => {
      await outerLease('browser');
      await startTree();
      let middle = await nest(601, 610, 611, 'heavy-test', { nested: true, vector: { ...outer.vector, cpu: 6, exclusive: [] } });
      assert.equal(middle.vector.cpu, 6);
      let inner = await nest(611, 620, 621, 'heavy-test', { vector: { ...outer.vector, cpu: 6, exclusive: [] } });
      assert.deepEqual([inner.state, inner.within], ['running', middle.leaseId]);
      await assert.rejects(nest(621, 630, 631, 'browser'), /shared is not reserved/, 'the outermost reservation is not the nearest');
      await assert.rejects(nest(621, 630, 631, 'light-test', { key: 'outer' }), /same key/);
    });

    it('that is left behind keeps what it asked for, not all that its parent held', async () => {
      let whole = { ...request(ctx.policy, ctx.spawnProcess(600), 'heavy-test'), vector: { cpu: 10, ramMb: 6000, gpu: 0, diskMb: 0, exclusive: ['browser:shared'] } };
      ({ lease: outer } = await ops.request(whole));
      await startTree();
      let vector = { cpu: 1, ramMb: 500, gpu: 0, diskMb: 0, exclusive: [] };
      let service = await nest(601, 610, 611, 'dev-server', { vector });
      let job = await nest(601, 620, 621, 'heavy-test', { vector: { ...vector, cpu: 4 } });
      let { lease: build } = await ops.request(request(ctx.policy, ctx.spawnProcess(700), 'build'));
      ctx.clock.now += 100;
      let { lease: late } = await ops.request({ ...request(ctx.policy, ctx.spawnProcess(701), 'heavy-test'), vector: { ...vector, cpu: 4 } });
      assert.deepEqual([build.state, late.state], ['waiting', 'waiting']);

      ctx.processes.delete(601);
      await ops.release(outer.leaseId, { exitReason: 'success', exitCode: 0 });
      assert.deepEqual((await ops.get(service.leaseId)).vector, { ...vector, cpu: 5, ramMb: 1000 });
      assert.deepEqual([(await ops.get(build.leaseId)).state, (await ops.get(late.leaseId)).state], ['granted', 'waiting']);
      await ops.release(job.leaseId, { exitReason: 'success', exitCode: 0 });
      assert.deepEqual((await ops.get(service.leaseId)).vector, vector);
      assert.equal((await ops.get(late.leaseId)).state, 'granted');
    });

    it('that are left behind never hold more together than their parent held', async () => {
      await outerLease('heavy-test');
      await startTree();
      let first = await nest(601, 610, 611, 'heavy-test');
      await nest(601, 620, 621, 'heavy-test');
      ctx.processes.delete(601);
      await ops.release(outer.leaseId, { exitReason: 'success', exitCode: 0 });
      assert.deepEqual((await ops.get(first.leaseId)).vector, outer.vector);
    });

    it('names --nested in a refusal only where the host has room for both', async () => {
      await outerLease('dev-server');
      await startTree();
      await assert.rejects(ask('heavy-test'), /--nested/);
      await assert.rejects(ask('heavy-test', { vector: { ...outer.vector, cpu: 10 } }), error => !error.message.includes('--nested'));
    });

    it('is a parent only by the ledger: another process queues like everyone', async () => {
      await outerLease('browser');
      await startTree();
      let stranger = ctx.spawnProcess(700);
      let { lease } = await ops.request({
        ...request(ctx.policy, stranger, 'browser'),
        insideParent: true,
      });
      assert.deepEqual([lease.state, lease.within], ['waiting', undefined]);
    });
  });

  it('A4: a SIGKILLed holder releases its lease at the next sweep and the waiter behind it is granted once', async () => {
    let ops = ctx.make();
    let holderA = ctx.spawnProcess(600);
    let holderB = ctx.spawnProcess(601);
    let a = await ops.request(request(ctx.policy, holderA, 'browser', { taskId: 'A' }));
    let b = await ops.request(request(ctx.policy, holderB, 'browser', { taskId: 'B' }));
    assert.equal(a.lease.state, 'granted');
    assert.equal(b.lease.state, 'waiting');
    assert.equal(b.lease.wait.reason, 'exclusive_held');
    ctx.processes.delete(600);
    ctx.clock.now += 1000;
    let after = await ops.heartbeat(b.lease.leaseId);
    assert.equal(after.state, 'granted');
    assert.equal(ops.read().operations[a.lease.leaseId], undefined);
    let history = ops.history();
    assert.equal(history.at(-1).exitReason, 'abandoned_granted');
    ctx.clock.now += 1000;
    let again = await ops.heartbeat(b.lease.leaseId);
    assert.equal(again.grantedAt, after.grantedAt, 'granted exactly once');
  });

  it('A4: a live PID with a different start time is PID reuse: the lease is released without any signal', async () => {
    let ops = ctx.make();
    let holder = ctx.spawnProcess(700);
    let { lease } = await ops.request(request(ctx.policy, holder, 'build'));
    await ops.markRunning(lease.leaseId, {
      rootPid: 701,
      pgid: 701,
      startedAt: ctx.clock.now,
      name: 'npm',
      identity: ctx.spawnProcess(701, 'npm', { startedAt: ctx.clock.now }),
    });
    // Both the holder and the tree root end, and unrelated processes get the same PIDs later.
    ctx.processes.delete(700);
    ctx.processes.delete(701);
    ctx.clock.now += 60_000;
    ctx.spawnProcess(700, 'node', { startedAt: ctx.clock.now - 10 });
    ctx.spawnProcess(701, 'npm', { startedAt: ctx.clock.now - 10, pgid: 999 });
    let ledger = ctx.make();
    await ledger.transact(() => {});
    assert.equal(ledger.read().operations[lease.leaseId], undefined);
    assert.equal(ledger.history().at(-1).exitReason, 'holder_lost');
  });

  it('keeps an orphaned tree counted until it ends, then releases it', async () => {
    let ops = ctx.make();
    let holder = ctx.spawnProcess(800);
    let { lease } = await ops.request(request(ctx.policy, holder, 'build'));
    let root = ctx.spawnProcess(801, 'npm', { startedAt: ctx.clock.now });
    await ops.markRunning(lease.leaseId, { rootPid: 801, pgid: 801, startedAt: root.startedAt, name: 'npm', identity: root });
    ctx.processes.delete(800);
    ctx.clock.now += 1000;
    await ops.transact(() => {});
    assert.equal(ops.read().operations[lease.leaseId].state, 'orphaned');
    ctx.processes.delete(801);
    ctx.clock.now += 1000;
    await ops.transact(() => {});
    assert.equal(ops.read().operations[lease.leaseId], undefined);
    assert.equal(ops.history().at(-1).exitReason, 'orphan_ended');
  });

  it('ends an orphaned tree whose root PID another process took, with the terminal time and reason', async () => {
    let ops = ctx.make();
    let holder = ctx.spawnProcess(820);
    let { lease } = await ops.request(request(ctx.policy, holder, 'build'));
    let root = ctx.spawnProcess(821, 'npm', { startedAt: ctx.clock.now });
    await ops.markRunning(lease.leaseId, { rootPid: 821, pgid: 821, startedAt: root.startedAt, name: 'npm', identity: root });
    // The holder crashes; the tree still runs, so the lease is kept as orphaned.
    ctx.processes.delete(820);
    ctx.clock.now += 1000;
    await ops.transact(() => {});
    let orphaned = ops.read().operations[lease.leaseId];
    assert.equal(orphaned.state, 'orphaned');
    assert.equal(orphaned.holderLost.reason, 'holder process gone');
    // The tree ends and the system gives its PID, and so its group ID, to an unrelated new group leader.
    ctx.processes.delete(821);
    ctx.clock.now += 5000;
    ctx.spawnProcess(821, 'Safari', { startedAt: ctx.clock.now - 100 });
    ctx.clock.now += 1000;
    await ops.transact(() => {});
    assert.equal(ops.read().operations[lease.leaseId], undefined, 'the reused PID does not keep the lease');
    let entry = ops.history().at(-1);
    assert.equal(entry.exitReason, 'orphan_ended');
    assert.equal(entry.endedAt, ctx.clock.now);
    assert.deepEqual(entry.lost, {
      at: orphaned.holderLost.at,
      reason: 'holder process gone',
    });
  });

  it('reconcile ends the lease of a crashed holder without another change', async () => {
    let ops = ctx.make();
    let { lease } = await ops.request(request(ctx.policy, ctx.spawnProcess(825), 'build'));
    ctx.processes.delete(825);
    ctx.clock.now += 1000;
    let ended = await ops.reconcile();
    assert.deepEqual(ended.map(entry => [entry.leaseId, entry.exitReason, entry.lost?.reason]), [
      [
        lease.leaseId,
        'abandoned_granted',
        'holder process gone',
      ],
    ]);
  });

  it('counts the requests suppressed as duplicates of a running operation', async () => {
    let ops = ctx.make();
    let first = await ops.request(request(ctx.policy, ctx.spawnProcess(830), 'build', { key: 'release:P:abc123' }));
    let retry = await ops.request(request(ctx.policy, ctx.spawnProcess(831), 'build', { key: 'release:P:abc123' }));
    assert.equal(retry.lease, null);
    assert.equal(retry.duplicate.active.leaseId, first.lease.leaseId);
    assert.equal(ops.read().operations[first.lease.leaseId].duplicates, 1);
  });

  it('expires a lease after three missed heartbeats', async () => {
    let ops = ctx.make();
    let holder = ctx.spawnProcess(900);
    let { lease } = await ops.request(request(ctx.policy, holder, 'build'));
    ctx.clock.now += ctx.policy.heartbeatMs * 3 + 1;
    await ops.transact(() => {});
    assert.equal(ops.read().operations[lease.leaseId], undefined);
  });

  it('A4: a waiter whose holder died keeps its place for adoption by the same key, and runs once', async () => {
    let ops = ctx.make();
    let blocker = await ops.request(request(ctx.policy, ctx.spawnProcess(1000), 'browser', { taskId: 'blocker' }));
    let original = await ops.request(request(ctx.policy, ctx.spawnProcess(1001), 'browser', { key: 'T-9:e2e', taskId: 'T-9' }));
    assert.equal(original.lease.state, 'waiting');
    ctx.processes.delete(1001);
    ctx.clock.now += 1000;
    await ops.transact(() => {});
    assert.ok(ops.read().operations[original.lease.leaseId].holderLost);
    // A restarted caller asks again with the same key and adopts the waiter (same lease, same place).
    let restarted = ctx.make();
    let adopted = await restarted.request(request(ctx.policy, ctx.spawnProcess(1002), 'browser', { key: 'T-9:e2e', taskId: 'T-9' }));
    assert.equal(adopted.adopted, true);
    assert.equal(adopted.lease.leaseId, original.lease.leaseId);
    assert.equal(adopted.lease.requestedAt, original.lease.requestedAt);
    await restarted.release(blocker.lease.leaseId, { exitReason: 'success', exitCode: 0 });
    let granted = await restarted.heartbeat(original.lease.leaseId);
    assert.equal(granted.state, 'granted');
    let leases = Object.values(restarted.read().operations).filter(item => item.keyHash === granted.keyHash);
    assert.equal(leases.length, 1);
  });

  it('a waiter that reports again after missed heartbeats keeps its place past the adoption window and is granted', async () => {
    let ops = ctx.make();
    let blocker = await ops.request(request(ctx.policy, ctx.spawnProcess(1200), 'browser'));
    let holder = { ...ctx.spawnProcess(1201), token: 'first' };
    let { lease: { leaseId, requestedAt } } = await ops.request(request(ctx.policy, holder, 'browser', { key: 'late' }));
    ctx.clock.now += 1000;
    let later = { ...ctx.spawnProcess(1202), token: 'later' };
    let next = await ops.request(request(ctx.policy, later, 'browser'));
    let step = async (ms) => {
      ctx.clock.now += ms;
      await ops.heartbeat(blocker.lease.leaseId);
      await ops.heartbeat(next.lease.leaseId, { holder: later });
    };
    for (let i = 0; i < 4; i++) await step(ctx.policy.heartbeatMs);
    assert.equal(ops.read().operations[leaseId].holderLost.reason, 'heartbeat expired');
    let back = await ops.heartbeat(leaseId, { holder });
    assert.equal(back.holderLost, null);
    assert.equal(back.requestedAt, requestedAt);
    // An equal request finds a waiter with a holder: it joins and takes nothing over.
    let equal = await ops.request(request(ctx.policy, ctx.spawnProcess(1203), 'browser', { key: 'late' }));
    assert.equal(equal.duplicate.active.leaseId, leaseId);
    for (let waited = 0; waited <= ADOPTION_WINDOW_MS; waited += ctx.policy.heartbeatMs) {
      await step(ctx.policy.heartbeatMs);
      assert.equal((await ops.heartbeat(leaseId, { holder }))?.state, 'waiting');
    }
    await ops.release(blocker.lease.leaseId, { exitReason: 'success', exitCode: 0 });
    assert.equal((await ops.heartbeat(leaseId, { holder })).state, 'granted');
    assert.equal(ops.read().operations[next.lease.leaseId].state, 'waiting', 'the later request stays behind it');
  });

  it('a waiter that reports again after another request adopted its lease does not take it back', async () => {
    let ops = ctx.make();
    let blocker = await ops.request(request(ctx.policy, ctx.spawnProcess(1300), 'browser'));
    let first = { ...ctx.spawnProcess(1301), token: 'first' };
    let { lease: { leaseId } } = await ops.request(request(ctx.policy, first, 'browser', { key: 'taken' }));
    for (let i = 0; i < 4; i++) {
      ctx.clock.now += ctx.policy.heartbeatMs;
      await ops.heartbeat(blocker.lease.leaseId);
    }
    let second = { ...ctx.spawnProcess(1302), token: 'second' };
    assert.equal((await ops.request(request(ctx.policy, second, 'browser', { key: 'taken' }))).adopted, true);
    ctx.clock.now += 1000;
    let before = ops.read().operations[leaseId];
    assert.equal(await ops.heartbeat(leaseId, { holder: first }), null);
    assert.deepEqual(ops.read().operations[leaseId], {
      ...before,
      wait: ops.read().operations[leaseId].wait,
      capacityWait: ops.read().operations[leaseId].capacityWait,
    });
    assert.equal((await ops.heartbeat(leaseId, { holder: second })).holder.token, 'second');
    await ops.release(blocker.lease.leaseId, { exitReason: 'success', exitCode: 0 });
    assert.equal(await ops.heartbeat(leaseId, { holder: first }), null);
    assert.equal((await ops.heartbeat(leaseId, { holder: second })).state, 'granted');
  });

  it('drops an unadopted waiter after the adoption window', async () => {
    let ops = ctx.make();
    await ops.request(request(ctx.policy, ctx.spawnProcess(1100), 'browser'));
    let waiting = await ops.request(request(ctx.policy, ctx.spawnProcess(1101), 'browser'));
    ctx.processes.delete(1101);
    ctx.clock.now += 1000;
    await ops.transact(() => {});
    ctx.clock.now += ADOPTION_WINDOW_MS + 1;
    ctx.spawnProcess(1100, 'node', { startedAt: ops.read().operations[Object.keys(ops.read().operations)[0]].holder.startedAt });
    await ops.transact(() => {});
    assert.equal(ops.read().operations[waiting.lease.leaseId], undefined);
    assert.equal(ops.history().at(-1).exitReason, 'abandoned_waiting');
  });

  it('A7: cancel of a waiting lease marks it; the holder withdraws it and it never starts', async () => {
    let ops = ctx.make();
    await ops.request(request(ctx.policy, ctx.spawnProcess(1200), 'browser'));
    let waiting = await ops.request(request(ctx.policy, ctx.spawnProcess(1201), 'browser'));
    let cancel = await ops.cancel(waiting.lease.leaseId);
    assert.equal(cancel.found, true);
    assert.equal(cancel.state, 'waiting');
    let lease = await ops.get(waiting.lease.leaseId);
    assert.ok(lease.cancelRequestedAt);
    assert.equal(lease.grantedAt, undefined);
  });

  it('keeps the history bounded and sanitized', async () => {
    fs.rmSync(ctx.dir, { recursive: true, force: true });
    ctx = fixture({ historyLimit: 3 });
    let ops = ctx.make();
    for (let index = 0; index < 5; index++) {
      let { lease } = await ops.request(request(ctx.policy, ctx.spawnProcess(1300 + index), 'light-test', {
        label: `run TOKEN=abc123 with ${'x'.repeat(30)} ${index}`,
      }));
      await ops.release(lease.leaseId, { exitReason: 'success', exitCode: 0 });
    }
    let history = ops.history();
    assert.equal(history.length, 3);
    for (let entry of history) {
      assert.doesNotMatch(JSON.stringify(entry), /abc123|xxxxxxxxxxxxxxxxxxxxxxxx/);
      assert.equal(entry.command, 'npm');
      assert.ok(Number.isFinite(entry.queueMs));
    }
    assert.equal(sanitizeLabel('npm test --token=secret'), 'npm test [redacted]');
  });
});

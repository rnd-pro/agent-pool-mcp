// No heavy work without a reservation: a lease that is gone at the start or during the run, a run inside its
// holder's own process, and requesters with one key that leave before the start. Host metrics are injected; every
// child process is started by the test.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { admitInline, runUnderLease } from '../src/capabilities/admission.js';
import { injectedSignals } from '../src/operations/host-signals.js';
import { OperationLedger } from '../src/operations/operation-ledger.js';
import { EXIT_CANCELLED, EXIT_NOT_STARTED, runOperation } from '../src/operations/operation-runner.js';
import { resolveHostResourcesPolicy, resolveVector } from '../src/operations/profiles.js';
import { identityOf, readProcessTable } from '../src/operations/process-identity.js';
import { SlotLedger } from '../src/runner/slot-ledger.js';

const NODE = process.execPath;
const TAG = 'op-reservation-fixture';
const HEARTBEAT_MS = 200;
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

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(check, timeoutMs = 10_000) {
  let deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let value = await check();
    if (value) return value;
    await pause(20);
  }
  throw new Error('condition not met in time');
}

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('a run without a reservation', () => {
  let dir;
  let marker;
  let policy;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'op-reservation-'));
    marker = path.join(dir, 'ran');
    policy = resolveHostResourcesPolicy({
      rampMs: 0,
      heartbeatMs: HEARTBEAT_MS,
    });
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  let make = () => new OperationLedger({
    ledger: new SlotLedger({ dir }),
    readSignals: () => SIGNALS,
    readPolicy: () => policy,
  });
  let drop = (operations, leaseId) => operations.transact((leases) => { delete leases[leaseId]; });
  let run = (operations, script, extra = {}) => runOperation({
    argv: [NODE, '-e', script, TAG],
    profile: 'browser',
    stdio: 'ignore',
    recheckMs: 50,
    sampleMs: 50,
    cleanupGraceMs: 300,
    operations,
    ...extra,
  });
  let writes = text => `require('node:fs').appendFileSync(${JSON.stringify(marker)}, ${JSON.stringify(text)})`;

  it('stops the command when its lease is gone as it starts', async () => {
    let operations = make();
    let pid = null;
    let { markRunning } = operations;
    operations.markRunning = async (leaseId, tree, ...rest) => {
      pid = tree.rootPid;
      await drop(operations, leaseId);
      return markRunning.call(operations, leaseId, tree, ...rest);
    };
    let result = await run(operations, 'setTimeout(() => {}, 20000)');
    assert.equal(result.exitReason, 'lease_lost');
    assert.equal(result.exitCode, EXIT_CANCELLED);
    assert.equal(result.cleanup.remaining, 0);
    assert.equal(alive(pid), false);
  });

  it('stops the command and releases when the start cannot be recorded', async () => {
    let operations = make();
    let pid = null;
    operations.markRunning = async (_leaseId, tree) => {
      pid = tree.rootPid;
      throw new Error('ledger busy');
    };
    await assert.rejects(run(operations, 'setTimeout(() => {}, 20000)'), /ledger busy/);
    assert.equal(alive(pid), false);
    assert.deepEqual(operations.read().operations, {});
  });

  it('does not start the command when its lease ended after the grant', async () => {
    let operations = make();
    let onEvent = ({ type, leaseId }) => {
      if (type === 'granted') dropped = drop(operations, leaseId);
    };
    let dropped = null;
    let result = await run(operations, writes('x'), { onEvent });
    await dropped;
    assert.equal(result.exitReason, 'lease_lost');
    assert.equal(result.exitCode, EXIT_NOT_STARTED);
    assert.equal(fs.existsSync(marker), false);
  });

  describe('inside the process of its holder', () => {
    let resource = {
      id: 'fixture.inline',
      operationProfile: 'build',
      limits: { concurrency: 1 },
    };
    let admit = async operations => (await admitInline({
      operations,
      resource,
      key: 'inline:1',
      labels: {},
      recheckMs: 50,
    })).lease;

    it('keeps its lease through missed heartbeats, up to its time limit', async () => {
      let operations = make();
      let lease = await admit(operations);
      let beat = operations.heartbeat;
      operations.heartbeat = async () => { throw new Error('busy'); };
      let other = make();
      let seen = null;
      let result = await runUnderLease({
        operations,
        lease,
        timeoutMs: 5000,
        recheckMs: 50,
        run: async () => {
          await pause(HEARTBEAT_MS * 4);
          await other.reconcile();
          seen = other.read().operations[lease.leaseId]?.state;
        },
      });
      operations.heartbeat = beat;
      assert.equal(seen, 'running');
      assert.equal(result.stop, null);
      assert.equal(operations.history().at(-1).exitReason, 'success');
      assert.deepEqual(operations.read().operations, {});

      let forgotten = await admit(operations);
      await operations.markRunning(forgotten.leaseId, null, Date.now(), { heldUntil: Date.now() + 100 });
      await pause(HEARTBEAT_MS * 4);
      await other.reconcile();
      assert.deepEqual(other.read().operations, {}, 'a lease nobody reports for ends after its limit');
    });

    it('does not start without the lease, and stops when the lease goes', async () => {
      let operations = make();
      let lease = await admit(operations);
      await drop(operations, lease.leaseId);
      let started = false;
      let options = {
        operations,
        timeoutMs: 5000,
        recheckMs: 50,
      };
      let refused = await runUnderLease({
        ...options,
        lease,
        run: async () => { started = true; },
      });
      assert.deepEqual([refused.stop, refused.started, started], ['lease_lost', false, false]);

      lease = await admit(operations);
      let stopped = await runUnderLease({
        ...options,
        lease,
        run: async (signal) => {
          await drop(operations, lease.leaseId);
          await new Promise((_resolve, reject) => {
            signal.addEventListener('abort', () => reject(signal.reason), { once: true });
          });
        },
      });
      assert.deepEqual([stopped.stop, stopped.started], ['lease_lost', true]);
    });

    it('releases the lease when the start cannot be recorded', async () => {
      let operations = make();
      let lease = await admit(operations);
      operations.markRunning = async () => { throw new Error('ledger busy'); };
      await assert.rejects(runUnderLease({
        operations,
        lease,
        timeoutMs: 5000,
        recheckMs: 50,
        run: async () => assert.fail('must not run'),
      }), /ledger busy/);
      assert.deepEqual(operations.read().operations, {});
    });
  });

  describe('requesters with one key', () => {
    let blocker;
    let operations;
    let holderOf = pid => ({
      ...identityOf(readProcessTable().rows.get(pid)),
      token: `fixture-${pid}`,
    });
    beforeEach(async () => {
      operations = make();
      let { vector, light } = resolveVector(policy, 'browser');
      blocker = (await operations.request({
        key: 'blocker',
        profile: 'browser',
        vector,
        light,
        holder: holderOf(process.pid),
      })).lease;
    });
    // The wait of the first caller, whose lease another request then holds.
    let adoptedWait = async (adopter) => {
      let result = run(make(), writes('x'), { key: 'same' });
      let lease = await waitFor(() => Object.values(operations.read().operations).find(item => item.state === 'waiting'));
      await operations.transact((leases, { now }) => {
        Object.assign(leases[lease.leaseId], {
          holder: adopter,
          heartbeatAt: now,
          updatedAt: now,
        });
      });
      await pause(200);
      return {
        lease,
        result,
      };
    };
    let deadHolder = () => {
      let { pid } = spawnSync(NODE, ['-e', '']);
      return {
        pid,
        startedAt: Date.now() - 1000,
        name: 'node',
        token: 'dead',
      };
    };
    let ran = () => (fs.existsSync(marker) ? fs.readFileSync(marker, 'utf8') : '');

    it('a living caller runs the operation when the one that adopted it was killed', async () => {
      let { result } = await adoptedWait(deadHolder());
      await operations.release(blocker.leaseId, { exitReason: 'success' });
      let { exitCode, exitReason } = await result;
      assert.deepEqual([exitCode, exitReason, ran()], [0, 'success', 'x']);
      assert.deepEqual(operations.read().operations, {});
    });

    it('a living caller runs the operation when the one that adopted it gave up', async () => {
      let adopter = {
        ...holderOf(process.pid),
        token: 'adopter',
      };
      let { lease, result } = await adoptedWait(adopter);
      await operations.release(lease.leaseId, { exitReason: 'cancelled_waiting' }, adopter);
      await operations.release(blocker.leaseId, { exitReason: 'success' });
      assert.deepEqual([(await result).exitReason, ran()], ['success', 'x']);
    });

    it('a cancel of the operation ends it for every caller', async () => {
      let adopter = {
        ...holderOf(process.pid),
        token: 'adopter',
      };
      let { lease, result } = await adoptedWait(adopter);
      await operations.cancel(lease.leaseId);
      await operations.release(lease.leaseId, { exitReason: 'cancelled_waiting' }, adopter);
      assert.deepEqual([(await result).exitReason, ran()], ['duplicate_finished', '']);
    });

    it('a caller that gives up leaves a lease another request holds', async () => {
      let adopter = {
        ...holderOf(process.pid),
        token: 'adopter',
      };
      let { lease, result } = await adoptedWait(adopter);
      let released = await operations.release(lease.leaseId, { exitReason: 'cancelled_waiting' }, lease.holder);
      assert.equal(released, null);
      assert.equal(operations.read().operations[lease.leaseId].holder.token, 'adopter');
      await operations.cancel(lease.leaseId);
      await operations.release(lease.leaseId, { exitReason: 'cancelled_waiting' }, adopter);
      await result;
    });
  });
});

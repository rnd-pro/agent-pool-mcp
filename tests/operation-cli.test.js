// `agent-pool op` as separate processes, the way a shell or an agent uses it, with injected metrics
// (AGENT_POOL_INJECTED_SIGNALS) and fixture policy in a temporary config file: a SIGKILLed holder (A4) and a stub
// agent that waits in the background without turns (A5). Every process here is started by the test and
// tagged `op-cli-fixture`; only those are signalled, by recorded PID.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { SlotLedger } from '../src/runner/slot-ledger.js';
import { OperationLedger } from '../src/operations/operation-ledger.js';

const CLI = fileURLToPath(new URL('../src/operations/cli.js', import.meta.url));
const NODE = process.execPath;
const TAG = 'op-cli-fixture';
const SIGNALS = JSON.stringify({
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

function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(check, timeoutMs = 15_000) {
  let deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let value = await check();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error('condition not met in time');
}

describe('agent-pool op as separate processes', () => {
  let dir;
  let env;
  let started = [];
  let operations;
  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'op-cli-'));
    // The fixture policy is a file in the test's own directory, passed by path: the test never writes a
    // config under any home, even when it runs without the suite's temporary-home preload.
    let config = path.join(dir, 'agent-portal.json');
    fs.writeFileSync(config, JSON.stringify({ agentPortal: { hostResources: { heartbeatMs: 500, rampMs: 0 } } }));
    env = {
      ...process.env,
      PORTAL_CONFIG_PATH: config,
      AGENT_POOL_LEDGER_DIR: dir,
      AGENT_POOL_INJECTED_SIGNALS: SIGNALS,
    };
    operations = new OperationLedger({ ledger: new SlotLedger({ dir }) });
  });
  after(() => {
    for (let pid of started) {
      if (alive(pid)) process.kill(pid, 'SIGKILL');
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  let wrapper = (args, { log = null } = {}) => {
    let out = log ? fs.openSync(log, 'w') : 'ignore';
    let child = spawn(NODE, [CLI, 'op', ...args], { env, stdio: ['ignore', out, out] });
    started.push(child.pid);
    child.done = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })));
    return child;
  };
  let leaseOf = predicate => Object.values(operations.read().operations).find(predicate);

  it('A4: a SIGKILLed holder leaves its running tree orphaned (still holding the browser); a cancel stops that tree and the waiter starts once', async (t) => {
    let holder = wrapper(['run', '--profile', 'browser', '--task', 'A', '--', NODE, '-e', 'setTimeout(() => {}, 60000)', TAG]);
    let running = await waitFor(() => leaseOf(lease => lease.taskId === 'A' && lease.state === 'running'));
    started.push(running.process.rootPid);
    let waiter = wrapper(['run', '--profile', 'browser', '--task', 'B', '--', NODE, '-e', 'setTimeout(() => {}, 300)', TAG]);
    await waitFor(() => leaseOf(lease => lease.taskId === 'B' && lease.wait?.reason === 'exclusive_held'));
    let killedAt = Date.now();
    process.kill(holder.pid, 'SIGKILL');
    await holder.done;
    let orphaned = await waitFor(() => leaseOf(lease => lease.taskId === 'A' && lease.state === 'orphaned'));
    let orphanedAfter = Date.now() - killedAt;
    assert.ok(alive(running.process.rootPid), 'the operation tree outlived its holder');
    assert.equal(leaseOf(lease => lease.taskId === 'B').state, 'waiting', 'no second browser holder while the first tree runs');
    let cancelAt = Date.now();
    let cancel = wrapper(['cancel', orphaned.leaseId]);
    assert.equal((await cancel.done).code, 0);
    await waitFor(() => !alive(running.process.rootPid));
    await waitFor(() => {
      let lease = leaseOf(item => item.taskId === 'B');
      return !lease || lease.state !== 'waiting';
    });
    let grantAfter = Date.now() - cancelAt;
    let outcome = await waiter.done;
    t.diagnostic(`A4 orphaned ${orphanedAfter} ms after SIGKILL (heartbeat 500 ms); waiter granted ${grantAfter} ms after the cancel`);
    assert.equal(outcome.code, 0);
    assert.ok(orphanedAfter <= 2 * 500 + 1000, `orphaned after ${orphanedAfter} ms`);
    let history = operations.history();
    assert.equal(history.filter(entry => entry.taskId === 'B').length, 1, 'the waiter ran once');
    assert.equal(history.find(entry => entry.taskId === 'A').exitReason, 'orphan_ended');
  });

  it('A5: a stub agent queues in the background, ends its turn, and takes no turn until the operation exits', async () => {
    let turns = path.join(dir, 'turns.log');
    let blocker = wrapper(['run', '--profile', 'browser', '--task', 'blocker', '--', NODE, '-e', 'setTimeout(() => {}, 2500)', TAG]);
    await waitFor(() => leaseOf(lease => lease.taskId === 'blocker' && lease.state === 'running'));
    // The stub agent: one turn = one process run; it records the turn, starts `op run` detached in the
    // background (as run_in_background does) and ends.
    let stubTurn = (n) => {
      fs.appendFileSync(turns, `${JSON.stringify({ turn: n, at: Date.now() })}\n`);
    };
    stubTurn(1);
    let background = wrapper(['run', '--profile', 'browser', '--task', 'agent-op', '--', NODE, '-e', 'setTimeout(() => {}, 200)', TAG]);
    let enqueued = await waitFor(() => leaseOf(lease => lease.taskId === 'agent-op'));
    // The harness wakes the agent only when the background process exits.
    let outcome = await background.done;
    stubTurn(2);
    await blocker.done;
    let entry = operations.history().find(item => item.taskId === 'agent-op');
    let lines = fs.readFileSync(turns, 'utf8').trim().split('\n').map(line => JSON.parse(line));
    let during = lines.filter(line => line.at > enqueued.requestedAt && line.at < entry.grantedAt);
    assert.equal(outcome.code, 0);
    assert.ok(entry.queueMs >= 1500, `waited ${entry.queueMs} ms`);
    assert.equal(during.length, 0, 'no agent turn between enqueue and grant');
    assert.equal(lines.length, 2);
  });

  it('ends the wait for an equal operation whose holder and processes were killed', async () => {
    let run = ['run', '--task', 'equal', '--key', 'equal-killed', '--', NODE, '-e', 'setTimeout(() => {}, 60000)', TAG];
    let holder = wrapper(run);
    let running = await waitFor(() => leaseOf(lease => lease.taskId === 'equal' && lease.state === 'running'));
    started.push(running.process.rootPid);
    let log = path.join(dir, 'equal.log');
    let equal = wrapper(run, { log });
    await waitFor(() => fs.readFileSync(log, 'utf8').includes('not running it again'));
    process.kill(holder.pid, 'SIGKILL');
    process.kill(running.process.rootPid, 'SIGKILL');
    let outcome = await Promise.race([equal.done, new Promise(resolve => setTimeout(resolve, 20_000, 'still waiting').unref())]);
    assert.equal(outcome.code, 1);
  });

  for (let signal of ['SIGTERM', 'SIGINT']) {
    it(`stops its operation on ${signal} and says so in its exit status, also while it waits`, async () => {
      let task = `stopped-${signal}`;
      let holder = wrapper(['run', '--profile', 'browser', '--task', task, '--', NODE, '-e', 'setTimeout(() => {}, 60000)', TAG]);
      let running = await waitFor(() => leaseOf(lease => lease.taskId === task && lease.state === 'running'));
      started.push(running.process.rootPid);
      let waiter = wrapper(['run', '--profile', 'browser', '--task', `${task}-waiter`, '--', NODE, '-e', '', TAG]);
      await waitFor(() => leaseOf(lease => lease.taskId === `${task}-waiter` && lease.wait?.reason === 'exclusive_held'));
      process.kill(waiter.pid, signal);
      assert.equal((await waiter.done).code, 75);
      process.kill(holder.pid, signal);
      assert.equal((await holder.done).code, 130);
      assert.equal(alive(running.process.rootPid), false);
      assert.equal(operations.history().find(entry => entry.taskId === task).exitReason, 'cancelled');
    });
  }

  it('prints the status with explicit missing signals', async () => {
    let child = spawn(NODE, [CLI, 'op', 'status', '--json'], { env, stdio: ['ignore', 'pipe', 'ignore'] });
    started.push(child.pid);
    let text = '';
    child.stdout.on('data', (chunk) => {
      text += chunk;
    });
    await new Promise(resolve => child.once('exit', resolve));
    let snapshot = JSON.parse(text);
    assert.ok(snapshot.signals.missing.includes('disk.totalMb'));
    assert.ok(Array.isArray(snapshot.history));
  });
});

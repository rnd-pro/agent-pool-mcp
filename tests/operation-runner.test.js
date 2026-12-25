// `op run` with real, controlled child processes that this test starts (node one-liners tagged
// `op-runner-fixture`): clocks, wake on release, cancel, timeout, cleanup of owned trees, shared services,
// duplicates (audit acceptance A2, A3, A6, A7 at fixture scale). Host metrics are injected; nothing outside
// the fixture's own trees is ever signalled.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { SlotLedger } from '../src/runner/slot-ledger.js';
import { checkoutCommit, commandHash, commandRunOn } from '../src/operations/checkout-commit.js';
import { injectedSignals } from '../src/operations/host-signals.js';
import { OperationLedger } from '../src/operations/operation-ledger.js';
import { EXIT_NOT_STARTED, EXIT_TIMEOUT, EXIT_CANCELLED, cleanupTree, runOperation } from '../src/operations/operation-runner.js';
import { attachOperation } from '../src/operations/shared-services.js';
import { resolveHostResourcesPolicy, resolveVector } from '../src/operations/profiles.js';
import { identityOf, readProcessIdentity, readProcessTable } from '../src/operations/process-identity.js';

const TAG = 'op-runner-fixture';
const NODE = process.execPath;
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

const sleeper = ms => [NODE, '-e', `setTimeout(() => {}, ${ms})`, TAG];
// Root that starts a grandchild in its own group (same tree) and, optionally, one in a new group.
const treeRoot = ({ rootMs, grandchildMs = 30_000, detachedGrandchild = false }) => [NODE, '-e', `
  const { spawn } = require('node:child_process');
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, ${grandchildMs})', '${TAG}'], { stdio: 'ignore', detached: ${detachedGrandchild} });
  child.unref();
  console.log('grandchild ' + child.pid);
  setTimeout(() => {}, ${rootMs});
`, TAG];

function makeOperations(dir, policyOverrides = {}) {
  let policy = resolveHostResourcesPolicy({ rampMs: 0, heartbeatMs: 500, ...policyOverrides });
  return new OperationLedger({
    ledger: new SlotLedger({ dir }),
    readSignals: () => SIGNALS,
    readPolicy: () => policy,
  });
}

function fixtureProcesses() {
  return [...readProcessTable().rows.values()].filter(row => row.name === 'node');
}

function aliveByPid(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitFor(check, timeoutMs = 10_000) {
  let deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let value = await check();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  throw new Error('condition not met in time');
}

/**
 * Processes of nobody's operation in the group `pgid`, and a recorded descendant in its own group.
 * @param {'reused'|'gone'} root what became of the root's PID: another leader has it, or only a member of its group is left
 */
async function strangerGroup(root, started) {
  let sleep = 'setTimeout(() => {}, 60000)';
  let leader = spawn(process.execPath, ['-e', root === 'reused' ? sleep : `
    const child = require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(sleep)}], { stdio: 'ignore' });
    child.once('spawn', () => process.stdout.write(String(child.pid), () => process.exit()));
  `], { stdio: ['ignore', 'pipe', 'ignore'], detached: true });
  let stranger = leader.pid;
  if (root === 'gone') {
    stranger = Number(await new Promise(resolve => leader.stdout.once('data', resolve)));
    if (leader.exitCode === null) await new Promise(resolve => leader.once('exit', resolve));
  }
  let descendant = spawn(process.execPath, ['-e', sleep], { stdio: 'ignore', detached: true });
  started.push(stranger, descendant.pid);
  let startedAt = root === 'reused' ? Date.now() - 60_000 : Date.now() - 2000;
  return {
    stranger,
    descendant: descendant.pid,
    tree: {
      rootPid: leader.pid,
      pgid: leader.pid,
      startedAt,
      name: 'npm',
      identity: {
        pid: leader.pid,
        startedAt,
        name: 'npm',
      },
      descendants: [readProcessIdentity(descendant.pid)],
      groupMembers: [],
    },
  };
}

describe('op run with controlled child processes', () => {
  let dir;
  let started = [];
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'op-runner-'));
  });
  afterEach(() => {
    // Stop only processes this test started itself (by their recorded pid, after an existence check).
    for (let pid of started) {
      if (aliveByPid(pid)) process.kill(pid, 'SIGKILL');
    }
    started = [];
    fs.rmSync(dir, { recursive: true, force: true });
  });

  describe('the commit a command ran on', () => {
    let repo;
    let git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim();
    let command = script => [NODE, '-e', script, TAG];
    let ran = async (argv, cwd = repo) => {
      let operations = makeOperations(path.join(dir, 'ledger'));
      let result = await runOperation({ argv, cwd, profile: 'light-test', stdio: 'ignore', operations });
      return { result, history: operations.history() };
    };

    beforeEach(() => {
      repo = path.join(dir, 'repo');
      fs.mkdirSync(path.join(repo, 'part'), { recursive: true });
      git('init', '-q', '-b', 'main');
      fs.writeFileSync(path.join(repo, 'part', 'file.txt'), 'one');
      git('add', '-A');
      git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid', '-c', 'commit.gpgsign=false', 'commit', '-qm', 'base');
    });

    it('is recorded with the result, and found by the exact command', async () => {
      let commit = git('rev-parse', 'HEAD');
      await ran(command('process.exit(1)'));
      let { result, history } = await ran(command('process.exit(0)'));
      assert.equal(result.commit, commit);
      assert.equal(commandRunOn(history, { commit, argv: command('process.exit(0)') }).exitReason, 'success');
      assert.equal(commandRunOn(history, { commit, argv: command('process.exit(1)') }).exitReason, 'failed');
      assert.equal(commandRunOn(history, { commit, argv: command('process.exit(2)') }), null);
      assert.equal(commandRunOn(history, { commit: '0'.repeat(40), argv: command('process.exit(0)') }), null);
      assert.doesNotMatch(JSON.stringify(history), /process\.exit/, 'the command itself is not stored');
    });

    it('is missing for a changed checkout, a subfolder, a folder without Git and a run that changes files', async () => {
      let ok = command('process.exit(0)');
      assert.equal((await ran(ok, path.join(repo, 'part'))).result.commit, null);
      assert.equal((await ran(ok, dir)).result.commit, null);
      assert.equal((await ran(command("require('fs').writeFileSync('left.txt', '')"))).result.commit, null);
      assert.equal((await ran(ok)).result.commit, null, 'an untracked file');
      fs.rmSync(path.join(repo, 'left.txt'));
      fs.writeFileSync(path.join(repo, 'part', 'file.txt'), 'two');
      assert.equal((await ran(ok)).result.commit, null, 'a changed file');
    });

    it('counts a failure that leaves files behind against an older success, and names no program by its folder', async () => {
      let commit = git('rev-parse', 'HEAD');
      let argv = command("if (process.env.POOL_TEST_FAIL) { require('fs').writeFileSync('left.txt', ''); process.exit(1); }");
      await ran(argv);
      process.env.POOL_TEST_FAIL = '1';
      try {
        let { result, history } = await ran(argv);
        assert.deepEqual([result.exitReason, result.commit, result.startCommit], ['failed', null, commit]);
        assert.equal(commandRunOn(history, { commit, argv }).leaseId, result.leaseId);
      } finally {
        delete process.env.POOL_TEST_FAIL;
      }
      // A success that leaves files is no proof, and none against the older one.
      let left = { commandHash: commandHash(argv), startCommit: commit, commit: null, exitReason: 'success' };
      let clean = { ...left, commit };
      assert.equal(commandRunOn([left], { commit, argv }), null);
      assert.equal(commandRunOn([clean, left], { commit, argv }), clean);
      assert.notEqual(commandHash(['/any/folder/npm', 'test']), commandHash(['npm', 'test']));
    });

    describe('with a Git that hangs', () => {
      let previous;
      let bin;

      beforeEach(() => {
        bin = path.join(dir, 'bin');
        fs.mkdirSync(bin);
        previous = process.env.PATH;
        let real = execFileSync('/bin/sh', ['-c', 'command -v git'], { encoding: 'utf8' }).trim();
        // Only the read of the commit hangs. It ends by itself, in case something leaves it behind.
        fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh
case "$*" in *"rev-parse HEAD --show-toplevel") : > '${path.join(dir, 'reading')}'; exec sleep 8;; esac
exec '${real}' "$@"
`, { mode: 0o755 });
        // After the refusing Keychain program, which the isolation expects first.
        let [first, ...rest] = previous.split(path.delimiter);
        process.env.PATH = [first, bin, ...rest].join(path.delimiter);
      });

      afterEach(() => { process.env.PATH = previous; });

      it('runs the operation without a commit after a short wait', { timeout: 15_000 }, async () => {
        let began = Date.now();
        assert.equal(await checkoutCommit(repo, { limitMs: 100 }), null);
        assert.ok(Date.now() - began < 1500);
        let { result } = await ran(command('process.exit(0)'));
        assert.deepEqual([result.exitReason, result.commit, result.startCommit], ['success', null, null]);
        assert.ok(Date.now() - began < 7000);
      });

      for (let [name, waits] of Object.entries({
        'waits for it': 'wait',
        'ended before it': '',
      })) {
        it(`ends a child of a Git that ${name}`, { timeout: 15_000 }, async () => {
          let pidFile = path.join(dir, 'child-pid');
          fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh
sleep 30 &
echo $! > '${pidFile}'
${waits}
`, { mode: 0o755 });
          assert.equal(await checkoutCommit(repo, { limitMs: 1000 }), null);
          let pid = Number(fs.readFileSync(pidFile, 'utf8'));
          started.push(pid);
          await waitFor(() => !aliveByPid(pid), 2000);
        });
      }

      for (let [name, cancel] of Object.entries({
        'an abort': ({ controller }) => controller.abort(),
        'a cancel in the ledger': ({ operations, leaseId }) => operations.cancel(leaseId),
      })) {
        it(`starts nothing after ${name} during the read, and keeps the lease alive`, { timeout: 15_000 }, async () => {
          let operations = makeOperations(path.join(dir, 'ledger'));
          let beats = 0;
          let heartbeat = operations.heartbeat.bind(operations);
          operations.heartbeat = (...args) => {
            beats += 1;
            return heartbeat(...args);
          };
          let controller = new AbortController();
          let leaseId;
          let started = false;
          let running = runOperation({
            argv: command('process.exit(0)'),
            cwd: repo,
            profile: 'light-test',
            stdio: 'ignore',
            recheckMs: 50,
            operations,
            abort: controller.signal,
            onEvent: (event) => {
              leaseId = event.leaseId;
              started ||= event.type === 'started';
            },
          });
          while (!fs.existsSync(path.join(dir, 'reading'))) await new Promise(resolve => setTimeout(resolve, 10));
          await new Promise(resolve => setTimeout(resolve, 200));
          assert.ok(beats >= 1);
          await cancel({ controller, operations, leaseId });
          let result = await running;
          assert.deepEqual([result.exitReason, result.exitCode, started], ['cancelled_waiting', EXIT_NOT_STARTED, false]);
        });
      }
    });
  });

  it('runs a command and records times, exit reason and peak usage in the history', async () => {
    let ops = makeOperations(dir);
    let result = await runOperation({
      argv: sleeper(700),
      profile: 'light-test',
      label: 'fixture sleep',
      taskId: 'T-run',
      stdio: 'ignore',
      sampleMs: 100,
      operations: ops,
    });
    assert.equal(result.exitReason, 'success');
    assert.equal(result.exitCode, 0);
    assert.ok(result.execMs >= 600 && result.execMs < 3000, `exec ${result.execMs}`);
    assert.ok(Number.isFinite(result.cleanupMs));
    assert.ok(result.usage.samples >= 3);
    assert.ok(result.usage.peakRssMb > 0);
    let entry = ops.history().at(-1);
    assert.equal(entry.label, 'fixture sleep');
    assert.equal(entry.command, path.basename(NODE));
    assert.doesNotMatch(JSON.stringify(entry), /setTimeout/);
  });

  it('A6 and A2: queue time is separate from the execution limit; the grant follows a release at once', async (t) => {
    let ops = makeOperations(dir);
    let holder = { ...identityOf(readProcessTable().rows.get(process.pid)), token: 'blocker' };
    let blockerRequest = resolveVector(ops.policy(), 'browser');
    let blocker = await ops.request({ key: 'blocker', profile: 'browser', ...blockerRequest, holder, taskId: 'holder-task' });
    assert.equal(blocker.lease.state, 'granted');
    let events = [];
    let releasedAt = null;
    let beat = setInterval(() => ops.heartbeat(blocker.lease.leaseId), 300);
    setTimeout(async () => {
      clearInterval(beat);
      releasedAt = Date.now();
      await ops.release(blocker.lease.leaseId, { exitReason: 'success', exitCode: 0 });
    }, 3000);
    // Scaled from A6 (queue 5 min, execution 30 s, limit 60 s) by 1/100.
    let result = await runOperation({
      argv: sleeper(300),
      profile: 'browser',
      taskId: 'T-waits',
      timeoutMs: 600,
      recheckMs: 15_000,
      stdio: 'ignore',
      operations: ops,
      onEvent: event => events.push({ ...event, at: Date.now() }),
    });
    let waiting = events.find(event => event.type === 'waiting');
    assert.equal(waiting.wait.reason, 'exclusive_held');
    assert.equal(waiting.wait.blockedBy[0].taskId, 'holder-task');
    let granted = events.find(event => event.type === 'granted');
    let wakeLatency = granted.at - releasedAt;
    t.diagnostic(`A2 grant ${wakeLatency} ms after the release (recheck 15000 ms); A6 queue ${result.queueMs} ms, exec ${result.execMs} ms, cleanup ${result.cleanupMs} ms, limit 600 ms`);
    assert.ok(wakeLatency < 1000, `grant ${wakeLatency} ms after release`);
    assert.equal(result.exitReason, 'success', 'no timeout: the queue wait does not count');
    assert.ok(result.queueMs >= 2900, `queue ${result.queueMs}`);
    assert.ok(result.execMs >= 250 && result.execMs < 600, `exec ${result.execMs}`);
    assert.ok(Number.isFinite(result.cleanupMs));
  });

  it('measures the run time from the spawn to the exit, not from the slower ledger writes around them', async () => {
    let pause = new Int32Array(new SharedArrayBuffer(4));
    let slowTable = () => {
      Atomics.wait(pause, 0, 0, 120);
      return readProcessTable();
    };
    let policy = resolveHostResourcesPolicy({
      rampMs: 0,
      heartbeatMs: 500,
    });
    let ops = new OperationLedger({
      ledger: new SlotLedger({ dir }),
      readSignals: () => SIGNALS,
      readPolicy: () => policy,
      readTable: slowTable,
    });
    let result = await runOperation({
      argv: sleeper(300),
      profile: 'light-test',
      stdio: 'ignore',
      operations: ops,
      readTable: slowTable,
    });
    assert.equal(result.exitReason, 'success');
    assert.ok(result.execMs >= 300, `exec ${result.execMs} ms for a 300 ms sleep`);
  });

  it('refuses a retryable operation without a stable key before it queues', async () => {
    let ops = makeOperations(dir);
    await assert.rejects(runOperation({
      argv: sleeper(10),
      profile: 'light-test',
      retryable: true,
      stdio: 'ignore',
      operations: ops,
    }), { code: 'key_required' });
    assert.deepEqual(Object.keys(ops.read().operations), []);
  });

  it('A7: a cancelled waiting operation never starts', async () => {
    let ops = makeOperations(dir);
    let holder = { ...identityOf(readProcessTable().rows.get(process.pid)), token: 'blocker' };
    let blocker = await ops.request({ key: 'blocker', profile: 'browser', ...resolveVector(ops.policy(), 'browser'), holder });
    let marker = path.join(dir, 'started');
    let run = runOperation({
      argv: [NODE, '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'x')`, TAG],
      profile: 'browser',
      stdio: 'ignore',
      operations: ops,
      onEvent: async (event) => {
        if (event.type === 'waiting') await ops.cancel(event.leaseId);
      },
    });
    let result = await run;
    assert.equal(result.exitReason, 'cancelled_waiting');
    assert.equal(result.exitCode, EXIT_NOT_STARTED);
    assert.equal(fs.existsSync(marker), false);
    assert.equal(ops.read().operations[result.leaseId], undefined);
    await ops.release(blocker.lease.leaseId, { exitReason: 'success', exitCode: 0 });
  });

  it('A7: cancelling a running operation stops only its own tree; an external process is untouched', async () => {
    let ops = makeOperations(dir);
    let external = spawn(NODE, ['-e', 'setTimeout(() => {}, 30000)', TAG], { stdio: 'ignore', detached: true });
    started.push(external.pid);
    let controller = new AbortController();
    let grandchild = null;
    let run = runOperation({
      argv: treeRoot({ rootMs: 30_000, detachedGrandchild: true }),
      profile: 'heavy-test',
      stdio: 'ignore',
      sampleMs: 100,
      abort: controller.signal,
      operations: ops,
      onEvent: (event) => {
        if (event.type === 'started') started.push(event.pid);
      },
    });
    let lease = await waitFor(() => Object.values(ops.read().operations).find(item => item.state === 'running' && item.process?.descendants?.length));
    grandchild = lease.process.descendants[0].pid;
    started.push(grandchild);
    controller.abort();
    let result = await run;
    assert.equal(result.exitReason, 'cancelled');
    assert.equal(result.exitCode, EXIT_CANCELLED);
    await waitFor(() => !aliveByPid(grandchild));
    assert.equal(aliveByPid(external.pid), true, 'the external process was not signalled');
    assert.equal(ops.read().operations[result.leaseId], undefined, 'the lease is released');
  });

  it('cleans up what is left of the tree after the root exits', async () => {
    let ops = makeOperations(dir);
    let pids = [];
    let result = await runOperation({
      argv: treeRoot({ rootMs: 600 }),
      profile: 'heavy-test',
      stdio: 'ignore',
      sampleMs: 100,
      cleanupGraceMs: 2000,
      operations: ops,
      onEvent: (event) => {
        if (event.type === 'started') pids.push(event.pid);
      },
    });
    assert.equal(result.exitReason, 'success');
    assert.ok(result.cleanup.remainingAtExit >= 1, 'the grandchild outlived the root');
    assert.equal(result.cleanup.remaining, 0);
    assert.equal(result.cleanup.signalled, true);
    assert.equal(fixtureProcesses().filter(row => row.pgid === pids[0]).length, 0);
  });

  it('a stopped operation leaves no descendant in its own group that ignores SIGTERM', async () => {
    let ops = makeOperations(dir);
    let controller = new AbortController();
    let run = runOperation({
      argv: [NODE, '-e', `
        const { spawn } = require('node:child_process');
        spawn(process.execPath, ['-e', 'process.on("SIGTERM", () => {}); setTimeout(() => {}, 30000)', '${TAG}'], { stdio: 'ignore', detached: true });
        setTimeout(() => {}, 30000);
      `, TAG],
      profile: 'heavy-test',
      stdio: 'ignore',
      sampleMs: 100,
      cleanupGraceMs: 500,
      abort: controller.signal,
      operations: ops,
      onEvent: (event) => {
        if (event.type === 'started') started.push(event.pid);
      },
    });
    let lease = await waitFor(() => Object.values(ops.read().operations).find(item => item.process?.descendants?.length));
    let descendant = lease.process.descendants[0].pid;
    started.push(descendant);
    // The handler needs a moment to exist.
    await new Promise(resolve => setTimeout(resolve, 500));
    controller.abort();
    let { cleanup } = await run;
    assert.deepEqual([cleanup.forced, cleanup.remaining], [true, 0]);
    assert.equal(aliveByPid(descendant), false);
  });

  for (let root of ['reused', 'gone']) {
    it(`the cleanup after a stop signals no group that may be a stranger's (root PID ${root})`, async () => {
      let { stranger, descendant, tree } = await strangerGroup(root, started);
      let cleanup = await cleanupTree(tree, () => readProcessTable(), 300, Date.now(), { stopped: true });
      assert.equal(cleanup.signalled, true);
      await waitFor(() => !aliveByPid(descendant));
      assert.equal(aliveByPid(stranger), true);
      if (root === 'reused') return;
      // The same group once it is proven by a member that was recorded while the root ran.
      tree.groupMembers = [readProcessIdentity(stranger)];
      assert.equal((await cleanupTree(tree, () => readProcessTable(), 300, Date.now(), { stopped: true })).remaining, 0);
      assert.equal(aliveByPid(stranger), false);
    });
  }

  it('cleans up a tree whose root ended before the first sample', async () => {
    let result = await runOperation({
      argv: treeRoot({ rootMs: 0 }),
      profile: 'light-test',
      stdio: 'ignore',
      sampleMs: 60_000,
      cleanupGraceMs: 300,
      operations: makeOperations(dir),
    });
    assert.ok(result.cleanup.remainingAtExit >= 1);
    assert.deepEqual([result.cleanup.signalled, result.cleanup.remaining], [true, 0]);
  });

  it('stops the tree at the execution timeout, counted from the process start', async () => {
    let ops = makeOperations(dir);
    let result = await runOperation({
      argv: sleeper(20_000),
      profile: 'light-test',
      timeoutMs: 500,
      stdio: 'ignore',
      operations: ops,
    });
    assert.equal(result.exitReason, 'timeout');
    assert.equal(result.exitCode, EXIT_TIMEOUT);
    assert.ok(result.execMs >= 450 && result.execMs < 3000, `exec ${result.execMs}`);
  });

  it('A3: one shared service, two consumers; stopped after the last one and the idle timeout; a manual one stays', async (t) => {
    let ops = makeOperations(dir);
    let server = runOperation({
      argv: sleeper(60_000),
      profile: 'dev-server',
      share: 'preview:fixture',
      idleTimeoutMs: 800,
      ports: [48490],
      stdio: 'ignore',
      sampleMs: 100,
      operations: ops,
      onEvent: (event) => {
        if (event.type === 'started') started.push(event.pid);
      },
    });
    await waitFor(() => Object.values(ops.read().operations).find(item => item.share === 'preview:fixture' && item.state === 'running'));
    let readTable = () => readProcessTable();
    let first = attachOperation({ shareKey: 'preview:fixture', argv: sleeper(1200), operations: ops, readTable, taskId: 'C1', stdio: 'ignore' });
    let second = attachOperation({ shareKey: 'preview:fixture', argv: sleeper(2500), operations: ops, readTable, taskId: 'C2', stdio: 'ignore' });
    let both = await waitFor(() => {
      let lease = Object.values(ops.read().operations).find(item => item.share === 'preview:fixture');
      return lease?.consumers?.length === 2 ? lease : null;
    });
    assert.equal(both.consumers.length, 2, 'one process group, two consumers');
    let duplicate = await runOperation({ argv: sleeper(100), profile: 'dev-server', share: 'preview:fixture', stdio: 'ignore', operations: ops });
    assert.equal(duplicate.exitReason, 'shared_running', 'a second start attaches instead of starting a copy');
    await first;
    await new Promise(resolve => setTimeout(resolve, 1200));
    let afterFirst = Object.values(ops.read().operations).find(item => item.share === 'preview:fixture');
    assert.equal(afterFirst.state, 'running', 'the first release keeps it running');
    let lastDetach = await second;
    let detachedAt = Date.now();
    let result = await server;
    t.diagnostic(`A3 service stopped ${Date.now() - detachedAt} ms after the last consumer (idle timeout 800 ms)`);
    assert.equal(result.exitReason, 'idle_timeout');
    assert.equal(lastDetach.exitCode, 0);

    let manual = runOperation({
      argv: sleeper(60_000),
      profile: 'dev-server',
      share: 'preview:manual',
      lifetime: 'manual',
      idleTimeoutMs: 300,
      stdio: 'ignore',
      operations: ops,
      onEvent: (event) => {
        if (event.type === 'started') started.push(event.pid);
      },
    });
    let manualLease = await waitFor(() => Object.values(ops.read().operations).find(item => item.share === 'preview:manual' && item.state === 'running'));
    await attachOperation({ shareKey: 'preview:manual', argv: sleeper(100), operations: ops, readTable, taskId: 'C3', stdio: 'ignore' });
    await new Promise(resolve => setTimeout(resolve, 1500));
    assert.equal(ops.read().operations[manualLease.leaseId].state, 'running', 'a manual service outlives its consumers');
    await ops.cancel(manualLease.leaseId);
    let manualResult = await manual;
    assert.equal(manualResult.exitReason, 'cancelled');
  });

  it('an operation adopted while its first caller could not report runs once, and both callers get its result', async () => {
    let operations = makeOperations(dir, { heartbeatMs: 5000 });
    let marker = path.join(dir, 'runs');
    let stopBlocker = new AbortController();
    let run = (argv, options) => runOperation({
      argv,
      profile: 'browser',
      operations: makeOperations(dir, { heartbeatMs: 5000 }),
      stdio: 'ignore',
      sampleMs: 100,
      ...options,
    });
    let blocker = run(sleeper(60_000), { abort: stopBlocker.signal });
    let states = () => Object.values(operations.read().operations).map(lease => lease.state);
    await waitFor(() => states().includes('running'));
    let equal = () => run([NODE, '-e', `require('node:fs').appendFileSync(${JSON.stringify(marker)}, 'x'); process.exitCode = 4;`, TAG], { key: 'adopted' });
    let first = equal();
    await waitFor(() => states().includes('waiting'));
    await operations.transact((leases, { now }) => {
      Object.values(leases).find(lease => lease.state === 'waiting').holderLost = { at: now, reason: 'heartbeat expired' };
    });
    let second = equal();
    await waitFor(() => Object.values(operations.read().operations).some(lease => lease.state === 'waiting' && !lease.holderLost));
    stopBlocker.abort();
    let results = await Promise.all([first, second, blocker]);
    assert.equal(fs.readFileSync(marker, 'utf8'), 'x');
    assert.deepEqual(results.slice(0, 2).map(({ exitCode, duplicate, adopted }) => ({ exitCode, duplicate, adopted })), [
      { exitCode: 4, duplicate: true, adopted: false },
      { exitCode: 4, duplicate: false, adopted: true },
    ]);
  });

  it('a second request with the same explicit key waits for the first and does not run again', async () => {
    let ops = makeOperations(dir);
    let counter = path.join(dir, 'count');
    let argv = [NODE, '-e', `const fs = require('node:fs'); fs.appendFileSync(${JSON.stringify(counter)}, 'x'); setTimeout(() => {}, 500)`, TAG];
    let [one, two] = await Promise.all([
      runOperation({ argv, profile: 'light-test', key: 'T-1:once', stdio: 'ignore', recheckMs: 200, operations: ops }),
      runOperation({ argv, profile: 'light-test', key: 'T-1:once', stdio: 'ignore', recheckMs: 200, operations: ops }),
    ]);
    assert.equal(fs.readFileSync(counter, 'utf8'), 'x', 'ran once');
    let results = [one, two].sort((a, b) => Number(a.duplicate) - Number(b.duplicate));
    assert.equal(results[0].exitReason, 'success');
    assert.equal(results[1].exitReason, 'duplicate_finished');
    assert.equal(results[1].exitCode, 0);
  });
});

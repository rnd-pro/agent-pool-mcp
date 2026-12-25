// Host-wide admission of distinct test suites as separate `op run` processes from two projects, with small fixture
// suites that declare workers but only wait. Host metrics, policy and ledger belong to the test.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { OperationLedger } from '../src/operations/operation-ledger.js';
import { SlotLedger } from '../src/runner/slot-ledger.js';

const CLI = fileURLToPath(new URL('../src/operations/cli.js', import.meta.url));
const ACTIVE = ['granted', 'running', 'cleanup', 'orphaned'];
// 14 cores less the reserve and the light lane.
const MAIN_CORES = 10;
const HOST = {
  cpuCount: 14,
  load1m: 0,
  totalMb: 24576,
  availableMb: 20000,
  pressureLevel: 1,
  swapTotalMb: 7168,
  swapUsedMb: 100,
  gpuUtilizationPct: 0,
  diskFreeMb: 100_000,
};

async function waitFor(check, timeoutMs = 20_000) {
  let deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    let value = await check();
    if (value) return value;
    await new Promise(resolve => setTimeout(resolve, 30));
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

describe('admission of concurrent suites across projects', () => {
  let dir;
  let env;
  let operations;
  let started;
  beforeEach(() => {
    started = [];
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'heavy-admission-'));
    let config = path.join(dir, 'agent-portal.json');
    fs.writeFileSync(config, JSON.stringify({ agentPortal: { hostResources: { heartbeatMs: 500, rampMs: 0 } } }));
    let ledger = path.join(dir, 'ledger');
    env = {
      ...process.env,
      PORTAL_CONFIG_PATH: config,
      AGENT_POOL_LEDGER_DIR: ledger,
      AGENT_POOL_INJECTED_SIGNALS: JSON.stringify(HOST),
    };
    // This file runs under the test runner, whose marker would make the fixture suites skip their tests.
    delete env.NODE_TEST_CONTEXT;
    operations = new OperationLedger({ ledger: new SlotLedger({ dir: ledger }) });
  });
  afterEach(() => {
    for (let pid of started) {
      if (alive(pid)) process.kill(pid, 'SIGKILL');
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** A project with a suite that ends when the file `finish` exists, or when the test removed its folder. */
  let project = (name, { workers, fails = false }) => {
    let cwd = path.join(dir, name);
    fs.mkdirSync(path.join(cwd, 'test'), { recursive: true });
    fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({
      name,
      scripts: { test: `node --test ${workers ? `--test-concurrency ${workers} ` : ''}test/*.test.js` },
    }));
    fs.writeFileSync(path.join(cwd, 'test', 'a.test.js'), `
      const test = require('node:test');
      const fs = require('node:fs');
      test('waits', async () => {
        fs.writeFileSync(${JSON.stringify(path.join(cwd, 'started'))}, '');
        while (fs.existsSync(${JSON.stringify(cwd)}) && !fs.existsSync(${JSON.stringify(path.join(cwd, 'finish'))})) await new Promise(resolve => setTimeout(resolve, 30));
        if (${fails}) throw new Error('fixture failure');
      });
    `);
    return {
      name,
      cwd,
      finish: () => fs.writeFileSync(path.join(cwd, 'finish'), ''),
      running: () => fs.existsSync(path.join(cwd, 'started')),
    };
  };
  let start = ({ cwd }, profile, command = ['npm', 'test']) => {
    let child = spawn(process.execPath, [CLI, 'op', 'run', '--profile', profile, '--', ...command], {
      cwd,
      env,
      stdio: 'ignore',
    });
    started.push(child.pid);
    return {
      pid: child.pid,
      done: new Promise(resolve => child.once('exit', code => resolve(code))),
    };
  };
  let leases = () => Object.values(operations.read().operations);
  let leaseOf = ({ name }) => leases().find(lease => lease.project === name);
  let waiting = suite => waitFor(() => leaseOf(suite)?.state === 'waiting' && leaseOf(suite).wait);
  let coresHeld = () => leases().filter(lease => ACTIVE.includes(lease.state) && lease.lane === 'main').reduce((sum, lease) => sum + lease.vector.cpu, 0);

  it('two suites whose workers exceed the host never run together; the second starts when capacity returns', async () => {
    let one = project('one', { workers: 8 });
    let two = project('two', { workers: 6 });
    let runs = [start(one, 'heavy-test')];
    await waitFor(one.running);
    runs.push(start(two, 'heavy-test'));
    let wait = await waiting(two);
    assert.equal(wait.reason, 'host_cpu');
    assert.deepEqual([leaseOf(one).vector.cpu, leaseOf(two).vector.cpu], [8, 6], 'the workers of both package scripts count');
    assert.ok(coresHeld() <= MAIN_CORES);
    assert.equal(two.running(), false);
    one.finish();
    await waitFor(two.running);
    assert.equal(leaseOf(one), undefined);
    two.finish();
    assert.deepEqual(await Promise.all(runs.map(run => run.done)), [0, 0]);
    let [first, second] = ['one', 'two'].map(name => operations.history().find(entry => entry.project === name));
    assert.ok(second.startedAt >= first.exitedAt);
    assert.deepEqual(leases(), []);
  });

  it('light tests and a suite that fits run beside a heavy one while another waits', async () => {
    let suites = {
      heavy: project('heavy', { workers: 6 }),
      waits: project('waits', { workers: 8 }),
      fits: project('fits', { workers: 4 }),
      light: project('light', { workers: 1 }),
    };
    let runs = [start(suites.heavy, 'heavy-test')];
    await waitFor(suites.heavy.running);
    runs.push(start(suites.waits, 'heavy-test'));
    await waiting(suites.waits);
    runs.push(start(suites.fits, 'heavy-test'));
    runs.push(start(suites.light, 'light-test', [process.execPath, '--test', 'test/a.test.js']));
    await waitFor(() => suites.fits.running() && suites.light.running());
    assert.equal(suites.heavy.running() && !suites.waits.running(), true);
    assert.equal(leaseOf(suites.light).lane, 'light');
    assert.ok(coresHeld() <= MAIN_CORES);
    for (let suite of Object.values(suites)) suite.finish();
    assert.deepEqual(await Promise.all(runs.map(run => run.done)), [0, 0, 0, 0]);
  });

  it('suites that do not state their workers start beside a lasting operation, one at a time', async () => {
    let service = project('service', { workers: 1 });
    let suites = ['one', 'two'].map(name => project(name, { workers: 0 }));
    let runs = [start(service, 'dev-server', [process.execPath, '--test', 'test/a.test.js'])];
    await waitFor(service.running);
    runs.push(start(suites[0], 'heavy-test'));
    await waitFor(suites[0].running);
    runs.push(start(suites[1], 'heavy-test', [process.execPath, '--test', 'test/*.test.js']));
    assert.equal((await waiting(suites[1])).reason, 'host_cpu');
    assert.ok(coresHeld() <= MAIN_CORES);
    suites[0].finish();
    await waitFor(suites[1].running);
    suites[1].finish();
    service.finish();
    assert.deepEqual(await Promise.all(runs.map(run => run.done)), [0, 0, 0]);
  });

  it('an operation inside another one uses its reservation, and ends at once when that is too small', async () => {
    let suite = project('nested', { workers: 1 });
    suite.finish();
    let inner = profile => [process.execPath, CLI, 'op', 'run', '--profile', profile, '--', process.execPath, '-e', ''];
    assert.equal(await start(suite, 'browser', inner('browser')).done, 0);
    let [entry] = operations.history();
    assert.equal(entry.within, operations.history().at(-1).leaseId);
    assert.equal(await start(suite, 'browser', inner('build')).done, 2);
    assert.deepEqual(leases(), []);
  });

  for (let [how, leave] of Object.entries({
    ends: async ({ outer, leaveFile }) => {
      fs.writeFileSync(leaveFile, '');
      assert.equal(await outer.done, 0);
    },
    'loses its wrapper and ends': async ({ outer, leaveFile, lease }) => {
      process.kill(outer.pid, 'SIGKILL');
      await outer.done;
      await waitFor(() => leases().find(item => item.leaseId === lease.leaseId)?.state === 'orphaned');
      fs.writeFileSync(leaveFile, '');
    },
    'is killed with its wrapper': async ({ outer, lease }) => {
      process.kill(outer.pid, 'SIGKILL');
      process.kill(lease.process.rootPid, 'SIGKILL');
      await outer.done;
    },
  })) {
    it(`a browser run that ${how} leaves its reservation to the one it started, until that ends`, async () => {
      let inner = project('inner', { workers: 1 });
      let next = project('next', { workers: 1 });
      let leaveFile = path.join(inner.cwd, 'leave');
      let suite = [process.execPath, '--test', 'test/a.test.js'];
      let command = [process.execPath, CLI, 'op', 'run', '--profile', 'browser', '--project', 'nested', '--', ...suite];
      let outer = start(inner, 'browser', [process.execPath, '-e', `
        const { spawn } = require('node:child_process');
        const fs = require('node:fs');
        const [program, ...args] = ${JSON.stringify(command)};
        spawn(program, args, { detached: true, stdio: 'ignore' }).unref();
        setInterval(() => {
          if (fs.existsSync(${JSON.stringify(leaveFile)}) || !fs.existsSync(${JSON.stringify(dir)})) process.exit();
        }, 30);
      `]);
      let nested = () => leaseOf({ name: 'nested' });
      await waitFor(() => inner.running() && nested()?.process);
      started.push(nested().holder.pid, nested().process.rootPid);
      let lease = leaseOf(inner);
      started.push(lease.process.rootPid);
      let { cpu, exclusive } = lease.vector;
      let second = start(next, 'browser', suite);
      assert.equal((await waiting(next)).reason, 'exclusive_held');

      await leave({
        outer,
        leaveFile,
        lease,
      });
      await waitFor(() => !leaseOf(inner));
      // Several decisions of the waiting browser run pass.
      await new Promise(resolve => setTimeout(resolve, 1500));
      assert.deepEqual([next.running(), leaseOf(next).state, leaseOf(next).wait?.reason], [false, 'waiting', 'exclusive_held']);
      assert.deepEqual([nested().vector.cpu, nested().vector.exclusive, coresHeld()], [cpu, exclusive, cpu]);

      inner.finish();
      await waitFor(next.running);
      next.finish();
      assert.equal(await second.done, 0);
      assert.deepEqual(leases(), []);
      assert.deepEqual(operations.history().map(entry => entry.project).sort(), ['inner', 'nested', 'next']);
    });
  }

  it('the wait of a nested operation is limited also when the outer one ended first', async () => {
    fs.writeFileSync(env.PORTAL_CONFIG_PATH, JSON.stringify({ agentPortal: { hostResources: { heartbeatMs: 500, rampMs: 0, agingMs: 3000 } } }));
    let other = project('other', { workers: 6 });
    let outer = project('outer', { workers: 1 });
    let blocker = start(other, 'heavy-test');
    await waitFor(other.running);
    let command = [CLI, 'op', 'run', '--profile', 'heavy-test', '--project', 'nested', '--cpu', '6', '--nested', '--', process.execPath, '-e', ''];
    let code = path.join(dir, 'code');
    let run = start(outer, 'light-test', [process.execPath, '-e', `
      const { spawn } = require('node:child_process');
      const fs = require('node:fs');
      const relay = 'const { spawnSync } = require("node:child_process"); const { status } = spawnSync(process.execPath, JSON.parse(process.argv[1]), { stdio: "ignore", timeout: 12000 }); require("node:fs").writeFileSync(process.argv[2], String(status));';
      const child = spawn(process.execPath, ['-e', relay, ${JSON.stringify(JSON.stringify(command))}, ${JSON.stringify(code)}], { detached: true, stdio: 'ignore' });
      child.unref();
      const timer = setInterval(() => {
        if (fs.existsSync('leave') || !fs.existsSync(${JSON.stringify(dir)})) process.exit();
      }, 30);
    `]);
    await waiting({ name: 'nested' });
    fs.writeFileSync(path.join(outer.cwd, 'leave'), '');
    assert.equal(await run.done, 0);
    assert.equal(leaseOf({ name: 'nested' }).state, 'waiting');
    await waitFor(() => fs.existsSync(code) && fs.readFileSync(code, 'utf8'));
    assert.equal(fs.readFileSync(code, 'utf8'), '2');
    assert.equal(leaseOf({ name: 'nested' }), undefined);
    other.finish();
    assert.equal(await blocker.done, 0);
  });

  it('two operations that each wait for more beside them end instead of blocking each other', async () => {
    fs.writeFileSync(env.PORTAL_CONFIG_PATH, JSON.stringify({ agentPortal: { hostResources: { heartbeatMs: 500, rampMs: 0, agingMs: 3000 } } }));
    let go = path.join(dir, 'go');
    let command = [process.execPath, CLI, 'op', 'run', '--profile', 'heavy-test', '--cpu', '6', '--nested', '--', process.execPath, '-e', ''];
    let runs = ['one', 'two'].map(name => start(project(name, { workers: 1 }), 'heavy-test', [process.execPath, '-e', `
      const { spawnSync } = require('node:child_process');
      const fs = require('node:fs');
      const [program, ...args] = ${JSON.stringify(command)};
      const timer = setInterval(() => {
        if (!fs.existsSync(${JSON.stringify(dir)})) process.exit(9);
        if (!fs.existsSync(${JSON.stringify(go)})) return;
        clearInterval(timer);
        const { status, stderr } = spawnSync(program, args, { encoding: 'utf8', timeout: 15000 });
        fs.writeFileSync('told', String(stderr));
        process.exit(status ?? 8);
      }, 30);
    `]));
    await waitFor(() => leases().filter(lease => lease.process).length === 2);
    started.push(...leases().map(lease => lease.process.rootPid));
    fs.writeFileSync(go, '');
    assert.deepEqual(await Promise.all(runs.map(run => run.done)), [2, 2]);
    for (let name of ['one', 'two']) assert.match(fs.readFileSync(path.join(dir, name, 'told'), 'utf8'), /no capacity beside it for 3 s/);
    assert.deepEqual(leases(), []);
  });

  it('other load of the host counts against a new suite', async () => {
    env.AGENT_POOL_INJECTED_SIGNALS = JSON.stringify({ ...HOST, load1m: 8 });
    let suite = project('busy', { workers: 4 });
    let run = start(suite, 'heavy-test');
    assert.equal((await waiting(suite)).reason, 'host_cpu');
    process.kill(run.pid, 'SIGTERM');
    assert.equal(await run.done, 75);
    assert.equal(suite.running(), false);
    assert.deepEqual(leases(), []);
  });

  for (let [how, end] of Object.entries({
    fails: async ({ suite, run }) => {
      suite.finish();
      assert.equal(await run.done, 1);
    },
    'is cancelled': async ({ run, lease }) => {
      await operations.cancel(lease.leaseId);
      assert.equal(await run.done, 130);
    },
    'is interrupted': async ({ run }) => {
      process.kill(run.pid, 'SIGTERM');
      assert.equal(await run.done, 130);
    },
    'loses its wrapper and is then stopped': async ({ run, lease }) => {
      process.kill(run.pid, 'SIGKILL');
      await run.done;
      await waitFor(() => leases().find(item => item.leaseId === lease.leaseId)?.state === 'orphaned');
      assert.equal(alive(lease.process.rootPid), true, 'a suite that still runs keeps its reservation');
      process.kill(-lease.process.pgid, 'SIGKILL');
    },
  })) {
    it(`a suite that ${how} frees its capacity for the next one`, async () => {
      let one = project('one', { workers: 8, fails: true });
      let two = project('two', { workers: 8 });
      let run = start(one, 'heavy-test');
      await waitFor(one.running);
      let next = start(two, 'heavy-test');
      await waiting(two);
      let lease = leaseOf(one);
      started.push(lease.process.rootPid);
      await end({
        suite: one,
        run,
        lease,
      });
      await waitFor(two.running);
      two.finish();
      assert.equal(await next.done, 0);
      assert.deepEqual(leases(), []);
    });
  }
});

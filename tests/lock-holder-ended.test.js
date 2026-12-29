import { spawn, spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { takeLockFile } from '../src/isolation/lock-file.js';
import { isDefunct, readProcessIdentity } from '../src/operations/process-identity.js';
import { withExclusiveLock } from '../src/isolation/safe-json-file.js';
import { SlotLedger } from '../src/runner/slot-ledger.js';
import { transactionSync } from '../src/runner/slot-ledger-sync.js';

const LOCK_MODULE = new URL('../src/isolation/lock-file.js', import.meta.url).href;
const POSIX = process.platform !== 'win32';

let dir;
let lockPath;
let parent;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-holder-'));
  lockPath = path.join(dir, 'slots.lock');
});

afterEach(async () => {
  if (parent?.pid && parent.exitCode === null && parent.signalCode === null) {
    let ended = new Promise(resolve => parent.once('exit', resolve));
    parent.kill('SIGKILL');
    await ended;
  }
  parent = null;
  fs.rmSync(dir, {
    recursive: true,
    force: true,
  });
});

/**
 * Another process whose child is killed as the holder of the lock and which never collects it.
 * @param {number} [killAfterMs] the child holds the lock this long after this returns; by default it is dead before
 */
async function leaveKilledHolder(killAfterMs) {
  let holder = `
    import { takeLockFile } from ${JSON.stringify(LOCK_MODULE)};
    takeLockFile(${JSON.stringify(lockPath)}, { pid: process.pid, host: ${JSON.stringify(os.hostname())}, at: Date.now(), acquiredAt: Date.now() }, () => false);
    ${killAfterMs ? 'let { ppid } = process; setInterval(() => process.ppid === ppid || process.exit(), 100);' : "process.kill(process.pid, 'SIGKILL');"}
  `;
  let script = `
    import { spawn, spawnSync } from 'node:child_process';
    import fs from 'node:fs';
    let killAfterMs = ${killAfterMs ?? 0};
    let child = spawn(process.execPath, ['--input-type=module', '-e', ${JSON.stringify(holder)}], { stdio: 'ignore' });
    let wait = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    let ended = () => {
      let result = spawnSync('ps', ['-o', 'stat=', '-p', String(child.pid)], { timeout: 1000, killSignal: 'SIGKILL' });
      if (result.error || result.status !== 0) process.exit(1);
      return String(result.stdout).trim().startsWith('Z');
    };
    let deadline = Date.now() + 5000;
    while (killAfterMs ? !fs.existsSync(${JSON.stringify(lockPath)}) : !ended()) {
      if (Date.now() >= deadline) process.exit(1);
      wait(20);
    }
    fs.writeSync(1, String(child.pid));
    if (killAfterMs) {
      wait(killAfterMs);
      child.kill('SIGKILL');
    }
    wait(60000);
  `;
  parent = spawn(process.execPath, ['--input-type=module', '-e', script], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let pid = Number(await new Promise((resolve, reject) => {
    parent.once('error', reject);
    parent.stdout.once('data', resolve);
    parent.stdout.once('end', () => reject(new Error('Test lock holder did not report a PID. Check process visibility.')));
  }));
  assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).pid, pid);
  assert.doesNotThrow(() => process.kill(pid, 0), 'the killed holder still has its PID');
}

describe('a lock whose holder was killed and not yet collected by its parent', {
  skip: !POSIX,
}, () => {
  let users = {
    'ledger, synchronous': () => transactionSync(new SlotLedger({ dir }), () => 'entered'),
    'ledger, asynchronous': () => new SlotLedger({ dir }).transaction(() => 'entered'),
    'settings file': () => withExclusiveLock(lockPath, () => 'entered'),
  };
  for (let [name, enter] of Object.entries(users)) {
    it(`is free after a short wait: ${name}`, async () => {
      await leaveKilledHolder();
      let started = performance.now();
      assert.equal(await enter(), 'entered');
      assert.ok(performance.now() - started < 2000);
      assert.deepEqual(fs.readdirSync(dir).filter(file => file.startsWith('slots.lock')), []);
    });
  }

  it('is free before a waiter gives up, also when the holder was killed late in the wait', async () => {
    await leaveKilledHolder(4000);
    assert.equal(withExclusiveLock(lockPath, () => 'entered', 5000), 'entered');
  });

  it('stays with a running holder whose name looks like that of an ended process', async (t) => {
    let holder = spawn(process.execPath, ['-e', "process.title = 'node <defunct>'; setInterval(() => {}, 1000); console.log('up');"], {
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    t.after(() => new Promise((resolve) => {
      holder.once('exit', resolve);
      holder.kill('SIGKILL');
    }));
    await new Promise(resolve => holder.stdout.once('data', resolve));
    if (process.platform === 'darwin') assert.match(readProcessIdentity(holder.pid).name, /<defunct>$/);
    let content = JSON.stringify({ pid: holder.pid, at: Date.now(), acquiredAt: Date.now(), token: 'held' });
    fs.writeFileSync(lockPath, content);
    assert.throws(() => withExclusiveLock(lockPath, () => {}, 1000), /Timed out/);
    let ledger = new SlotLedger({
      dir,
      lockTimeoutMs: 1000,
    });
    await assert.rejects(ledger.transaction(() => {}), {
      code: 'LEDGER_LOCK_TIMEOUT',
    });
    assert.equal(fs.readFileSync(lockPath, 'utf8'), content);
  });

  it('stays with a holder that still runs', () => {
    fs.writeFileSync(lockPath, JSON.stringify({ pid: process.ppid, at: Date.now(), token: 'held' }));
    assert.throws(() => withExclusiveLock(lockPath, () => {}, 1000), /Timed out/);
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).token, 'held');
  });

  it('is free after a short wait when it was moved aside', async () => {
    await leaveKilledHolder();
    fs.renameSync(lockPath, `${lockPath}.broken.late`);
    assert.equal(withExclusiveLock(lockPath, () => 'entered', 2000), 'entered');
    assert.deepEqual(fs.readdirSync(dir), []);
  });
});

describe('the process table while a lock is held', {
  skip: !POSIX,
}, () => {
  let calls;
  let searchPath;

  // A `ps` that counts its calls.
  let answerWith = body => fs.writeFileSync(path.join(dir, 'bin', 'ps'), `#!/bin/sh\necho x >> '${calls}'\n${body}\n`, {
    mode: 0o755,
  });

  beforeEach(() => {
    let bin = path.join(dir, 'bin');
    calls = path.join(dir, 'calls');
    fs.mkdirSync(bin);
    fs.writeFileSync(calls, '');
    answerWith('exit 1');
    searchPath = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${searchPath}`;
  });

  afterEach(() => {
    process.env.PATH = searchPath;
  });

  let count = () => fs.readFileSync(calls, 'utf8').split('\n').length - 1;

  function holdElsewhere(host = os.hostname()) {
    fs.writeFileSync(lockPath, JSON.stringify({
      pid: process.ppid,
      host,
      at: Date.now(),
      acquiredAt: Date.now(),
      token: 'held',
    }));
  }

  it('is not read for a short wait', () => {
    holdElsewhere();
    assert.throws(() => withExclusiveLock(lockPath, () => {}, 120), /Timed out/);
    assert.equal(count(), 0);
  });

  it('fails the fixture promptly when the test holder cannot be inspected', { timeout: 8000 }, async () => {
    await assert.rejects(leaveKilledHolder(), /did not report a PID/);
    assert.ok(count() > 0);
  });

  it('is read a few times during a long wait, and a state that cannot be read keeps the holder', () => {
    holdElsewhere();
    assert.throws(() => withExclusiveLock(lockPath, () => {}, 1200), /Timed out/);
    assert.ok(count() >= 2 && count() <= 4, `${count()} reads`);
    assert.equal(JSON.parse(fs.readFileSync(lockPath, 'utf8')).token, 'held');
  });

  it('is not read again at every attempt', () => {
    holdElsewhere();
    assert.throws(() => withExclusiveLock(lockPath, () => {}, 300), /Timed out/);
    let before = count();
    for (let i = 0; i < 20; i += 1) assert.equal(takeLockFile(lockPath, { pid: process.pid }, () => false), null);
    assert.equal(count(), before);
  });

  it('shows an ended process by its state, for the PID that was asked only', () => {
    for (let [body, ended] of [
      ['echo "  41 Z+"', true],
      ['echo "  41 S+"', false],
      ['echo "  42 Z"', false],
      ['echo "<defunct>"', false],
      ['echo "  41 Z"; exit 1', false],
    ]) {
      answerWith(body);
      assert.equal(isDefunct(41), ended, body);
    }
  });

  it('does not stall a waiter when `ps` hangs and ignores a request to end', async () => {
    answerWith("trap '' TERM\ni=0\nwhile [ $i -lt 50 ]; do sleep 0.1; i=$((i+1)); done");
    holdElsewhere();
    let started = performance.now();
    await assert.rejects(new SlotLedger({
      dir,
      lockTimeoutMs: 1000,
    }).transaction(() => {}), {
      code: 'LEDGER_LOCK_TIMEOUT',
    });
    let waited = performance.now() - started;
    assert.ok(count() >= 1);
    assert.ok(waited < 3000, `gave up after ${Math.round(waited)} ms`);
  });

  it('is not read for a holder on another host or for this process', () => {
    holdElsewhere('elsewhere');
    assert.throws(() => withExclusiveLock(lockPath, () => {}, 500), /Timed out/);
    fs.rmSync(lockPath);
    withExclusiveLock(lockPath, () => {
      assert.throws(() => withExclusiveLock(lockPath, () => {}, 500), /Timed out/);
    });
    assert.equal(count(), 0);
  });
});

describe('ledger files left by a writer that ended', () => {
  let left = pid => path.join(dir, `slots.json.tmp.${pid}.1700000000000`);

  it('are removed by the next write; those of a live process stay', async () => {
    let { pid } = spawnSync(process.execPath, ['-e', '']);
    for (let owner of [pid, process.ppid]) fs.writeFileSync(left(owner), '{');
    fs.writeFileSync(path.join(dir, 'other.json.tmp.1.1'), '');
    await new SlotLedger({ dir }).acquire({
      admissionId: 'a',
      groupKey: 'g',
    });
    assert.deepEqual(fs.readdirSync(dir).sort(), ['other.json.tmp.1.1', 'slots.json', path.basename(left(process.ppid))].sort());
  });
});

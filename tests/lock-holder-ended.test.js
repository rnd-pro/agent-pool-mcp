import { spawn, spawnSync } from 'node:child_process';
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { takeLockFile } from '../src/isolation/lock-file.js';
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
  if (parent) {
    let ended = new Promise(resolve => parent.once('exit', resolve));
    parent.kill('SIGKILL');
    await ended;
    parent = null;
  }
  fs.rmSync(dir, {
    recursive: true,
    force: true,
  });
});

/** Another process whose child was killed as the holder of the lock and which never collects it. */
async function leaveKilledHolder() {
  let holder = `
    import { takeLockFile } from ${JSON.stringify(LOCK_MODULE)};
    takeLockFile(${JSON.stringify(lockPath)}, { pid: process.pid, host: ${JSON.stringify(os.hostname())}, at: Date.now(), acquiredAt: Date.now() }, () => false);
    process.kill(process.pid, 'SIGKILL');
  `;
  let script = `
    import { spawn, spawnSync } from 'node:child_process';
    import fs from 'node:fs';
    let child = spawn(process.execPath, ['--input-type=module', '-e', ${JSON.stringify(holder)}], { stdio: 'ignore' });
    let wait = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    while (!String(spawnSync('ps', ['-o', 'stat=', '-p', String(child.pid)]).stdout).startsWith('Z')) wait(20);
    fs.writeSync(1, String(child.pid));
    wait(60000);
  `;
  parent = spawn(process.execPath, ['--input-type=module', '-e', script], {
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let pid = Number(await new Promise(resolve => parent.stdout.once('data', resolve)));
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

  // A `ps` that counts its calls and gives no answer.
  beforeEach(() => {
    let bin = path.join(dir, 'bin');
    calls = path.join(dir, 'calls');
    fs.mkdirSync(bin);
    fs.writeFileSync(calls, '');
    fs.writeFileSync(path.join(bin, 'ps'), `#!/bin/sh\necho x >> '${calls}'\nexit 1\n`, {
      mode: 0o755,
    });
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

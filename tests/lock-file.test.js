import { spawn } from 'node:child_process';
import { afterEach, beforeEach, describe, it, mock } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import * as lockFile from '../src/isolation/lock-file.js';
import { withExclusiveLock } from '../src/isolation/safe-json-file.js';
import { SlotLedger } from '../src/runner/slot-ledger.js';

const DEAD_PID = 2147483646;
const TIMED_OUT = /timed out/i;

let dir;
let lockPath;

let files = () => fs.readdirSync(dir).sort();
let record = (pid, more = {}) => JSON.stringify({
  pid,
  host: os.hostname(),
  at: Date.now(),
  acquiredAt: Date.now(),
  ...more,
});

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lock-file-'));
  lockPath = path.join(dir, 'slots.lock');
});

afterEach(() => {
  mock.restoreAll();
  fs.rmSync(dir, {
    recursive: true,
    force: true,
  });
});

/** Runs `between` in place of the first move of the lock, at the moment a breaker has read a dead holder. */
function beforeFirstMove(between) {
  let rename = fs.renameSync;
  let first = true;
  mock.method(fs, 'renameSync', (from, to) => {
    if (!first) return rename(from, to);
    first = false;
    return between(() => rename(from, to));
  });
}

let kinds = {
  exclusive: (fn, timeoutMs) => withExclusiveLock(lockPath, fn, timeoutMs),
  ledger: (fn, timeoutMs) => new SlotLedger({
    dir,
    lockTimeoutMs: timeoutMs,
  })._withLockSync(fn),
};

for (let [kind, run] of Object.entries(kinds)) {
  describe(`a live lock moved aside by a late breaker: ${kind}`, () => {
    it('is free again when its holder releases it while it is aside', () => {
      fs.writeFileSync(lockPath, record(DEAD_PID));
      let order = [];
      beforeFirstMove((move) => run(() => {
        order.push('holder');
        move();
      }, 300));
      run(() => order.push('breaker'), 300);
      assert.deepEqual(order, ['holder', 'breaker']);
      assert.deepEqual(files(), []);
    });

    it('still keeps a third process out', () => {
      fs.writeFileSync(lockPath, record(DEAD_PID));
      beforeFirstMove((move) => run(() => {
        move();
        assert.throws(() => run(() => assert.fail('two holders'), 60), TIMED_OUT);
      }, 300));
      assert.equal(run(() => 'entered', 300), 'entered');
      assert.deepEqual(files(), []);
    });
  });
}

describe('lock file', () => {
  let alive = new Set();
  let isStale = (holder, ageMs) => (holder ? !alive.has(holder.pid) : ageMs > 1000);
  let take = (pid, stale = isStale) => {
    alive.add(pid);
    return lockFile.takeLockFile(lockPath, {
      pid,
    }, stale);
  };
  /** Moves the current lock aside, as a breaker does that had read an earlier holder. */
  let displace = (name = 'late') => fs.renameSync(lockPath, `${lockPath}.broken.${name}`);

  beforeEach(() => alive.clear());

  it('is held by one at a time and leaves nothing behind', () => {
    let release = take(1);
    assert.equal(take(2), null);
    release();
    release = take(2);
    assert.ok(release);
    release();
    assert.deepEqual(files(), []);
  });

  it('releases only its own lock after it was broken for its age', () => {
    let releaseFirst = take(1);
    let releaseSecond = take(2, () => true);
    releaseFirst();
    assert.equal(lockFile.readLockHolders(lockPath)[0].pid, 2);
    assert.equal(take(3), null);
    releaseSecond();
    releaseSecond();
    assert.deepEqual(files(), []);
  });

  it('a second release does not touch a later holder', () => {
    let release = take(1);
    release();
    let releaseNext = take(2);
    release();
    assert.equal(take(3), null);
    releaseNext();
  });

  it('several live locks aside keep everyone else out until the last is released', () => {
    let release = take(1);
    displace();
    assert.equal(take(2), null);
    assert.deepEqual(lockFile.readLockHolders(lockPath).map(holder => holder.pid), [1]);
    assert.deepEqual(files(), ['slots.lock.broken.late']);
    release();
    assert.deepEqual(files(), []);
    release = take(2);
    assert.ok(release);
    release();
  });

  it('a holder notices no loss when a breaker moves it before it has looked around', () => {
    let link = fs.linkSync;
    mock.method(fs, 'linkSync', (from, to) => {
      link(from, to);
      displace();
    }, {
      times: 1,
    });
    let release = take(1);
    assert.ok(release);
    assert.equal(take(2), null);
    release();
    assert.deepEqual(files(), []);
  });

  it('the lock of a dead holder is stale aside too', () => {
    take(1);
    displace();
    alive.delete(1);
    let release = take(2);
    assert.ok(release);
    release();
    assert.deepEqual(files(), []);
  });

  it('a released lock is stale at once for every reader, also when its file could not be removed', () => {
    let release = take(1);
    let rename = mock.method(fs, 'renameSync', () => {
      throw Object.assign(new Error('refused'), {
        code: 'EACCES',
      });
    });
    release();
    rename.mock.restore();
    let left = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
    assert.deepEqual(left, {});
    assert.deepEqual(lockFile.readLockHolders(lockPath), []);
    let next = take(2);
    assert.ok(next);
    next();
  });

  it('a lock without a token is not kept aside: its release would not be seen', () => {
    alive.add(1);
    fs.writeFileSync(lockPath, record(1));
    assert.equal(take(2), null);
    displace();
    let release = take(2);
    assert.ok(release);
    release();
    assert.deepEqual(files(), []);
  });

  it('a lock aside that cannot be read keeps others out', () => {
    let release = take(1);
    displace();
    fs.chmodSync(`${lockPath}.broken.late`, 0o000);
    assert.equal(take(2), null);
    release();
    fs.chmodSync(`${lockPath}.broken.late`, 0o600);
    take(2)();
    assert.deepEqual(files(), []);
  });

  it('removes left-over files of dead processes and keeps those of live ones', () => {
    alive.add(1);
    fs.writeFileSync(`${lockPath}.new.dead`, record(9, { token: 'a' }));
    fs.writeFileSync(`${lockPath}.broken.dead`, record(9, { token: 'b' }));
    fs.writeFileSync(`${lockPath}.new.live`, record(1, { token: 'c' }));
    fs.writeFileSync(`${lockPath}.new.writing`, '');
    fs.writeFileSync(path.join(dir, 'other.lock.new.dead'), record(9));
    take(2)();
    assert.deepEqual(files(), ['other.lock.new.dead', 'slots.lock.new.live', 'slots.lock.new.writing']);
  });

  it('a lock aside whose file cannot be deleted is released by its content', () => {
    for (let wasAside of [false, true]) {
      let release = take(1);
      if (wasAside) displace();
      let remove = mock.method(fs, 'rmSync', () => {
        throw Object.assign(new Error('refused'), {
          code: 'EACCES',
        });
      });
      release();
      remove.mock.restore();
      assert.equal(files().length, 1);
      let next = take(2);
      assert.ok(next);
      next();
      assert.deepEqual(files(), []);
    }
  });

  it('a release finds its lock when a breaker moves it a moment earlier', () => {
    let release = take(1);
    beforeFirstMove((move) => {
      displace();
      move();
    });
    release();
    assert.deepEqual(files(), []);
  });

  it('a release that moves the lock of a successor aside leaves it valid', () => {
    let release = take(1);
    let releaseNext;
    beforeFirstMove((move) => {
      displace();
      alive.delete(1);
      releaseNext = take(2);
      alive.add(1);
      move();
    });
    release();
    assert.ok(releaseNext);
    assert.equal(take(3), null);
    assert.deepEqual(lockFile.readLockHolders(lockPath).map(holder => holder.pid), [2]);
    releaseNext();
    assert.deepEqual(files(), []);
  });

  it('a holder killed between moving and deleting its lock keeps nobody out', () => {
    let release = take(1);
    let remove = mock.method(fs, 'rmSync', () => {});
    let write = mock.method(fs, 'writeSync', () => 0);
    release();
    remove.mock.restore();
    write.mock.restore();
    assert.equal(files().length, 1);
    alive.delete(1);
    take(2)();
    assert.deepEqual(files(), []);
  });

  for (let code of ['ENOTSUP', 'EPERM']) {
    it(`is created in place where links are refused: ${code}`, () => {
      mock.method(fs, 'linkSync', () => {
        throw Object.assign(new Error(code), {
          code,
        });
      });
      let release = take(1);
      assert.ok(release);
      assert.equal(take(2), null);
      displace();
      assert.equal(take(2), null);
      release();
      assert.deepEqual(files(), []);
    });
  }

  it('reports any other link failure and leaves nothing behind', () => {
    mock.method(fs, 'linkSync', () => {
      throw Object.assign(new Error('full'), {
        code: 'ENOSPC',
      });
    });
    assert.throws(() => take(1), {
      code: 'ENOSPC',
    });
    assert.deepEqual(files(), []);
  });

  it('gives the lock up when it cannot look for others', () => {
    let list = mock.method(fs, 'readdirSync', () => {
      throw Object.assign(new Error('refused'), {
        code: 'EACCES',
      });
    });
    assert.throws(() => take(1), {
      code: 'EACCES',
    });
    list.mock.restore();
    assert.deepEqual(files(), []);
  });
});

describe('together with an earlier version', () => {
  // How earlier versions wait for a lock, judge it and release it: by path only, a lock without a holder is stale at once.
  let earlier = `
    import fs from 'node:fs';
    let lockPath = process.argv[1];
    export function earlierIsStale(content) {
      let holder;
      try {
        holder = JSON.parse(content);
      } catch {
        return false;
      }
      if (!Number.isInteger(holder?.pid)) return true;
      try {
        process.kill(holder.pid, 0);
        return false;
      } catch {
        return true;
      }
    }
    export function runEarlier(fn) {
      for (;;) {
        try {
          let fd = fs.openSync(lockPath, 'wx');
          fs.writeSync(fd, JSON.stringify({ pid: process.pid }));
          fs.closeSync(fd);
          break;
        } catch {
          try {
            if (earlierIsStale(fs.readFileSync(lockPath, 'utf8'))) fs.renameSync(lockPath, lockPath + '.broken.' + process.pid);
          } catch {}
        }
      }
      try {
        fn();
      } finally {
        try { fs.unlinkSync(lockPath); } catch {}
      }
    }
  `;

  it('a release never shows a waiting process a lock without a holder', () => {
    let isStale = holder => !holder?.pid;
    let release = lockFile.takeLockFile(lockPath, {
      pid: process.pid,
    }, isStale);
    let opened = [];
    let look = () => {
      try {
        opened.push(open(lockPath, 'r'));
      } catch (error) {
        assert.equal(error.code, 'ENOENT');
      }
    };
    let open = fs.openSync;
    let read = fs.readFileSync;
    let seen = [];
    let readAll = () => seen.push(...opened.map(fd => read(fd, 'utf8')).filter(Boolean));
    for (let name of ['openSync', 'renameSync', 'rmSync', 'unlinkSync', 'writeSync', 'closeSync']) {
      let real = fs[name];
      mock.method(fs, name, (...args) => {
        look();
        return real(...args);
      });
    }
    release();
    mock.restoreAll();
    readAll();
    opened.forEach(fd => fs.closeSync(fd));
    assert.ok(seen.length > 1);
    assert.deepEqual([...new Set(seen.map(content => JSON.parse(content).pid))], [process.pid]);
    assert.deepEqual(files(), []);
  });

  it('lets old and new processes in one at a time', async () => {
    let rounds = 300;
    let inside = path.join(dir, 'inside');
    let body = `
      for (let i = 0; i < ${rounds}; i++) {
        run(() => {
          fs.writeFileSync(${JSON.stringify(inside)}, '', { flag: 'wx' });
          fs.unlinkSync(${JSON.stringify(inside)});
        });
      }
    `;
    let scripts = [
      `${earlier}\nlet run = runEarlier;\n${body}`,
      `import fs from 'node:fs';
      import { withExclusiveLock } from ${JSON.stringify(new URL('../src/isolation/safe-json-file.js', import.meta.url).href)};
      let run = fn => withExclusiveLock(${JSON.stringify(lockPath)}, fn, 20000);
      ${body}`,
    ];
    let codes = await Promise.all([...scripts, ...scripts].map(script => new Promise((resolve) => {
      spawn(process.execPath, ['--input-type=module', '-e', script, lockPath], {
        stdio: 'inherit',
      }).on('exit', resolve);
    })));
    assert.deepEqual(codes, [0, 0, 0, 0]);
    assert.deepEqual(files(), []);
  });
});

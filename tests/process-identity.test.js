// The start identity of a process under a loaded host: `ps` may answer seconds after it was asked.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { identityLost, treeAlive } from '../src/operations/lease-reconcile.js';
import { identityOf, identityState, readProcessIdentity, readProcessTable, treeMembers } from '../src/operations/process-identity.js';

const STARTED = Date.UTC(2026, 11, 23, 10, 0, 0);
const PID = 4242;

// A host whose `ps` answers `delayMs` after the call, in the columns it was asked for.
function host({ delayMs = 0, startedAt = STARTED } = {}) {
  let clock = STARTED + 60_000;
  let pad = value => String(value).padStart(2, '0');
  return {
    now: () => clock,
    run(command, args) {
      clock += delayMs;
      let elapsed = Math.floor((clock - startedAt) / 1000);
      let [day, date, month, year, time] = new Date(startedAt).toUTCString().replace(',', '').split(' ');
      let values = {
        pid: PID,
        ppid: 1,
        pgid: PID,
        etime: `${pad(Math.floor(elapsed / 60))}:${pad(elapsed % 60)}`,
        lstart: `${day} ${month} ${date} ${time} ${year}    `,
        rss: 100,
        pcpu: '0.0',
        time: '0:00.01',
        comm: '/usr/bin/node',
      };
      let columns = args.find(arg => arg.includes('pid=,')).split(',').map(name => name.replace('=', ''));
      return `${columns.map(name => values[name]).join(' ')}\n`;
    },
  };
}

describe('the start identity of a process', () => {
  it('is the same when ps answers late, for the table and for the record', () => {
    let identity = readProcessIdentity(PID, host());
    let late = readProcessIdentity(PID, host({ delayMs: 20_000 }));
    let table = readProcessTable(host({ delayMs: 20_000 }));
    assert.equal(identity.startedAt, STARTED);
    assert.deepEqual(late, identity);
    assert.equal(identityState(identity, table), 'alive');
  });

  it('keeps an operation tree whose root renamed itself, but not one with another start time', () => {
    let table = readProcessTable(host());
    let tree = {
      rootPid: PID,
      pgid: PID,
      startedAt: STARTED,
      name: 'npm',
    };
    assert.equal(treeMembers(tree, table).length, 1);
    assert.deepEqual(treeMembers({ ...tree, startedAt: STARTED - 1000 }, table), []);
  });

  it('keeps the holder and the tree of a live operation when ps answers late', () => {
    let identity = readProcessIdentity(PID, host());
    let table = readProcessTable(host({ delayMs: 20_000 }));
    assert.equal(identityLost(identity, 0, { table, pidExists: () => true }), null);
    assert.equal(treeAlive({
      process: {
        rootPid: PID,
        pgid: PID,
        startedAt: identity.startedAt,
        name: identity.name,
        identity,
      },
    }, table), true);
  });

  it('still tells a process that took the PID, whatever ps needs', () => {
    let identity = readProcessIdentity(PID, host());
    for (let delayMs of [0, 20_000]) {
      let table = readProcessTable(host({ delayMs, startedAt: STARTED + 5_000 }));
      assert.equal(identityState(identity, table), 'reused');
    }
  });

  it('reads this process with any locale and time zone', () => {
    let saved = { LC_ALL: process.env.LC_ALL, TZ: process.env.TZ };
    try {
      Object.assign(process.env, { LC_ALL: 'de_DE.UTF-8', TZ: 'Asia/Tokyo' });
      let row = readProcessTable().rows.get(process.pid);
      assert.ok(Math.abs(row.startedAt - (Date.now() - process.uptime() * 1000)) < 5_000);
      assert.deepEqual(readProcessIdentity(process.pid), identityOf(row));
    } finally {
      for (let [name, value] of Object.entries(saved)) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});

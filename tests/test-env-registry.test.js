// Test environment registry on synthetic roots in a temporary folder: live consumers and active leases keep
// an environment, dead ones (a killed run) let the next sweep clean it, and only verified disposable paths
// inside the root are removed; shared, external, unmarked or symlinked paths are preserved for review.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { readProcessTable, runPs } from '../src/operations/process-identity.js';
import { SlotLedger } from '../src/runner/slot-ledger.js';
import { ROOT_MARKER, TestEnvironmentRegistry, identityFromTable } from '../src/isolation/test-env-registry.js';

const PROFILES = ['.sentinel-app'];
const REGISTRY_URL = pathToFileURL(path.resolve('src/isolation/test-env-registry.js')).href;

// A run that registers its environment, reports it and then waits to be killed (cancellation).
const KILLED_RUN = `
import { TestEnvironmentRegistry } from ${JSON.stringify(REGISTRY_URL)};
let [registryDir, root] = process.argv.slice(1);
let registry = new TestEnvironmentRegistry({ profiles: ['.sentinel-app'], dir: registryDir });
let { id } = await registry.register({ owner: 'killed-run', runId: 'run-killed', root });
process.stdout.write(id + '\\n');
setInterval(() => {}, 1000);
`;

// The process table at a time of the test's choice, with these processes.
function tableAt(readAt, ...identities) {
  return {
    readAt,
    rows: new Map(identities.map(identity => [identity.pid, identity])),
  };
}

describe('test environment registry', () => {
  let dir;
  let registryDir;
  let registry;

  let freshRoot = (name) => {
    let root = path.join(dir, name);
    fs.mkdirSync(root, { mode: 0o700 });
    return root;
  };

  before(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'env-registry-')));
    registryDir = path.join(dir, 'registry');
    registry = new TestEnvironmentRegistry({
      profiles: PROFILES,
      dir: registryDir,
    });
  });

  after(() => {
    fs.rmSync(dir, {
      recursive: true,
      force: true,
    });
  });

  it('says why a sweep cannot read the process list, also for a dry run', async () => {
    let refused = new TestEnvironmentRegistry({
      profiles: PROFILES,
      dir: registryDir,
      readTable: () => readProcessTable({
        run: (command, args) => runPs(command, args, {
          exec() {
            throw Object.assign(new Error('spawnSync ps EPERM'), { code: 'EPERM' });
          },
          sandboxed: () => true,
        }),
      }),
    });
    for (let dryRun of [false, true]) {
      await assert.rejects(refused.sweep({ dryRun }), {
        code: 'EPERM',
        message: /the sandbox of this run does not allow `ps`/,
      });
    }
  });

  it('refuses an unsafe root', async () => {
    let target = freshRoot('target');
    fs.symlinkSync(target, path.join(dir, 'link-root'));
    await assert.rejects(registry.register({
      owner: 'suite',
      runId: 'r1',
      root: path.join(dir, 'link-root'),
    }), { code: 'unsafe-root' });
  });

  it('keeps an environment while this process uses it and cleans it on the last release', async () => {
    let root = freshRoot('in-use');
    fs.writeFileSync(path.join(root, 'fixture.json'), '{}');
    let { id } = await registry.register({
      owner: 'suite',
      runId: 'r2',
      root,
    });
    let report = await registry.sweep();
    assert.ok(report.kept.some(item => item.id === id && item.reason === 'in-use'));
    assert.ok(fs.existsSync(root));
    let cleaned = registry.releaseSync(id);
    assert.deepEqual(cleaned.removed, [root]);
    assert.equal(fs.existsSync(root), false);
    assert.equal(registry.list()[id], undefined);
  });

  it('cleans after a cancelled run at the next sweep, preserving shared and external paths', async () => {
    let root = freshRoot('killed');
    let external = freshRoot('external-fixture');
    let child = spawn(process.execPath, ['--input-type=module', '-e', KILLED_RUN, registryDir, root], { stdio: ['ignore', 'pipe', 'inherit'] });
    let id = await new Promise((resolve) => {
      child.stdout.once('data', chunk => resolve(String(chunk).trim()));
    });
    await registry.ledger.transaction((data) => {
      data.testEnvironments[id].paths.push({
        path: external,
        kind: 'external',
      });
    });
    let whileRunning = await registry.sweep();
    assert.ok(whileRunning.kept.some(item => item.id === id && item.reason === 'in-use'));
    child.kill('SIGKILL');
    await new Promise(resolve => child.once('exit', resolve));
    let report = await registry.sweep();
    let cleaned = report.cleaned.find(item => item.id === id);
    assert.deepEqual(cleaned.removed, [root]);
    assert.deepEqual(cleaned.preserved, [{
      path: external,
      reason: 'external',
    }]);
    assert.equal(fs.existsSync(root), false);
    assert.equal(fs.existsSync(external), true);
  });

  describe('a process table read before the lock', () => {
    let self = identityFromTable(readProcessTable());
    let ended = { pid: 999_997, startedAt: 1_000, name: 'node' };
    let earlier = { ...self, startedAt: self.startedAt - 3_600_000 };

    let registryWith = table => new TestEnvironmentRegistry({
      profiles: PROFILES,
      dir: registryDir,
      readTable: () => table,
    });

    async function environmentOf(name, consumer) {
      let root = freshRoot(name);
      let { id } = await registry.register({
        owner: 'suite',
        runId: name,
        root,
        consumer,
      });
      return { id, root };
    }

    // The PID of the new process is missing, or an ended process still holds it.
    for (let [name, rows] of [['missing', []], ['of-an-ended-process', [earlier]]]) {
      it(`keeps an environment registered after it by a process whose PID is ${name}`, async () => {
        let table = tableAt(Date.now() - 1_000, ...rows);
        let { id, root } = await environmentOf(`swept-${name}`, { identity: self });
        let report = await registryWith(table).sweep();
        assert.ok(report.kept.some(item => item.id === id && item.reason === 'uncertain-consumer'));
        assert.ok(fs.existsSync(root));

        await registry.attach(id, { identity: ended });
        assert.equal(registryWith(table).releaseSync(id, ended.pid), null);
        assert.ok(fs.existsSync(root));
        assert.ok(registry.releaseSync(id));
      });
    }

    it('keeps an environment that a process started to clean after it', async () => {
      let { id, root } = await environmentOf('being-cleaned', { identity: ended });
      await registry.ledger.transaction((data) => {
        Object.assign(data.testEnvironments[id], {
          state: 'cleaning',
          cleaner: self,
          cleaningAt: Date.now(),
        });
      });
      let report = await registryWith(tableAt(Date.now() - 1_000)).sweep();
      assert.ok(report.kept.some(item => item.id === id && item.reason === 'being-cleaned'));
      assert.ok(fs.existsSync(root));
      await registry.ledger.transaction((data) => {
        data.testEnvironments[id].cleaner = ended;
      });
      await registryWith(tableAt(Date.now() + 1_000, self)).sweep();
      assert.equal(fs.existsSync(root), false);
    });

    it('still cleans when a table read later shows the PID ended or taken by another process', async () => {
      let first = await environmentOf('ended', { identity: ended });
      let second = await environmentOf('pid-reused', { identity: earlier });
      let report = await registryWith(tableAt(Date.now() + 1_000, self)).sweep();
      assert.deepEqual(report.cleaned.map(item => item.id).sort(), [first.id, second.id].sort());
    });
  });

  it('keeps an environment while an operation lease uses it', async () => {
    let root = freshRoot('leased');
    let leaseDir = path.join(dir, 'lease-ledger');
    let leases = new SlotLedger({ dir: leaseDir });
    await leases.transaction((data) => {
      data.operations = { 'lease-1': { state: 'running' } };
    });
    let { id } = await registry.register({
      owner: 'suite',
      runId: 'r3',
      root,
      consumer: {
        leaseId: 'lease-1',
        leaseDir,
      },
    });
    assert.ok((await registry.sweep()).kept.some(item => item.id === id && item.reason === 'in-use'));
    await leases.transaction((data) => {
      data.operations['lease-1'].state = 'released';
    });
    let report = await registry.sweep();
    assert.deepEqual(report.cleaned.find(item => item.id === id).removed, [root]);
  });

  it('preserves unverified paths: a replaced marker and a disposable symlink out of the root', async () => {
    let root = freshRoot('unverified');
    let outside = freshRoot('outside-target');
    fs.writeFileSync(path.join(outside, 'keep.txt'), 'keep');
    let link = path.join(root, 'link-out');
    fs.symlinkSync(outside, link);
    let table = readProcessTable();
    let { id } = await registry.register({
      owner: 'suite',
      runId: 'r4',
      root,
      paths: [{
        path: link,
        kind: 'disposable',
      }],
      consumer: { identity: { ...identityFromTable(table), pid: 999_999 } },
    });
    let report = await registry.sweep();
    let cleaned = report.cleaned.find(item => item.id === id);
    assert.deepEqual(cleaned.preserved.map(item => item.reason), ['outside-root', 'holds-preserved-paths']);
    assert.equal(registry.list()[id].state, 'preserved');
    assert.equal(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8'), 'keep');

    let marked = freshRoot('marker-swapped');
    let second = await registry.register({
      owner: 'suite',
      runId: 'r5',
      root: marked,
      consumer: { identity: { ...identityFromTable(table), pid: 999_998 } },
    });
    fs.writeFileSync(path.join(marked, ROOT_MARKER), JSON.stringify({ id: 'someone-else' }));
    let next = await registry.sweep();
    assert.deepEqual(next.cleaned.find(item => item.id === second.id).preserved, [{
      path: marked,
      reason: 'marker-mismatch',
    }]);
    assert.ok(fs.existsSync(marked));
    assert.ok((await registry.sweep()).kept.some(item => item.id === second.id && item.reason === 'preserved-for-review'));
  });
});

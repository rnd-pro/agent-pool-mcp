import { it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ROOT_MARKER, TestEnvironmentRegistry } from '../src/isolation/test-env-registry.js';

it('releases only its own marked fixture without host inspection and keeps concurrent holders', async t => {
  let dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'process-fixture-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let freshRoot = name => {
    let root = path.join(dir, name);
    fs.mkdirSync(root, { mode: 0o700 });
    return root;
  };
  let local = new TestEnvironmentRegistry({
    profiles: ['.sentinel-app'],
    dir: path.join(dir, 'local-registry'),
    readTable: () => assert.fail('process-owned cleanup should not inspect the host'),
  });
  let allocate = async runId => local.register({
    owner: 'suite',
    runId,
    root: freshRoot(runId),
    consumer: { localPid: process.pid },
  });
  let { id, root } = await allocate('local');
  let holder = local.list()[id].consumers[0];
  assert.equal(local.consumerState(holder, { readAt: holder.attachedAt + 1, rows: new Map() }), 'uncertain');
  assert.equal(local.releaseOwnedSync(id, dir), null);
  assert.deepEqual(local.releaseOwnedSync(id, root).removed, [root]);
  assert.equal(local.releaseOwnedSync(id, root), null);
  let shared = await allocate('shared-local');
  await local.attach(shared.id, { leaseId: 'still-running' });
  assert.equal(local.releaseOwnedSync(shared.id, shared.root), null);
  assert.equal(local.list()[shared.id].consumers[0].leaseId, 'still-running');
  assert.ok(fs.existsSync(shared.root));
  let unmarked = await allocate('unmarked-local');
  fs.unlinkSync(path.join(unmarked.root, ROOT_MARKER));
  assert.deepEqual(local.releaseOwnedSync(unmarked.id, unmarked.root).removed, []);
  assert.ok(fs.existsSync(unmarked.root));
  await assert.rejects(local.sweep(), /should not inspect the host/);
});

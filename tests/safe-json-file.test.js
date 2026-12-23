// Safe settings writes on synthetic files in a temporary folder: schema refusal, invalid files kept,
// atomic replace with revision checks, private bounded backups, redacted history, two-step rollback, and
// concurrent and interrupted writers in separate processes.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { SafeFileError, createSafeJsonFile, withExclusiveLock } from '../src/isolation/safe-json-file.js';

const MODULE_URL = pathToFileURL(path.resolve('src/isolation/safe-json-file.js')).href;
const SECRET = 'sentinel-secret-value-0001';

function validate(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return ['settings must be an object'];
  if (value.count !== undefined && !Number.isInteger(value.count)) return ['count must be an integer'];
  return [];
}

function mode(target) {
  return fs.statSync(target).mode & 0o777;
}

function runChild(source, args) {
  let child = spawn(process.execPath, ['--input-type=module', '-e', source, ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
  child.done = new Promise(resolve => child.once('exit', (code, signal) => resolve({
    code,
    signal,
  })));
  return child;
}

const COUNTER_CHILD = `
import { createSafeJsonFile } from ${JSON.stringify(MODULE_URL)};
let [file, times] = process.argv.slice(1);
let store = createSafeJsonFile({ file, keep: 3 });
for (let i = 0; i < Number(times); i++) store.update(value => { value.count = (value.count ?? 0) + 1; }, { reason: 'counter' });
`;

describe('safe JSON settings file', () => {
  let dir;

  before(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'safe-json-')));
  });

  after(() => {
    fs.rmSync(dir, {
      recursive: true,
      force: true,
    });
  });

  it('validates before writing and leaves the file unchanged on refusal', () => {
    let file = path.join(dir, 'schema.json');
    let store = createSafeJsonFile({
      file,
      validate,
    });
    store.write({ count: 1 });
    let before = fs.readFileSync(file, 'utf8');
    assert.throws(() => store.write({ count: 'many' }), { code: 'schema' });
    assert.throws(() => store.update((value) => {
      value.count = 1.5;
    }), { code: 'schema' });
    assert.equal(fs.readFileSync(file, 'utf8'), before);
  });

  it('never replaces a file that does not parse', () => {
    let file = path.join(dir, 'invalid.json');
    fs.writeFileSync(file, '{"count": 1,');
    let store = createSafeJsonFile({
      file,
      validate,
    });
    assert.throws(() => store.read(), { code: 'invalid-file' });
    assert.throws(() => store.write({ count: 2 }), { code: 'invalid-file' });
    assert.throws(() => store.update(() => {}), { code: 'invalid-file' });
    assert.equal(fs.readFileSync(file, 'utf8'), '{"count": 1,');
    let replaced = store.write({ count: 2 }, { replaceInvalid: true });
    assert.ok(replaced.backupId, 'the invalid bytes are kept as a backup first');
    assert.equal(fs.readFileSync(path.join(store.backupDir, replaced.backupId), 'utf8'), '{"count": 1,');
  });

  it('replaces atomically with private backups, bounded retention and a redacted history', () => {
    let file = path.join(dir, 'settings.json');
    let store = createSafeJsonFile({
      file,
      validate,
      keep: 3,
    });
    let first = store.write({ provider: { apiKey: SECRET } }, { reason: 'seed' });
    assert.equal(first.backupId, null);
    for (let count = 1; count <= 5; count++) store.write({ count, provider: { apiKey: SECRET } });
    assert.equal(mode(file), 0o600);
    assert.equal(mode(store.backupDir), 0o700);
    let backups = store.listBackups();
    assert.equal(backups.length, 3);
    for (let item of backups) assert.equal(mode(path.join(store.backupDir, item.id)), 0o600);
    let history = fs.readFileSync(path.join(store.backupDir, 'history.jsonl'), 'utf8');
    assert.ok(!history.includes(SECRET), 'history holds key paths, never values');
    assert.deepEqual(store.history().at(-1).changed, [{ path: 'count', change: 'changed' }]);
    assert.equal(fs.readdirSync(dir).filter(name => name.endsWith('.tmp')).length, 0);
  });

  it('an update that changes nothing writes nothing and adds no backup', () => {
    let file = path.join(dir, 'unchanged.json');
    let store = createSafeJsonFile({
      file,
      validate,
    });
    store.write({ count: 1 });
    fs.writeFileSync(file, '{"count":1}');
    let backups = store.listBackups().length;
    let result = store.update(() => 'refused');
    assert.equal(result, 'refused');
    assert.equal(fs.readFileSync(file, 'utf8'), '{"count":1}');
    assert.equal(store.listBackups().length, backups);
  });

  it('refuses a write from a stale revision', () => {
    let file = path.join(dir, 'revision.json');
    let store = createSafeJsonFile({ file });
    store.write({ count: 1 });
    let seen = store.read().revision;
    store.write({ count: 2 }, { expectedRevision: seen });
    assert.throws(() => store.write({ count: 3 }, { expectedRevision: seen }), (error) => error instanceof SafeFileError && error.code === 'conflict');
    assert.equal(store.read().value.count, 2);
  });

  it('previews a rollback without secret values and restores only after confirmation', () => {
    let file = path.join(dir, 'rollback.json');
    let store = createSafeJsonFile({
      file,
      validate,
    });
    store.write({
      count: 1,
      provider: { apiKey: SECRET },
    });
    store.write({
      count: 2,
      provider: { apiKey: 'other-sentinel' },
    });
    let [latest] = store.listBackups();
    let preview = store.previewRollback(latest.id);
    assert.equal(preview.valid, true);
    let keyChange = preview.changes.find(item => item.path === 'provider.apiKey');
    assert.equal(keyChange.current, '(redacted)');
    assert.equal(keyChange.restored, '(redacted)');
    assert.ok(!JSON.stringify(preview).includes(SECRET));
    assert.throws(() => store.rollback(latest.id, { confirmToken: 'guess' }), { code: 'conflict' });
    store.write({ count: 3 });
    assert.throws(() => store.rollback(latest.id, { confirmToken: preview.confirmToken }), { code: 'conflict' }, 'a preview of an older revision is stale');
    let fresh = store.previewRollback(latest.id);
    let restored = store.rollback(latest.id, { confirmToken: fresh.confirmToken });
    assert.equal(store.read().value.count, 1);
    assert.equal(store.history().at(-1).action, 'rollback');
    assert.ok(restored.backupId, 'the replaced content is backed up before the rollback');
    assert.throws(() => store.previewRollback('../rollback.json'), { code: 'unknown-backup' });
  });

  it('serializes concurrent writers in separate processes', async () => {
    let file = path.join(dir, 'concurrent.json');
    let children = [runChild(COUNTER_CHILD, [file, '25']), runChild(COUNTER_CHILD, [file, '25']), runChild(COUNTER_CHILD, [file, '25'])];
    let results = await Promise.all(children.map(child => child.done));
    assert.deepEqual(results.map(result => result.code), [0, 0, 0]);
    let store = createSafeJsonFile({ file });
    assert.equal(store.read().value.count, 75);
    assert.equal(store.history().length, 75);
  });

  it('breaks a lock left without a readable pid, not one just created', () => {
    let lock = path.join(dir, 'empty.lock');
    for (let content of ['', '{"pid":']) {
      fs.writeFileSync(lock, content);
      assert.throws(() => withExclusiveLock(lock, () => true, 100), { code: 'lock-timeout' });
      let old = new Date(Date.now() - 5000);
      fs.utimesSync(lock, old, old);
      assert.equal(withExclusiveLock(lock, () => true, 100), true);
      assert.equal(fs.existsSync(lock), false);
    }
  });

  it('keeps a valid file when a writer is killed mid-run, and the next writer recovers the lock', async () => {
    let file = path.join(dir, 'interrupted.json');
    let child = runChild(COUNTER_CHILD, [file, '100000']);
    await new Promise(resolve => setTimeout(resolve, 400));
    child.kill('SIGKILL');
    let result = await child.done;
    assert.equal(result.signal, 'SIGKILL');
    let store = createSafeJsonFile({ file });
    let { value } = store.read();
    assert.ok(Number.isInteger(value.count) && value.count > 0, 'the file is a complete earlier write');
    store.update((current) => {
      current.count += 1;
    }, { reason: 'after-interruption' });
    assert.equal(store.read().value.count, value.count + 1);
  });
});

// Login Keychain prevention in isolated runs, proven without ever starting the real Keychain tool: every
// launch below targets a stand-in program named `security` in this test's temp folder, which records that it
// ran. The guard must refuse each launch before the spawn (the stand-in never runs), in this process, in a
// Node.js child that loads the guard, and through the refusing shim for a shell child that looks the tool up
// on PATH. The real /usr/bin/security is only ever passed to pure functions, never launched.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import childProcess, { execFile, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { SHIM_EXIT, assertKeychainAllowed, hasKeychainShim, isKeychainCommand, keychainDenied, writeKeychainShim } from '../src/isolation/keychain-guard.js';
import { describeSecretStore, secretStoreFromEnv } from '../src/capabilities/secret-store.js';
import '../src/runtime/paths.js';

const GUARD = new URL('../src/runtime/paths.js', import.meta.url).href;

let dir;
let standIn;
let ranMarker;

beforeEach(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'keychain-guard-')));
  let bin = path.join(dir, 'stand-in');
  fs.mkdirSync(bin);
  ranMarker = path.join(dir, 'stand-in-ran');
  standIn = path.join(bin, 'security');
  fs.writeFileSync(standIn, `#!/bin/sh\necho ran >> ${JSON.stringify(ranMarker)}\nexit 0\n`, { mode: 0o700 });
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('login Keychain guard', () => {
  it('recognizes the Keychain tool by path, by name and inside shell commands', () => {
    assert.equal(isKeychainCommand('/usr/bin/security', ['find-generic-password']), true);
    assert.equal(isKeychainCommand('security'), true);
    assert.equal(isKeychainCommand('/bin/sh', ['-c', 'echo x; security add-generic-password -s a']), true);
    assert.equal(isKeychainCommand('security list-keychains', [], { shell: true }), true);
    assert.equal(isKeychainCommand('/bin/sh', ['-c', 'echo security-report']), false);
    assert.equal(isKeychainCommand('git', ['status']), false);
  });

  it('is active in this isolated test process and refuses product Keychain use', () => {
    assert.equal(keychainDenied(), true);
    assert.equal(hasKeychainShim(process.env), true, 'children find the refusing shim first on PATH');
    assert.throws(() => assertKeychainAllowed('test secret write'), { code: 'login-keychain' });
  });

  it('refuses every child_process form before the spawn', async () => {
    let attempts = [
      () => spawnSync(standIn, ['add-generic-password', '-s', 'x']),
      () => childProcess.spawn(standIn, ['find-generic-password']),
      () => childProcess.execFileSync(standIn, ['delete-generic-password']),
      () => childProcess.execSync(`${standIn} list-keychains`),
      () => childProcess.exec(`echo a && ${standIn} dump-keychain`),
      () => spawnSync('/bin/sh', ['-c', `${standIn} add-generic-password`]),
    ];
    for (let attempt of attempts) assert.throws(attempt, { code: 'login-keychain' });
    await assert.rejects(promisify(execFile)(standIn, ['find-generic-password']), { code: 'login-keychain' });
    assert.equal(fs.existsSync(ranMarker), false, 'the stand-in never ran');
  });

  it('a Node.js child inherits the denial through the environment', () => {
    let script = `import(${JSON.stringify(GUARD)}).then(() => {
      try { require('node:child_process').spawnSync(${JSON.stringify(standIn)}, ['add-generic-password']); console.log('spawned'); }
      catch (error) { console.log(error.code); }
    });`;
    let child = spawnSync(process.execPath, ['-e', script], { encoding: 'utf8' });
    assert.equal(child.stdout.trim(), 'login-keychain');
    assert.equal(fs.existsSync(ranMarker), false);
  });

  it('a shell child that looks the tool up on PATH reaches the refusing shim, not the tool', () => {
    let shim = writeKeychainShim(path.join(dir, 'root'));
    let env = {
      ...process.env,
      PATH: `${shim}:${path.dirname(standIn)}:/usr/bin:/bin`,
    };
    // A shell script is not a Node.js launch, so the in-process guard does not see it; the shim does.
    let script = path.join(dir, 'child.sh');
    fs.writeFileSync(script, '#!/bin/sh\nsecurity find-generic-password -s probe\necho "status $?"\n', { mode: 0o700 });
    let child = spawnSync(script, { env, encoding: 'utf8' });
    assert.equal(child.stdout.trim(), `status ${SHIM_EXIT}`);
    assert.match(child.stderr, /login Keychain access refused/);
    assert.equal(fs.existsSync(ranMarker), false);
  });

  it('refuses an installed provider CLI, which may read the login Keychain, but runs a fixture stub', () => {
    let cli = path.join(path.dirname(standIn), 'claude');
    fs.writeFileSync(cli, `#!/bin/sh\necho ran >> ${JSON.stringify(ranMarker)}\n`, { mode: 0o700 });
    assert.equal(spawnSync(cli, ['--version']).status, 0, 'a stub in the system temp folder is a fixture');
    fs.rmSync(ranMarker);
    let savedTmp = process.env.TMPDIR;
    // Seen from another temp folder, the same file is an installed CLI outside the run.
    process.env.TMPDIR = path.join(dir, 'other-temp');
    try {
      assert.throws(() => spawnSync(cli, ['--version']), { code: 'login-keychain' });
      assert.throws(() => spawnSync('claude', ['--version'], { env: { PATH: path.dirname(cli) } }), { code: 'login-keychain' });
    } finally {
      process.env.TMPDIR = savedTmp;
    }
    assert.equal(fs.existsSync(ranMarker), false);
  });

  it('the capability secret store refuses a keychain reference before any lookup', async () => {
    assert.equal(describeSecretStore(process.env).keychainReachable, false);
    await assert.rejects(secretStoreFromEnv({ ...process.env, AGENT_POOL_SECRET_STORE: '' }).resolve('keychain:media-provider'), { code: 'login-keychain' });
  });
});

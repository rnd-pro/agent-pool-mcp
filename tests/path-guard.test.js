// Path guard and in-process write guard against synthetic sentinel homes only: TEST_ISOLATION_PROTECT
// makes a temporary folder count as an account home, so every refusal is proven without the real one.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { writeFileSync as namedWriteFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  ISOLATION_ENV,
  PathGuardError,
  checkDestination,
  childEnvProblems,
  isIsolationMode,
  isolatedChildEnv,
  validateIsolationRoot,
} from '../src/isolation/path-guard.js';
import { deniedWrites, installWriteGuard, writeGuardInstalled } from '../src/isolation/write-guard.js';

const PROFILES = ['.sentinel-app', '.config/sentinel-tool'];
const NOT_A_TEST = {
  argv: ['node', 'server.js'],
  execArgv: [],
};

describe('path guard', () => {
  let dir;
  let sentinelHome;
  let profileFile;
  let env;
  let savedProtect;

  before(() => {
    dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'path-guard-')));
    sentinelHome = path.join(dir, 'sentinel-home');
    fs.mkdirSync(path.join(sentinelHome, '.sentinel-app'), { recursive: true });
    profileFile = path.join(sentinelHome, '.sentinel-app', 'settings.json');
    fs.writeFileSync(profileFile, '{"sentinel":true}\n');
    env = {
      NODE_TEST_CONTEXT: 'child-v8',
      [ISOLATION_ENV.protect]: sentinelHome,
    };
    savedProtect = process.env[ISOLATION_ENV.protect];
    process.env[ISOLATION_ENV.protect] = sentinelHome;
    installWriteGuard({ profiles: PROFILES });
  });

  after(() => {
    if (savedProtect === undefined) delete process.env[ISOLATION_ENV.protect];
    else process.env[ISOLATION_ENV.protect] = savedProtect;
    fs.rmSync(dir, {
      recursive: true,
      force: true,
    });
  });

  it('detects isolation mode from the runner, the markers and direct test entry points', () => {
    assert.equal(isIsolationMode({ NODE_TEST_CONTEXT: 'child' }, NOT_A_TEST), true);
    assert.equal(isIsolationMode({ [ISOLATION_ENV.marker]: '1' }, NOT_A_TEST), true);
    assert.equal(isIsolationMode({ [ISOLATION_ENV.root]: dir }, NOT_A_TEST), true);
    assert.equal(isIsolationMode({}, { argv: ['node', '/x/tests/a.test.js'], execArgv: [] }), true);
    assert.equal(isIsolationMode({}, { argv: ['node', 'a.js'], execArgv: ['--test'] }), true);
    assert.equal(isIsolationMode({}, NOT_A_TEST), false);
    assert.equal(isIsolationMode({}, { argv: ['node', '/srv/test/app/server.js'], execArgv: [] }), false);
  });

  it('refuses a real profile, also behind a symlink, and allows the temp folder', () => {
    let direct = checkDestination(profileFile, {
      profiles: PROFILES,
      env,
    });
    assert.equal(direct.ok, false);
    assert.equal(direct.code, 'real-profile');

    let alias = path.join(dir, 'alias');
    fs.symlinkSync(path.join(sentinelHome, '.sentinel-app'), alias);
    let viaAlias = checkDestination(path.join(alias, 'settings.json'), {
      profiles: PROFILES,
      env,
    });
    assert.equal(viaAlias.ok, false);
    assert.equal(viaAlias.code, 'symlink-alias');

    assert.equal(checkDestination(path.join(dir, 'fixture', 'settings.json'), {
      profiles: PROFILES,
      env,
    }).ok, true);
  });

  it('refuses a home fallback without a root, and paths outside a set root', () => {
    let fallback = path.join(sentinelHome, 'notes', 'state.json');
    let missing = checkDestination(fallback, {
      profiles: PROFILES,
      env,
      allowTemp: false,
    });
    assert.equal(missing.code, 'missing-root');

    let root = fs.mkdtempSync(path.join(dir, 'root-'));
    let outside = checkDestination(fallback, {
      profiles: PROFILES,
      env: {
        ...env,
        [ISOLATION_ENV.root]: root,
      },
      allowTemp: false,
    });
    assert.equal(outside.code, 'outside-isolation');
    assert.equal(checkDestination(path.join(root, 'home', '.sentinel-tool.json'), {
      profiles: PROFILES,
      env: {
        ...env,
        [ISOLATION_ENV.root]: root,
      },
      allowTemp: false,
    }).ok, true);
  });

  it('rejects missing and unsafe roots', () => {
    assert.throws(() => validateIsolationRoot(path.join(dir, 'absent'), PROFILES, env), { code: 'missing-root' });
    assert.throws(() => validateIsolationRoot('relative/root', PROFILES, env), { code: 'unsafe-root' });
    let target = fs.mkdtempSync(path.join(dir, 'target-'));
    let link = path.join(dir, 'root-link');
    fs.symlinkSync(target, link);
    assert.throws(() => validateIsolationRoot(link, PROFILES, env), { code: 'unsafe-root' });
    let shared = fs.mkdtempSync(path.join(dir, 'shared-'));
    fs.chmodSync(shared, 0o777);
    assert.throws(() => validateIsolationRoot(shared, PROFILES, env), { code: 'unsafe-root' });
    assert.throws(() => validateIsolationRoot(sentinelHome, PROFILES, env), /overlaps/);
    assert.throws(() => validateIsolationRoot('/', PROFILES, env), { code: 'unsafe-root' });
    let denied = checkDestination(path.join(target, 'x.json'), {
      profiles: PROFILES,
      env: {
        ...env,
        [ISOLATION_ENV.root]: link,
      },
    });
    assert.equal(denied.code, 'unsafe-root');
  });

  it('keeps a destination inside its base, lexically and for real', () => {
    let base = fs.mkdtempSync(path.join(dir, 'base-'));
    let escape = checkDestination(path.join(base, '..', 'elsewhere.json'), {
      profiles: PROFILES,
      env: {},
      base,
      proc: NOT_A_TEST,
    });
    assert.equal(escape.code, 'path-escape');
    fs.symlinkSync(dir, path.join(base, 'out'));
    let aliased = checkDestination(path.join(base, 'out', 'x.json'), {
      profiles: PROFILES,
      env: {},
      base,
      proc: NOT_A_TEST,
    });
    assert.equal(aliased.code, 'symlink-alias');
    let normal = checkDestination(profileFile, {
      profiles: PROFILES,
      env: {},
      proc: NOT_A_TEST,
    });
    assert.equal(normal.ok, true, 'a normal run resolves its own profile unchanged');
  });

  it('refuses raw fs writes into a profile before anything changes', async () => {
    assert.equal(writeGuardInstalled(), true);
    let before = fs.readFileSync(profileFile, 'utf8');
    assert.throws(() => fs.writeFileSync(profileFile, '{}'), PathGuardError);
    assert.throws(() => namedWriteFileSync(profileFile, '{}'), PathGuardError);
    assert.throws(() => fs.mkdirSync(path.join(sentinelHome, '.sentinel-app', 'x'), { recursive: true }), PathGuardError);
    assert.throws(() => fs.openSync(profileFile, 'w'), PathGuardError);
    assert.throws(() => fs.renameSync(profileFile, path.join(dir, 'moved.json')), PathGuardError);
    assert.throws(() => fs.rmSync(path.join(sentinelHome, '.sentinel-app'), { recursive: true }), PathGuardError);
    assert.throws(() => fs.createWriteStream(path.join(sentinelHome, '.config', 'sentinel-tool', 'a')), PathGuardError);
    await assert.rejects(fs.promises.writeFile(profileFile, '{}'), PathGuardError);
    await assert.rejects(fs.promises.appendFile(profileFile, '{}'), PathGuardError);
    let alias = path.join(dir, 'alias-write');
    fs.symlinkSync(path.join(sentinelHome, '.sentinel-app'), alias);
    assert.throws(() => fs.writeFileSync(path.join(alias, 'settings.json'), '{}'), { code: 'symlink-alias' });
    assert.equal(fs.readFileSync(profileFile, 'utf8'), before);
    assert.equal(fs.readdirSync(path.join(sentinelHome, '.sentinel-app')).length, 1);
    fs.writeFileSync(path.join(dir, 'ordinary.json'), '{}');
    fs.closeSync(fs.openSync(profileFile, 'r'));
    assert.ok(deniedWrites().length >= 9);
  });

  it('builds and checks child environments', () => {
    let root = fs.mkdtempSync(path.join(dir, 'child-root-'));
    let childEnv = isolatedChildEnv({
      root,
      runId: 'run-1',
      base: {
        PATH: process.env.PATH,
        [ISOLATION_ENV.protect]: sentinelHome,
      },
    });
    assert.equal(childEnv.HOME, path.join(root, 'home'));
    assert.equal(childEnv[ISOLATION_ENV.root], root);
    assert.deepEqual(childEnvProblems(childEnv, {
      profiles: PROFILES,
      parentEnv: env,
    }), []);
    let scrubbed = childEnvProblems({ PATH: process.env.PATH }, {
      profiles: PROFILES,
      parentEnv: env,
    });
    assert.ok(scrubbed.includes('isolation markers are not inherited'));
    assert.ok(scrubbed.some(problem => problem.startsWith('HOME is unset')));
    let leaking = childEnvProblems({
      ...childEnv,
      SENTINEL_STATE: path.join(sentinelHome, '.sentinel-app'),
    }, {
      profiles: PROFILES,
      pathVariables: ['SENTINEL_STATE'],
      parentEnv: env,
    });
    assert.deepEqual(leaking, ['SENTINEL_STATE points into a real profile']);
  });
});

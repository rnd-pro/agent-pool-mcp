import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT = fileURLToPath(new URL('../scripts/fail-at-base.js', import.meta.url));

const VALUE_TEST = expected => `import { it } from 'node:test';
import assert from 'node:assert/strict';
import { value } from '../src/value.js';

it('reads the value', () => {
  assert.equal(value, ${expected});
});
`;

const SETUP_TEST = `import { it } from 'node:test';
import assert from 'node:assert/strict';

it('runs under the package test setup', () => {
  assert.equal(globalThis.setupLoaded, true);
});
`;

const SUBMODULE_TEST = `import { it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

it('reads the submodule at the base', () => {
  assert.equal(fs.readFileSync(new URL('../vendor/sub/value.txt', import.meta.url), 'utf8'), 'one\\n');
});
`;

const DEPENDENCY_TEST = `import { it } from 'node:test';
import assert from 'node:assert/strict';
import { dep } from 'dep';
import { source } from 'fixture-lib/value.js';

it('imports the dependency and the base copy of a linked folder', () => {
  assert.equal(dep, 'installed');
  assert.equal(source, 'base');
});
`;

/**
 * @param {string} cwd
 * @param {string[]} args
 * @returns {string}
 */
function git(cwd, args) {
  return execFileSync('git', [
    '-c', 'user.name=fixture',
    '-c', 'user.email=fixture@example.invalid',
    '-c', 'commit.gpgSign=false',
    '-c', 'core.hooksPath=/dev/null',
    '-c', 'advice.addEmbeddedRepo=false',
    ...args,
  ], { cwd, encoding: 'utf8' }).trim();
}

/**
 * @param {string} root
 * @param {Record<string, string>} files
 * @returns {void}
 */
function writeFiles(root, files) {
  for (let [file, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), content);
  }
}

/**
 * A package with a git history: the base commit holds `value = 1`, the checkout changes it to 2.
 *
 * @param {object} options
 * @param {boolean} [options.submodule] add `vendor/sub` as a submodule at the base, then move its checkout on
 * @returns {{root: string, base: string, scratch: string}}
 */
function createFixture({ submodule = false } = {}) {
  let root = fs.mkdtempSync(path.join(os.tmpdir(), 'fail-at-base-fixture-'));
  let scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'fail-at-base-scratch-'));
  let sub = path.join(root, 'vendor', 'sub');
  writeFiles(root, {
    'package.json': JSON.stringify({
      name: 'fixture',
      type: 'module',
      scripts: { test: 'node --import ./tests/_setup.js --test tests/*.test.js' },
    }, null, 2),
    'scripts/fail-at-base.js': fs.readFileSync(SCRIPT, 'utf8'),
    'tests/_setup.js': 'globalThis.setupLoaded = true;\n',
    'src/value.js': 'export const value = 1;\n',
    'lib/value.js': 'export const source = \'base\';\n',
    'tests/value.test.js': VALUE_TEST(1),
    'tests/setup.test.js': SETUP_TEST,
    'node_modules/dep/index.js': 'export const dep = \'installed\';\n',
    'node_modules/dep/package.json': JSON.stringify({ name: 'dep', type: 'module', main: 'index.js' }),
    'tests/deps.test.js': DEPENDENCY_TEST,
  });
  fs.symlinkSync('../lib', path.join(root, 'node_modules', 'fixture-lib'));
  git(root, ['init', '-q']);
  if (submodule) {
    writeFiles(sub, { 'value.txt': 'one\n' });
    git(sub, ['init', '-q']);
    git(sub, ['add', '-A']);
    git(sub, ['commit', '-q', '-m', 'sub base']);
    writeFiles(root, { 'tests/submodule.test.js': SUBMODULE_TEST });
  }
  git(root, ['add', '-A', ':!node_modules']);
  git(root, ['commit', '-q', '-m', 'base']);
  let base = git(root, ['rev-parse', 'HEAD']);

  writeFiles(root, {
    'src/value.js': 'export const value = 2;\n',
    'tests/value.test.js': VALUE_TEST(2),
    'lib/value.js': 'export const source = \'checkout\';\n',
  });
  if (submodule) {
    writeFiles(sub, { 'value.txt': 'two\n' });
    git(sub, ['commit', '-q', '-am', 'sub next']);
  }
  git(root, ['add', '-A', ':!node_modules']);
  git(root, ['commit', '-q', '-m', 'change']);
  return { root, base, scratch };
}

/**
 * @param {string} root the package
 * @param {string[]} args arguments after the script path
 * @param {object} [options]
 * @param {string} [options.tmpdir] the temp folder the run sees
 * @returns {import('node:child_process').SpawnSyncReturns<string>}
 */
function runScript(root, args, { tmpdir } = {}) {
  return spawnSync(process.execPath, ['scripts/fail-at-base.js', ...args], {
    cwd: root,
    encoding: 'utf8',
    env: tmpdir ? { ...process.env, TMPDIR: tmpdir } : process.env,
  });
}

/**
 * @param {import('node:test').TestContext} t
 * @param {string[]} folders
 * @returns {void}
 */
function removeOnExit(t, folders) {
  t.after(() => {
    for (let folder of folders) fs.rmSync(folder, { recursive: true, force: true });
  });
}

describe('fail-at-base', () => {
  it('fails a test that the checkout fixes and passes it at the base that holds the old code', t => {
    let { root, base, scratch } = createFixture();
    removeOnExit(t, [root, scratch]);
    let atBase = runScript(root, ['--base', base, 'tests/value.test.js']);
    assert.equal(atBase.status, 0, atBase.stderr);
    assert.match(atBase.stdout, /fail tests\/value\.test\.js: .*reads the value/);
    assert.match(atBase.stdout, /0 passed, 1 failed/);
    let withChange = runScript(root, ['--base', 'HEAD', 'tests/value.test.js']);
    assert.equal(withChange.status, 0, withChange.stderr);
    assert.match(withChange.stdout, /pass tests\/value\.test\.js/);
  });

  it('runs the base under the test setup import of its package.json', t => {
    let { root, base, scratch } = createFixture();
    removeOnExit(t, [root, scratch]);
    let result = runScript(root, ['--base', base, 'tests/setup.test.js']);
    assert.match(result.stdout, /pass tests\/setup\.test\.js/);
  });

  it('exports a submodule at the base commit from its own object store', t => {
    let { root, base, scratch } = createFixture({ submodule: true });
    removeOnExit(t, [root, scratch]);
    let result = runScript(root, ['--base', base, 'tests/submodule.test.js']);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /pass tests\/submodule\.test\.js/);
  });

  it('keeps installed dependencies and points links into the checkout at the base export', t => {
    let { root, base, scratch } = createFixture();
    removeOnExit(t, [root, scratch]);
    let result = runScript(root, ['--base', base, 'tests/deps.test.js']);
    assert.match(result.stdout, /pass tests\/deps\.test\.js/, result.stdout + result.stderr);
  });

  it('refuses bad input with exit code 2 and runs nothing', t => {
    let { root, base, scratch } = createFixture();
    removeOnExit(t, [root, scratch]);
    let outside = path.join(scratch, 'outside.test.js');
    fs.writeFileSync(outside, '');
    fs.symlinkSync(outside, path.join(root, 'tests', 'link.test.js'));
    for (let args of [
      ['--base', '-x', 'tests/value.test.js'],
      ['--base', base],
      ['--base', base, 'tests/missing.test.js'],
      ['--base', base, '../outside.test.js'],
      ['--base', base, 'tests/link.test.js'],
      ['--base', 'no-such-commit', 'tests/value.test.js'],
      ['tests/value.test.js'],
    ]) {
      let result = runScript(root, args);
      assert.equal(result.status, 2, `${args.join(' ')}: ${result.stderr}`);
      assert.equal(result.stdout, '', args.join(' '));
    }
  });

  it('leaves the checkout, its stash and its worktrees as they were and removes its export', t => {
    let { root, base, scratch } = createFixture();
    removeOnExit(t, [root, scratch]);
    let tmpdir = fs.mkdtempSync(path.join(os.tmpdir(), 'fail-at-base-tmp-'));
    removeOnExit(t, [tmpdir]);
    let snapshot = () => [
      git(root, ['status', '--porcelain']),
      git(root, ['worktree', 'list']),
      git(root, ['stash', 'list']),
    ].join('\n---\n');
    let before = snapshot();
    let result = runScript(root, ['--base', base, 'tests/value.test.js'], { tmpdir });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(snapshot(), before);
    assert.deepEqual(fs.readdirSync(tmpdir), []);
  });

  it('reports a package folder that is not its own git checkout', t => {
    let folder = fs.mkdtempSync(path.join(os.tmpdir(), 'fail-at-base-plain-'));
    removeOnExit(t, [folder]);
    writeFiles(folder, {
      'scripts/fail-at-base.js': fs.readFileSync(SCRIPT, 'utf8'),
      'tests/value.test.js': VALUE_TEST(1),
    });
    let result = runScript(folder, ['--base', 'HEAD', 'tests/value.test.js']);
    assert.equal(result.status, 1);
    assert.match(result.stderr, /not a git checkout|is inside/);
  });
});

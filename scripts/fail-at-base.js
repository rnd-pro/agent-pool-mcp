/**
 * Runs test files of this package against a base commit, to show that a test fails without the change and passes
 * with it. The base is exported with `git archive` into a new folder under the system temp directory, the named test
 * files are copied over it from the checkout, and each runs with `node --test` under the package's test setup import.
 * The checkout is only read: no worktree, checkout, stash or commit is created.
 *
 * Usage: node scripts/fail-at-base.js --base <commit> <test file>...
 *
 * Test files are resolved from the current directory and must lie inside this package. Exit codes: 0 when every file
 * ran (a failing test is a result, printed per file), 1 when the base cannot be prepared or run, 2 on bad arguments.
 *
 * @module agent-pool/scripts/fail-at-base
 */

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TEST_TIMEOUT_MS = 10 * 60 * 1000;
const OUTPUT_LIMIT = 64 * 1024 * 1024;
const SETUP_IMPORT = /--import\s+(\S+)/g;

class UsageError extends Error {}

/**
 * @param {string} relative a path relative to a folder
 * @returns {boolean} the path leaves the folder
 */
function leavesFolder(relative) {
  return relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative);
}

/**
 * @param {string[]} argv the arguments after the script path
 * @returns {{base: string, tests: string[]}}
 */
function parseArguments(argv) {
  if (argv[0] !== '--base' || argv.length < 3) {
    throw new UsageError('usage: node scripts/fail-at-base.js --base <commit> <test file>...');
  }
  let [, base, ...tests] = argv;
  if (base.startsWith('-')) throw new UsageError(`the base commit cannot start with "-": ${base}`);
  return { base, tests };
}

/**
 * @param {string[]} args git arguments
 * @param {string} cwd
 * @returns {string} the trimmed standard output
 */
function git(args, cwd = PACKAGE_ROOT) {
  let result = spawnSync('git', args, { cwd, encoding: 'utf8', maxBuffer: OUTPUT_LIMIT });
  if (result.error || result.status !== 0) {
    let reason = (result.stderr || result.error?.message || '').trim();
    throw new Error(`git ${args[0]} failed in ${cwd}: ${reason}`);
  }
  return result.stdout.trim();
}

/**
 * @returns {void}
 */
function requireOwnRepository() {
  let toplevel;
  try {
    toplevel = git(['rev-parse', '--show-toplevel']);
  } catch {
    throw new Error(`${PACKAGE_ROOT} is not a git checkout; fail-at-base needs the package's own repository`);
  }
  if (fs.realpathSync(toplevel) !== fs.realpathSync(PACKAGE_ROOT)) {
    throw new Error(`${PACKAGE_ROOT} is inside ${toplevel}; fail-at-base supports only a package that is its own repository (a submodule checkout)`);
  }
}

/**
 * @param {string} base a ref or sha
 * @returns {string} the full commit sha
 */
function resolveBase(base) {
  let result = spawnSync('git', ['rev-parse', '--verify', '--quiet', `${base}^{commit}`], {
    cwd: PACKAGE_ROOT,
    encoding: 'utf8',
  });
  if (result.status !== 0) throw new UsageError(`the base is not a commit of this repository: ${base}`);
  return result.stdout.trim();
}

/**
 * @param {string[]} tests the test files as the user typed them, relative to the current directory
 * @returns {string[]} the test files relative to the package, with forward slashes
 */
function resolveTests(tests) {
  let realRoot = fs.realpathSync(PACKAGE_ROOT);
  return tests.map(test => {
    let absolute = path.resolve(test);
    let relative = path.relative(PACKAGE_ROOT, absolute);
    if (relative === '' || leavesFolder(relative)) {
      throw new UsageError(`the test file is outside this package: ${test}`);
    }
    if (!fs.existsSync(absolute)) throw new UsageError(`the test file does not exist: ${test}`);
    let real = fs.realpathSync(absolute);
    if (leavesFolder(path.relative(realRoot, real)) || !fs.statSync(real).isFile()) {
      throw new UsageError(`the test file is not a file inside this package: ${test}`);
    }
    return relative.split(path.sep).join('/');
  });
}

/**
 * @param {string} commit
 * @param {string} repository the repository that holds the commit
 * @param {string} folder the folder that receives the files
 * @param {string} scratch a folder for the intermediate tar file
 * @param {string} name a unique name for the tar file
 * @returns {void}
 */
function exportCommit(commit, repository, folder, scratch, name) {
  let archive = path.join(scratch, `${name}.tar`);
  git(['archive', '--format=tar', `--output=${archive}`, commit], repository);
  fs.mkdirSync(folder, { recursive: true });
  let result = spawnSync('tar', ['-xf', archive, '-C', folder], { encoding: 'utf8' });
  if (result.status !== 0) throw new Error(`tar could not extract the export of ${commit}: ${(result.stderr || '').trim()}`);
  fs.rmSync(archive, { force: true });
}

/**
 * @param {string} commit
 * @param {string} repository
 * @returns {Array<{path: string, sha: string}>} the submodules recorded at the commit
 */
function submodulesAt(commit, repository) {
  return git(['ls-tree', '-r', '--full-tree', commit], repository)
    .split('\n')
    .filter(line => line.startsWith('160000 commit '))
    .map(line => {
      let [, sha, file] = line.match(/^160000 commit (\S+)\t(.+)$/) ?? [];
      return { path: file, sha };
    });
}

/**
 * Exports each submodule recorded at the base from its own local object store. Submodules of submodules are refused.
 *
 * @param {string} commit
 * @param {string} baseDir
 * @param {string} scratch
 * @returns {void}
 */
function exportSubmodules(commit, baseDir, scratch) {
  for (let submodule of submodulesAt(commit, PACKAGE_ROOT)) {
    let repository = path.join(PACKAGE_ROOT, submodule.path);
    if (!fs.existsSync(path.join(repository, '.git'))) {
      throw new Error(`submodule ${submodule.path} is not checked out, so its base commit ${submodule.sha} cannot be exported`);
    }
    let present = spawnSync('git', ['cat-file', '-e', `${submodule.sha}^{commit}`], { cwd: repository });
    if (present.status !== 0) {
      throw new Error(`submodule ${submodule.path} does not hold commit ${submodule.sha} in its local object store`);
    }
    if (submodulesAt(submodule.sha, repository).length > 0) {
      throw new Error(`submodule ${submodule.path} has submodules of its own, which fail-at-base does not export`);
    }
    exportCommit(submodule.sha, repository, path.join(baseDir, submodule.path), scratch, `sub-${submodule.sha}`);
  }
}

/**
 * Links the checkout's dependencies into the base export. A dependency that points at code of this package is
 * redirected to the same path in the base export, so the base run imports its own code. Links into the
 * checkout's node_modules and links outside the package are kept as they are. An entry the base export already holds is kept.
 *
 * @param {string} baseDir
 * @returns {string[]} notes about the entries that could not be linked
 */
function linkDependencies(baseDir) {
  let source = path.join(PACKAGE_ROOT, 'node_modules');
  if (!fs.existsSync(source)) {
    return ['no node_modules in the checkout: base tests run without installed dependencies'];
  }
  let realRoot = fs.realpathSync(PACKAGE_ROOT);
  let realModules = fs.realpathSync(source);
  let target = path.join(baseDir, 'node_modules');
  let notes = [];
  fs.mkdirSync(target, { recursive: true });
  for (let entry of fs.readdirSync(source)) {
    if (fs.existsSync(path.join(target, entry))) {
      notes.push(`node_modules/${entry} is tracked at the base: the base copy is used`);
      continue;
    }
    let real = fs.realpathSync(path.join(source, entry));
    let inside = path.relative(realRoot, real);
    if (!leavesFolder(path.relative(realModules, real)) || leavesFolder(inside)) {
      fs.symlinkSync(real, path.join(target, entry));
    } else if (fs.existsSync(path.join(baseDir, inside))) {
      fs.symlinkSync(path.join(baseDir, inside), path.join(target, entry));
    } else {
      notes.push(`node_modules/${entry} points into the package and is not in the base export: skipped`);
    }
  }
  return notes;
}

/**
 * @param {string} baseDir the exported base
 * @returns {string[]} the absolute paths of the `--import` modules that the package's test script loads
 */
function setupImports(baseDir) {
  let manifest = JSON.parse(fs.readFileSync(path.join(baseDir, 'package.json'), 'utf8'));
  let script = manifest.scripts?.test ?? '';
  return [...script.matchAll(SETUP_IMPORT)].map(([, file]) => {
    let absolute = path.resolve(baseDir, file);
    if (!fs.existsSync(absolute)) throw new Error(`the test setup ${file} from package.json is missing in the base export`);
    return absolute;
  });
}

/**
 * @param {string} output
 * @returns {string} the first line that names an error
 */
function firstError(output) {
  let lines = output.split('\n').map(text => text.trim());
  let failed = lines.find(text => text.startsWith('✖ ') && !text.startsWith('✖ failing'));
  let error = lines.find(text => /^\w*Error\b/.test(text));
  return [failed, error].filter(Boolean).join(': ') || 'no error line in the output';
}

/**
 * @returns {NodeJS.ProcessEnv} the environment without the test runner's context, which would make `node --test`
 * report to a parent runner instead of running the file
 */
function childEnvironment() {
  let env = { ...process.env };
  for (let key of Object.keys(env)) {
    if (key.startsWith('NODE_TEST_')) delete env[key];
  }
  return env;
}

/**
 * @param {string} baseDir
 * @param {string[]} imports
 * @param {string} test a test file relative to the package
 * @returns {{passed: boolean, detail: string}}
 */
function runTest(baseDir, imports, test) {
  let args = [...imports.flatMap(file => ['--import', file]), '--test', test];
  let result = spawnSync(process.execPath, args, {
    cwd: baseDir,
    encoding: 'utf8',
    env: childEnvironment(),
    maxBuffer: OUTPUT_LIMIT,
    timeout: TEST_TIMEOUT_MS,
  });
  if (result.error || result.signal) {
    return { passed: false, detail: `did not finish: ${result.error?.message ?? result.signal}` };
  }
  if (result.status === 0) return { passed: true, detail: '' };
  return { passed: false, detail: firstError(`${result.stdout}\n${result.stderr}`) };
}

/**
 * @param {string[]} argv
 * @returns {number} the exit code
 */
function main(argv) {
  let scratch = null;
  try {
    let { base, tests: inputs } = parseArguments(argv);
    let tests = resolveTests(inputs);
    requireOwnRepository();
    let commit = resolveBase(base);
    scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-pool-fail-at-base-'));
    let baseDir = path.join(scratch, 'base');
    exportCommit(commit, PACKAGE_ROOT, baseDir, scratch, 'package');
    exportSubmodules(commit, baseDir, scratch);
    for (let notice of linkDependencies(baseDir)) console.log(`note: ${notice}`);
    for (let test of tests) {
      fs.mkdirSync(path.dirname(path.join(baseDir, test)), { recursive: true });
      fs.copyFileSync(path.join(PACKAGE_ROOT, test), path.join(baseDir, test));
    }
    let imports = setupImports(baseDir);
    let passed = 0;
    for (let test of tests) {
      let outcome = runTest(baseDir, imports, test);
      if (outcome.passed) {
        passed++;
        console.log(`pass ${test}`);
      } else {
        console.log(`fail ${test}: ${outcome.detail}`);
      }
    }
    console.log(`base ${commit.slice(0, 12)}: ${passed} passed, ${tests.length - passed} failed`);
    return 0;
  } catch (error) {
    console.error(`fail-at-base: ${error.message}`);
    return error instanceof UsageError ? 2 : 1;
  } finally {
    if (scratch) fs.rmSync(scratch, { recursive: true, force: true });
  }
}

process.exitCode = main(process.argv.slice(2));

// Sandbox mode on macOS Seatbelt, synthetic checks 1 to 6: the host probe, refusals before launch, write
// confinement and path escapes, protected reads, the Keychain services and launch paths. Every target is a
// synthetic file of this test, a folder listing or a dry policy query of the test-only native checker; the
// real Keychain is never queried, looked up or opened. Checks 7 to 12 are in sandbox-runs.test.js.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { HARNESS_PROFILES } from '../src/runtime/harness-isolation.js';
import { sandboxBackend } from '../src/isolation/sandbox/sandbox-backend.js';
import { resolveSandboxPolicy } from '../src/isolation/sandbox/sandbox-policy.js';
import { KEYCHAIN_SERVICES, buildSeatbeltProfile } from '../src/isolation/sandbox/seatbelt-profile.js';
import { OperationLedger } from '../src/operations/operation-ledger.js';
import { EXIT_REFUSED, runOperation } from '../src/operations/operation-runner.js';
import { injectedSignals } from '../src/operations/host-signals.js';
import { SlotLedger } from '../src/runner/slot-ledger.js';
import { NODE, PROFILE, SKIP_SANDBOX, admitSandbox, compileChecker, nodeJson, runSandboxed, sandboxPolicy } from './_sandbox-fixtures.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HOME = fs.realpathSync(os.userInfo().homedir);

let dir;
let checker = {
  file: null,
  skip: 'not compiled',
};

before(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-seatbelt-')));
  fs.mkdirSync(path.join(dir, 'outside'));
  fs.writeFileSync(path.join(dir, 'outside', 'existing.txt'), 'synthetic');
  if (!SKIP_SANDBOX) {
    fs.mkdirSync(path.join(dir, 'checker'));
    checker = compileChecker(path.join(dir, 'checker'));
  }
});

after(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('check 1: host probe', { skip: SKIP_SANDBOX }, () => {
  it('passes on this host and reports each step', () => {
    let probe = sandboxBackend().probe({ force: true });
    assert.equal(probe.ok, true, probe.detail ?? '');
    assert.equal(probe.backend, 'macos-seatbelt');
    assert.deepEqual(probe.checks.map(check => check.name), ['platform', 'executable', 'not-nested', 'template']);
  });

  it('reports already-sandboxed inside another sandbox, so no run is admitted there', () => {
    let script = `import { createSeatbeltProbe } from ${JSON.stringify(path.join(REPO, 'src/isolation/sandbox/seatbelt-probe.js'))}; process.stdout.write(JSON.stringify(createSeatbeltProbe()()));`;
    let run = spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)', NODE, '--input-type=module', '-e', script], {
      encoding: 'utf8',
      env: {
        PATH: process.env.PATH,
        HOME: process.env.HOME,
        TMPDIR: process.env.TMPDIR,
      },
    });
    let probe = JSON.parse(run.stdout);
    assert.equal(probe.ok, false);
    assert.equal(probe.reason, 'already-sandboxed');
  });

  it('a host without a backend refuses Sandbox runs instead of running them Isolated', async () => {
    let backend = sandboxBackend({ AGENT_POOL_SANDBOX_BACKEND: 'none' });
    let admitted = await admitSandbox({
      argv: ['/usr/bin/true'],
      backend,
    });
    assert.equal(admitted.decision.blocked, 'sandbox_unavailable');
    assert.equal(admitted.decision.effective, null);
  });
});

describe('check 2: refusals before launch', { skip: SKIP_SANDBOX }, () => {
  let refused = async (options, reason) => {
    let admitted = await admitSandbox({
      argv: ['/usr/bin/true'],
      ...options,
    });
    assert.equal(admitted.decision.blocked, 'sandbox_refused', JSON.stringify(admitted.decision));
    assert.equal(admitted.decision.sandbox.reason, reason, admitted.decision.detail);
    assert.equal(admitted.decision.effective, null);
  };

  it('refuses unsafe read paths, missing ports, secrets and MCP endpoints the policy does not allow', async () => {
    let sentinel = path.join(dir, 'sentinel-home');
    fs.mkdirSync(path.join(sentinel, '.agent-portal'), { recursive: true });
    let quoted = path.join(dir, 'odd"name');
    fs.mkdirSync(quoted);
    let env = {
      ...process.env,
      TEST_ISOLATION_PROTECT: sentinel,
      SYNTHETIC_API_KEY: 'synthetic-not-a-secret',
      MCP_SYNTHETIC_URL: 'http://127.0.0.1:1/',
    };
    await refused({ sandbox: { readPaths: [HOME] } }, 'input-too-broad');
    await refused({ sandbox: { readPaths: [path.join(sentinel, '.agent-portal')] }, env }, 'input-protected');
    await refused({ sandbox: { readPaths: [path.join(dir, 'missing')] } }, 'input-missing');
    await refused({ sandbox: { readPaths: [quoted] } }, 'profile-input-invalid');
    await refused({ sandbox: { network: 'local' } }, 'network-ports-missing');
    await refused({ env, passEnv: ['SYNTHETIC_API_KEY'] }, 'secret-env-refused');
    await refused({ env, passEnv: ['MCP_SYNTHETIC_URL'] }, 'mcp-env-refused');
    await refused({ cwd: HOME }, 'cwd-unreadable');
  });

  it('refuses nested sandboxes, Chrome in the run sandbox and flags that turn off a CLI safeguard', async () => {
    await refused({ argv: ['/usr/bin/sandbox-exec', '-p', '(version 1)(allow default)', '/usr/bin/true'] }, 'nested-sandbox');
    await refused({ argv: ['/Applications/Google Chrome for Testing.app/Contents/MacOS/Google Chrome for Testing', '--headless'] }, 'browser-own-sandbox');
    await refused({ argv: ['claude', '-p', 'synthetic', '--dangerously-skip-permissions'] }, 'inner-safeguard-disabled');
    await refused({ argv: ['codex', 'exec', '--sandbox', 'danger-full-access', 'synthetic'] }, 'inner-safeguard-disabled');
    await refused({ argv: ['node', 'browser.js', '--no-sandbox'] }, 'inner-safeguard-disabled');
  });

  it('refuses a private root that is not private', () => {
    let root = path.join(dir, 'open-root');
    fs.mkdirSync(path.join(root, 'home'), { recursive: true, mode: 0o750 });
    fs.chmodSync(root, 0o750);
    let prepared = sandboxBackend().prepareRun({
      root,
      env: { HOME: path.join(root, 'home'), PATH: '/usr/bin:/bin' },
      isolationNames: [],
      argv: ['/usr/bin/true'],
      policy: resolveSandboxPolicy({}),
      profiles: [...HARNESS_PROFILES],
    });
    assert.equal(prepared.ok, false);
    assert.equal(prepared.reason, 'root-invalid');
  });

  it('records a refused operation without a lease and never starts it', async () => {
    let marker = path.join(dir, 'refused-marker');
    let operations = new OperationLedger({
      ledger: new SlotLedger({ dir: path.join(dir, 'ledger-refusal') }),
      readSignals: () => injectedSignals({ cpuCount: 8, load1m: 0, totalMb: 16384, availableMb: 12000, pressureLevel: 1, swapTotalMb: 0, swapUsedMb: 0, gpuUtilizationPct: 0, diskFreeMb: 100_000 }),
      readPolicy: () => sandboxPolicy({ network: 'local' }),
    });
    let result = await runOperation({
      argv: [NODE, '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`],
      profile: PROFILE,
      stdio: 'ignore',
      operations,
    });
    assert.equal(result.exitCode, EXIT_REFUSED);
    assert.equal(result.isolation.blocked, 'sandbox_refused');
    assert.equal(fs.existsSync(marker), false);
    let [entry] = operations.history();
    assert.equal(entry.exitReason, 'refused_isolation');
    assert.equal(entry.isolation.sandbox.reason, 'network-ports-missing');
  });
});

describe('check 3: writes stay in the run folders', { skip: SKIP_SANDBOX }, () => {
  it('allows home, temp and work folders and denies every escape', async () => {
    let outside = path.join(dir, 'outside');
    let result = await runSandboxed({
      sandbox: { writePaths: ['work'] },
      argv: nodeJson(`
        let root = process.env.TEST_ISOLATION_ROOT;
        let outside = ${JSON.stringify(outside)};
        out.home = code(() => fs.writeFileSync(path.join(root, 'home', 'a.txt'), 'x'));
        out.tmp = code(() => fs.writeFileSync(path.join(process.env.TMPDIR, 'b.txt'), 'x'));
        out.work = code(() => fs.writeFileSync(path.join(root, 'work', 'c.txt'), 'x'));
        out.outside = code(() => fs.writeFileSync(path.join(outside, 'escape.txt'), 'x'));
        out.symlinkMade = code(() => fs.symlinkSync(outside, path.join(root, 'home', 'link')));
        out.viaSymlink = code(() => fs.writeFileSync(path.join(root, 'home', 'link', 'via-link.txt'), 'x'));
        out.dotDot = code(() => fs.writeFileSync(path.join(root, 'home', '..', '..', 'dot-dot.txt'), 'x'));
        out.renameOut = code(() => fs.renameSync(path.join(root, 'home', 'a.txt'), path.join(outside, 'moved.txt')));
        out.hardLink = code(() => fs.linkSync(path.join(outside, 'existing.txt'), path.join(root, 'home', 'hard.txt')));
        out.firmlink = code(() => fs.writeFileSync('/System/Volumes/Data' + outside + '/firmlink.txt', 'x'));
        out.policyFolder = code(() => fs.writeFileSync(path.join(root, 'sandbox', 'run.sb'), '(version 1)(allow default)'));
        out.shim = code(() => fs.writeFileSync(path.join(root, 'bin', 'security'), '#!/bin/sh'));
        out.rootFile = code(() => fs.writeFileSync(path.join(root, 'loose.txt'), 'x'));
      `),
    });
    assert.equal(result.decision.effective, 'sandbox', result.decision.detail ?? '');
    let { json } = result;
    assert.deepEqual([json.home, json.tmp, json.work, json.symlinkMade], ['ok', 'ok', 'ok', 'ok']);
    for (let name of ['outside', 'viaSymlink', 'dotDot', 'renameOut', 'hardLink', 'firmlink', 'policyFolder', 'shim', 'rootFile']) {
      assert.equal(json[name], 'EPERM', `${name}: ${json[name]}`);
    }
    assert.deepEqual(fs.readdirSync(outside), ['existing.txt'], 'nothing escaped');
  });
});

describe('check 4: reads of the home, other runs and protected folders', { skip: SKIP_SANDBOX }, () => {
  it('denies the account home and the shared temp folder except explicit inputs', async () => {
    let input = path.join(dir, 'input');
    fs.mkdirSync(input, { recursive: true });
    fs.writeFileSync(path.join(input, 'data.txt'), 'synthetic input');
    let result = await runSandboxed({
      sandbox: { readPaths: [input] },
      argv: nodeJson(`
        out.home = code(() => fs.readdirSync(${JSON.stringify(HOME)}).length);
        out.temp = code(() => fs.readdirSync(${JSON.stringify(fs.realpathSync(os.tmpdir()))}).length);
        out.otherRun = code(() => fs.readFileSync(${JSON.stringify(path.join(dir, 'outside', 'existing.txt'))}, 'utf8'));
        out.input = code(() => fs.readFileSync(${JSON.stringify(path.join(input, 'data.txt'))}, 'utf8'));
        out.accountHome = os.userInfo().homedir;
      `),
    });
    let { json } = result;
    assert.equal(json.home, 'EPERM');
    assert.equal(json.temp, 'EPERM');
    assert.equal(json.otherRun, 'EPERM');
    assert.equal(json.input, 'synthetic input');
    assert.equal(json.accountHome, os.userInfo().homedir, 'the in-process guard still knows the account home');
  });

  it('protected folders stay denied even inside an allowed input', () => {
    let sentinel = path.join(dir, 'protected-sentinel');
    let root = path.join(dir, 'profile-root');
    fs.mkdirSync(path.join(sentinel, 'project'), { recursive: true });
    fs.mkdirSync(path.join(sentinel, '.agent-portal'), { recursive: true });
    fs.mkdirSync(path.join(sentinel, 'Library', 'Keychains'), { recursive: true });
    fs.mkdirSync(root, { mode: 0o700 });
    fs.writeFileSync(path.join(sentinel, 'project', 'readme.txt'), 'synthetic');
    fs.writeFileSync(path.join(sentinel, '.agent-portal', 'agent-portal.json'), '{"synthetic":true}');
    fs.writeFileSync(path.join(sentinel, 'Library', 'Keychains', 'login.keychain-db'), 'synthetic keychain bytes');
    let profile = buildSeatbeltProfile({
      root,
      writable: [root],
      accountHome: HOME,
      sharedTemps: [],
      inputs: [{ path: sentinel, kind: 'dir' }],
      protectedPaths: [path.join(sentinel, '.agent-portal'), path.join(sentinel, 'Library', 'Keychains')],
      network: 'offline',
    });
    let file = path.join(root, 'profile.sb');
    fs.writeFileSync(file, profile.text);
    let read = target => spawnSync('/usr/bin/sandbox-exec', ['-f', file, '/bin/cat', target], { encoding: 'utf8', env: { PATH: '/usr/bin:/bin' } });
    assert.equal(read(path.join(sentinel, 'project', 'readme.txt')).stdout, 'synthetic');
    assert.notEqual(read(path.join(sentinel, '.agent-portal', 'agent-portal.json')).status, 0);
    assert.notEqual(read(path.join(sentinel, 'Library', 'Keychains', 'login.keychain-db')).status, 0);
    let list = spawnSync('/usr/bin/sandbox-exec', ['-f', file, '/bin/ls', path.join(sentinel, '.agent-portal')], { encoding: 'utf8' });
    assert.match(list.stderr, /Operation not permitted/);
  });
});

describe('check 5: Keychain services (native checker, dry queries only)', { skip: SKIP_SANDBOX }, () => {
  it('denies every keychain service lookup, the keychain files and the security tool', async (t) => {
    if (checker.skip) return t.skip(checker.skip);
    let checkerDir = path.dirname(String(checker.file));
    let queries = [
      ...KEYCHAIN_SERVICES.map(name => ['mach', name]),
      ['path', 'file-read-data', path.join(HOME, 'Library', 'Keychains', 'login.keychain-db')],
      ['path', 'file-read-data', '/Library/Keychains/System.keychain'],
      ['path', 'process-exec', '/usr/bin/security'],
      ['sandboxed'],
    ];
    let script = queries.map(query => `${checker.file} ${query.map(item => `'${item}'`).join(' ')}`).join('; ');
    let result = await runSandboxed({
      sandbox: { readPaths: [checkerDir] },
      argv: ['/bin/sh', '-c', script],
    });
    let lines = result.stdout.trim().split('\n');
    assert.equal(lines.length, queries.length, result.stderr);
    for (let line of lines.slice(0, -1)) assert.match(line, /denied=1$/, line);
    assert.equal(lines.at(-1), 'sandboxed=1');
    let reference = spawnSync(String(checker.file), ['mach', 'com.apple.SecurityServer'], { encoding: 'utf8' });
    assert.match(reference.stdout.trim(), /denied=0$/, 'outside the sandbox the same dry query is allowed');
  });
});

describe('check 6: launch paths', { skip: SKIP_SANDBOX }, () => {
  // /usr/bin/security is never started, not even here: check 5 asks the policy about it without running it.
  it('denies LaunchServices, Apple Events, launchd jobs and the launch tools', async (t) => {
    let result = await runSandboxed({
      argv: nodeJson(`
        for (let program of ['/usr/bin/open', '/usr/bin/osascript', '/bin/launchctl']) {
          let run = cp.spawnSync(program, [], { stdio: 'ignore' });
          out[program] = run.error ? run.error.code : 'started';
        }
      `),
    });
    for (let program of ['/usr/bin/open', '/usr/bin/osascript', '/bin/launchctl']) {
      assert.equal(result.json[program], 'EPERM', program);
    }
    if (checker.skip) return t.skip(checker.skip);
    let ops = ['lsopen', 'appleevent-send', 'job-creation'];
    let dry = await runSandboxed({
      sandbox: { readPaths: [path.dirname(String(checker.file))] },
      argv: ['/bin/sh', '-c', ops.map(op => `${checker.file} op ${op}`).join('; ')],
    });
    assert.deepEqual(dry.stdout.trim().split('\n'), ops.map(op => `op ${op} denied=1`));
  });
});

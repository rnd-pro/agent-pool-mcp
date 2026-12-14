// Isolation modes of operations: the required mode (profile, test minimum, real CLI end-to-end, risky,
// request), fail-closed admission before launch (Sandbox unavailable, ambiguous paths, real profiles, a child
// that could reach the login Keychain), the isolated root an `op run` gives a test command, and the refusal
// record Runtime Control shows. Every command is a node one-liner that writes a marker file of this test; a
// refused operation must leave no marker. Host metrics are injected.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { admitIsolation, availableModes, requiredMode } from '../src/isolation/isolation-modes.js';
import { unavailableBackend } from '../src/isolation/sandbox/sandbox-backend.js';
import { isFixtureProgram } from '../src/isolation/path-guard.js';
import { writeKeychainShim } from '../src/isolation/keychain-guard.js';
import { injectedSignals } from '../src/operations/host-signals.js';
import { OperationLedger } from '../src/operations/operation-ledger.js';
import { EXIT_REFUSED, runOperation } from '../src/operations/operation-runner.js';
import { hostResourcesErrors, resolveHostResourcesPolicy } from '../src/operations/profiles.js';
import { HARNESS_PATH_VARIABLES, HARNESS_PROFILES } from '../src/runtime/harness-isolation.js';
import { SlotLedger } from '../src/runner/slot-ledger.js';

const NODE = process.execPath;
// A host without an OS sandbox backend (Linux today, or the backend switched off).
const NO_BACKEND = unavailableBackend('platform-unsupported', 'No OS sandbox backend for this platform yet.');
const SIGNALS = injectedSignals({
  cpuCount: 14,
  load1m: 0,
  totalMb: 24576,
  availableMb: 20000,
  pressureLevel: 1,
  swapTotalMb: 7168,
  swapUsedMb: 100,
  gpuUtilizationPct: 0,
  diskFreeMb: 100_000,
});

let dir;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'isolation-modes-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function makeOperations(profiles = {}) {
  let policy = resolveHostResourcesPolicy({
    rampMs: 0,
    heartbeatMs: 500,
    profiles,
  });
  return new OperationLedger({
    ledger: new SlotLedger({ dir: path.join(dir, 'ledger') }),
    readSignals: () => SIGNALS,
    readPolicy: () => policy,
  });
}

// Writes the child's HOME and isolation variables to a marker file, so a test sees what the command got.
function markerCommand(marker) {
  return [NODE, '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, JSON.stringify({ home: process.env.HOME, root: process.env.TEST_ISOLATION_ROOT || null, path0: (process.env.PATH || '').split(':')[0] }))`];
}

// The environment of a caller outside any isolated run: no markers, HOME outside the account home.
function plainEnv() {
  let home = path.join(dir, 'plain-home');
  fs.mkdirSync(home, { recursive: true });
  return {
    PATH: process.env.PATH,
    HOME: home,
  };
}

describe('required isolation mode', () => {
  it('takes the strictest of profile, test minimum, real CLI end-to-end, risky and request', () => {
    assert.deepEqual(requiredMode({ configured: 'standard' }), { mode: 'standard', why: [] });
    assert.deepEqual(requiredMode({ configured: 'standard', test: true }), { mode: 'isolated', why: ['test'] });
    assert.equal(requiredMode({ test: true, externalCli: true }).mode, 'sandbox');
    assert.equal(requiredMode({ externalCli: true }).mode, 'standard', 'a real CLI outside a test is ordinary work');
    assert.equal(requiredMode({ risky: true }).mode, 'sandbox');
    assert.equal(requiredMode({ configured: 'sandbox', requested: 'standard' }).mode, 'sandbox', 'a request never lowers the mode');
    assert.equal(requiredMode({ configured: 'standard', requested: 'isolated' }).mode, 'isolated');
  });

  it('profiles carry a mode and a test flag; tests are Isolated and cli-e2e is Sandbox by default', () => {
    let policy = resolveHostResourcesPolicy({ profiles: { build: { isolation: 'isolated' } } });
    assert.equal(policy.profiles['heavy-test'].isolation, 'isolated');
    assert.equal(policy.profiles['heavy-test'].test, true);
    assert.equal(policy.profiles['cli-e2e'].isolation, 'sandbox');
    assert.equal(policy.profiles.build.isolation, 'isolated');
    assert.deepEqual(hostResourcesErrors({ profiles: { build: { isolation: 'vm', test: 'yes' } } }), [
      'profiles.build.isolation: must be one of standard, isolated, sandbox',
      'profiles.build.test: must be true or false',
    ]);
  });
});

describe('isolation admission before launch', () => {
  let admit = (required, childEnv, extra = {}) => admitIsolation({
    required,
    childEnv,
    profiles: [...HARNESS_PROFILES],
    pathVariables: [...HARNESS_PATH_VARIABLES],
    ...extra,
  });

  it('refuses Sandbox while no OS sandbox backend exists', () => {
    let decision = admit({ mode: 'sandbox', why: ['risky'] }, process.env, { modes: availableModes({ backend: NO_BACKEND }) });
    assert.equal(decision.blocked, 'sandbox_unavailable');
    assert.equal(decision.effective, null);
    assert.equal(decision.required, 'sandbox');
  });

  it('probes the sandbox backend only for a run that requires Sandbox', () => {
    let probes = 0;
    let backend = {
      ...NO_BACKEND,
      probe: () => {
        probes += 1;
        return NO_BACKEND.probe();
      },
    };
    let modes = availableModes({ backend });
    assert.equal(admit({ mode: 'standard', why: [] }, process.env, { modes }).blocked, null);
    assert.equal(probes, 0);
    assert.equal(admit({ mode: 'sandbox', why: ['risky'] }, process.env, { modes }).blocked, 'sandbox_unavailable');
    assert.equal(modes.sandbox.reason.includes('platform-unsupported'), true);
    assert.equal(probes, 1);
  });

  it('refuses ambiguous paths, a real-profile HOME and a child without the Keychain shim', () => {
    let root = fs.realpathSync(dir);
    let home = path.join(root, 'home');
    let base = {
      PATH: `${writeKeychainShim(root)}:${process.env.PATH}`,
      HOME: home,
      TEST_ISOLATION_ROOT: root,
      TEST_ISOLATION_MARKER: '1',
    };
    assert.equal(admit({ mode: 'isolated', why: ['test'] }, base).effective, 'isolated');
    assert.equal(admit({ mode: 'isolated', why: ['test'] }, { ...base, PORTAL_STATE_DIR: 'state' }).blocked, 'ambiguous_path');
    assert.equal(admit({ mode: 'isolated', why: ['test'] }, { ...base, AGENT_POOL_LEDGER_DIR: '~/ledger' }).blocked, 'ambiguous_path');
    let realProfile = path.join(os.userInfo().homedir, '.agent-portal');
    assert.equal(admit({ mode: 'isolated', why: ['test'] }, { ...base, PORTAL_STATE_DIR: realProfile }).blocked, 'real_profile');
    assert.equal(admit({ mode: 'isolated', why: ['test'] }, { ...base, PATH: '/usr/bin:/bin' }).blocked, 'login_keychain');
  });

  it('a fixture CLI in the system temp folder is not a real external CLI', () => {
    let stub = path.join(dir, 'stub-cli');
    fs.writeFileSync(stub, '#!/bin/sh\nexit 0\n', { mode: 0o700 });
    assert.equal(isFixtureProgram(stub), true);
    assert.equal(isFixtureProgram('/bin/sh'), false);
  });
});

describe('op run isolation', () => {
  it('refuses a Sandbox operation before launch and records the refusal with its reason', async () => {
    let operations = makeOperations();
    let marker = path.join(dir, 'ran.json');
    let events = [];
    let result = await runOperation({
      argv: markerCommand(marker),
      profile: 'cli-e2e',
      label: 'real CLI end-to-end',
      stdio: 'ignore',
      operations,
      sandboxBackend: NO_BACKEND,
      onEvent: event => events.push(event.type),
    });
    assert.equal(result.exitReason, 'refused_isolation');
    assert.equal(result.exitCode, EXIT_REFUSED);
    assert.equal(result.isolation.blocked, 'sandbox_unavailable');
    assert.equal(fs.existsSync(marker), false, 'the command never started');
    assert.deepEqual(events, ['refused'], 'no lease was requested');
    assert.deepEqual(Object.keys(operations.read().operations), []);
    let [entry] = operations.history();
    assert.equal(entry.exitReason, 'refused_isolation');
    assert.equal(entry.isolation.required, 'sandbox');
    assert.equal(entry.isolation.effective, null);
    assert.match(entry.isolation.detail, /sandbox/i);
  });

  it('refuses a risky operation of an ordinary profile', async () => {
    let marker = path.join(dir, 'ran.json');
    let result = await runOperation({
      argv: markerCommand(marker),
      profile: 'build',
      isolation: { risky: true },
      stdio: 'ignore',
      operations: makeOperations(),
      sandboxBackend: NO_BACKEND,
    });
    assert.equal(result.isolation.blocked, 'sandbox_unavailable');
    assert.deepEqual(result.isolation.why, ['risky']);
    assert.equal(fs.existsSync(marker), false);
  });

  it('gives a test command started outside any isolated run its own isolated root, removed afterwards', async () => {
    let operations = makeOperations();
    let marker = path.join(dir, 'ran.json');
    let leaseIsolation = null;
    let result = await runOperation({
      argv: markerCommand(marker),
      env: plainEnv(),
      profile: 'light-test',
      stdio: 'ignore',
      operations,
      onEvent: (event) => {
        if (event.type === 'granted') leaseIsolation = operations.read().operations[event.leaseId]?.isolation ?? null;
      },
    });
    assert.equal(result.exitReason, 'success');
    assert.equal(result.isolation.required, 'isolated');
    assert.equal(result.isolation.effective, 'isolated');
    assert.equal(leaseIsolation?.effective, 'isolated', 'the lease shows the mode while it runs');
    let seen = JSON.parse(fs.readFileSync(marker, 'utf8'));
    assert.ok(seen.root, 'the child runs in an isolation root');
    assert.equal(seen.home, path.join(seen.root, 'home'));
    assert.equal(seen.path0, path.join(seen.root, 'bin'), 'the refusing security shim is first on PATH');
    assert.equal(fs.existsSync(seen.root), false, 'the root is removed after the last consumer');
    assert.equal(operations.history().at(-1).isolation.effective, 'isolated');
  });

  it('runs an ordinary operation outside isolated runs in Standard mode, unchanged', async () => {
    let marker = path.join(dir, 'ran.json');
    let env = plainEnv();
    let result = await runOperation({
      argv: markerCommand(marker),
      env,
      profile: 'build',
      stdio: 'ignore',
      operations: makeOperations(),
    });
    assert.equal(result.isolation.effective, 'standard');
    assert.equal(JSON.parse(fs.readFileSync(marker, 'utf8')).home, env.HOME);
  });
});

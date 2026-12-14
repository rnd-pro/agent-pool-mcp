import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';

import {
  getGlobalConfigPath,
  getPortalConfigPath,
  getPortalStatePath,
  getProjectStateDir,
} from '../src/runtime/paths.js';
import { SlotLedger, _resetSlotLedger, getSlotLedger } from '../src/runner/slot-ledger.js';

const ENV_KEYS = [
  'AGENT_PORTAL_CONFIG_DIR',
  'PORTAL_STATE_DIR',
  'PORTAL_CONFIG_PATH',
  'AGENT_POOL_LEDGER_DIR',
];

describe('portal settings and state paths', () => {
  let saved;

  beforeEach(() => {
    saved = Object.fromEntries(ENV_KEYS.map(key => [key, process.env[key]]));
    for (let key of ENV_KEYS) delete process.env[key];
    _resetSlotLedger();
  });

  afterEach(() => {
    for (let key of ENV_KEYS) {
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
    }
    _resetSlotLedger();
  });

  it('keeps settings and state together in ~/.agent-portal by default', () => {
    let shared = path.join(os.homedir(), '.agent-portal');

    assert.equal(getPortalConfigPath(), path.join(shared, 'agent-portal.json'));
    assert.equal(getGlobalConfigPath('resource-groups.json'), path.join(shared, 'resource-groups.json'));
    assert.equal(getPortalStatePath('rate-limit-cooldown.json'), path.join(shared, 'rate-limit-cooldown.json'));
  });

  it('moves only the state with PORTAL_STATE_DIR', () => {
    let shared = path.join(os.homedir(), '.agent-portal');
    let stateDir = path.join(os.tmpdir(), 'app-portal-state');
    process.env.PORTAL_STATE_DIR = stateDir;

    assert.equal(getPortalConfigPath(), path.join(shared, 'agent-portal.json'));
    assert.equal(getGlobalConfigPath('resource-groups.json'), path.join(shared, 'resource-groups.json'));
    assert.equal(getPortalStatePath('resource-group-states.json'), path.join(stateDir, 'resource-group-states.json'));
    assert.ok(getProjectStateDir('/work/demo').startsWith(path.join(stateDir, 'projects', 'demo-')));
    assert.equal(getSlotLedger()._dir, path.join(stateDir, 'agent-pool-ledger'));
  });

  it('keeps AGENT_PORTAL_CONFIG_DIR as the home of both when no state dir is set', () => {
    let configDir = path.join(os.tmpdir(), 'portal-config-home');
    process.env.AGENT_PORTAL_CONFIG_DIR = configDir;

    assert.equal(getPortalConfigPath(), path.join(configDir, 'agent-portal.json'));
    assert.equal(getPortalStatePath('x'), path.join(configDir, 'x'));
    assert.equal(new SlotLedger({ dir: getPortalStatePath('agent-pool-ledger') })._dir, path.join(configDir, 'agent-pool-ledger'));
  });

  it('honours an explicit settings file and ledger dir', () => {
    process.env.PORTAL_CONFIG_PATH = '/etc/portal/custom.json';
    process.env.AGENT_POOL_LEDGER_DIR = '/var/ledger';

    assert.equal(getPortalConfigPath(), '/etc/portal/custom.json');
    assert.equal(getSlotLedger()._dir, '/var/ledger');
  });

  it('runs every test against a temporary home, never the real ~/.agent-portal', () => {
    let realHome = path.join(os.userInfo().homedir, '.agent-portal');
    assert.notEqual(os.homedir(), os.userInfo().homedir);
    assert.ok(!getPortalStatePath().startsWith(realHome));

    process.env.PORTAL_STATE_DIR = realHome;
    assert.throws(() => getPortalStatePath('projects'), { code: 'real-profile' });
    delete process.env.PORTAL_STATE_DIR;
    process.env.PORTAL_CONFIG_PATH = path.join(realHome, 'agent-portal.json');
    assert.throws(() => getPortalConfigPath(), { code: 'real-profile' });
  });
});

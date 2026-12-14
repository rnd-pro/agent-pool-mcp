// Damaged state files are refused, never read as empty and never written over: the slot ledger (agent slots,
// operation leases and the test environment registry share it), the operation history, group rotation states,
// task secrets and provider availability. Each case writes invalid JSON, runs the writer that used to start
// from an empty state, and checks the error and that the file is byte-identical afterwards.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { CorruptStateError, readStateJson } from '../src/isolation/state-file.js';
import { HISTORY_FILE, appendHistory, readLedgerFile } from '../src/operations/operation-records.js';
import { SlotLedger } from '../src/runner/slot-ledger.js';
import { TaskSecretStore } from '../src/runner/task-secret-store.js';
import { readProviderAvailability, recordProviderObservation } from '../src/runner/provider-availability.js';

const DAMAGED = '{"slots": {"a": {"pid": 1}'; // a truncated write

let dir;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'corrupt-state-'));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function damaged(name, content = DAMAGED) {
  let file = path.join(dir, name);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

function assertUnchanged(file, content = DAMAGED) {
  assert.equal(fs.readFileSync(file, 'utf8'), content);
}

describe('corrupt state files', () => {
  it('readStateJson: missing is empty, invalid JSON or shape throws', () => {
    assert.deepEqual(readStateJson(path.join(dir, 'missing.json'), { empty: () => ({ fresh: true }) }), { fresh: true });
    let file = damaged('state.json');
    assert.throws(() => readStateJson(file, { empty: () => ({}) }), CorruptStateError);
    let wrongShape = damaged('list.json', '[1, 2]');
    assert.throws(() => readStateJson(wrongShape, { empty: () => ({}), valid: data => !Array.isArray(data) }), { code: 'corrupt-state' });
  });

  it('the slot ledger refuses a damaged file in every transaction and keeps it', async () => {
    let file = damaged('ledger/slots.json');
    let ledger = new SlotLedger({ dir: path.join(dir, 'ledger') });
    await assert.rejects(ledger.transaction((data) => {
      data.slots.fresh = { status: 'running' };
    }), { code: 'corrupt-state' });
    assert.throws(() => ledger.activeCountSync(null), { code: 'corrupt-state' });
    assertUnchanged(file);
    assert.throws(() => readLedgerFile(path.join(dir, 'ledger')), { code: 'corrupt-state' });
  });

  it('a ledger file without the slots map is refused, not reset', async () => {
    let content = '{"operations": {}}';
    let file = damaged('shape/slots.json', content);
    let ledger = new SlotLedger({ dir: path.join(dir, 'shape') });
    await assert.rejects(ledger.transaction(() => {}), { code: 'corrupt-state' });
    assertUnchanged(file, content);
  });

  it('the operation history is not replaced by the next entries', () => {
    let file = damaged(`history/${HISTORY_FILE}`);
    assert.throws(() => appendHistory(path.join(dir, 'history'), [{ leaseId: 'op-1' }], 10), { code: 'corrupt-state' });
    assertUnchanged(file);
  });

  it('task secrets are not erased by the next mint', () => {
    let file = damaged('secrets/task-secrets.json');
    let store = new TaskSecretStore({ dir: path.join(dir, 'secrets') });
    assert.throws(() => store.mint({ taskId: 'T-1' }), { code: 'corrupt-state' });
    assertUnchanged(file);
  });

  it('provider availability skips its advisory record and refuses the read', () => {
    let file = damaged('availability.json');
    let env = { AGENT_POOL_AVAILABILITY_FILE: file };
    recordProviderObservation('claude', { apiKeySource: 'none' }, { env });
    assertUnchanged(file);
    assert.throws(() => readProviderAvailability('claude', env), { code: 'corrupt-state' });
  });
});

describe('corrupt group states', () => {
  let saved = {};

  beforeEach(() => {
    saved = {
      AGENT_PORTAL_CONFIG_DIR: process.env.AGENT_PORTAL_CONFIG_DIR,
      PORTAL_STATE_DIR: process.env.PORTAL_STATE_DIR,
    };
    process.env.AGENT_PORTAL_CONFIG_DIR = path.join(dir, 'config');
    process.env.PORTAL_STATE_DIR = path.join(dir, 'state');
  });

  afterEach(() => {
    for (let [name, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  });

  it('a rotation does not start from an empty state over a damaged file', async () => {
    let { createGroup, getGroupNextProfile } = await import('../src/tools/groups.js');
    createGroup(dir, {
      name: 'pair',
      profiles: [
        {
          provider: 'claude',
        },
        {
          provider: 'claude',
          model: 'second',
        },
      ],
      rotation_mode: 'round_robin',
    });
    let file = damaged('state/resource-group-states.json');
    assert.throws(() => getGroupNextProfile(dir, 'pair'), { code: 'corrupt-state' });
    assertUnchanged(file);
  });
  it('the Portal settings are refused, not read as empty settings', async () => {
    let { readPortalConfig } = await import('../src/runtime/paths.js');
    let file = damaged('portal/agent-portal.json', '{"agentPortal": {"hostResources": ');
    let env = {
      ...process.env,
      PORTAL_CONFIG_PATH: file,
    };
    assert.throws(() => readPortalConfig(env), { code: 'corrupt-state' });
    let { readHostResourcesPolicy } = await import('../src/operations/profiles.js');
    assert.throws(() => readHostResourcesPolicy(env), { code: 'corrupt-state' }, 'no built-in profiles in place of the saved ones');
    assertUnchanged(file, '{"agentPortal": {"hostResources": ');
    assert.deepEqual(readPortalConfig({
      ...process.env,
      PORTAL_CONFIG_PATH: path.join(dir, 'portal', 'missing.json'),
    }), {});
  });

  it('the test environment registry refuses a damaged ledger instead of listing nothing', async () => {
    let { TestEnvironmentRegistry } = await import('../src/isolation/test-env-registry.js');
    let file = damaged('registry/slots.json');
    let registry = new TestEnvironmentRegistry({
      profiles: [],
      dir: path.dirname(file),
    });
    assert.throws(() => registry.list(), { code: 'corrupt-state' });
    assertUnchanged(file);
  });

  it('schedules are refused instead of reading as none, and a change writes nothing', async () => {
    let { readSchedules, removeSchedule } = await import('../src/scheduler/scheduler.js');
    let { getProjectStatePath } = await import('../src/runtime/paths.js');
    let file = getProjectStatePath(dir, 'schedule.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '[{"id": "nightly", "cron": "0 3 * * *"}');
    assert.throws(() => readSchedules(dir), { code: 'corrupt-state' });
    assert.throws(() => removeSchedule(dir, 'other'), { code: 'corrupt-state' });
    assert.equal(fs.readFileSync(file, 'utf8'), '[{"id": "nightly", "cron": "0 3 * * *"}');
  });
});

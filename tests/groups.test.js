import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { getSlotLedger } from '../src/runner/slot-ledger.js';

// These tests exercise providers that are disabled by default (src/runner/provider-policy.js).
process.env.AGENT_POOL_PROVIDERS = 'claude,codex,antigravity,opencode,kimi';

const TEST_CWD = path.join(os.tmpdir(), `agent-pool-groups-test-${Date.now()}`);
const TEST_HOME = path.join(TEST_CWD, 'portal-home');

describe('groups.js', () => {
  let createGroup, listGroups, getGroup, deleteGroup, getGroupNextProfile;
  let createTask, completeTask;
  let callTool;
  let previousConfigDir;
  let previousPoolDepth;

  before(async () => {
    previousConfigDir = process.env.AGENT_PORTAL_CONFIG_DIR;
    previousPoolDepth = process.env.AGENT_POOL_DEPTH;
    process.env.AGENT_PORTAL_CONFIG_DIR = TEST_HOME;
    process.env.AGENT_POOL_DEPTH = '0';

    const mod = await import('../src/tools/groups.js');
    createGroup = mod.createGroup;
    listGroups = mod.listGroups;
    getGroup = mod.getGroup;
    deleteGroup = mod.deleteGroup;
    getGroupNextProfile = mod.getGroupNextProfile;

    let serverMod = await import('../src/server.js');
    let resultsMod = await import('../src/tools/results.js');
    createTask = resultsMod.createTask;
    completeTask = resultsMod.completeTask;
    resultsMod.setNotifyCallback(null);

    let server = serverMod.createServer();
    let handler = server._requestHandlers.get('tools/call');
    assert.equal(typeof handler, 'function');
    resultsMod.setNotifyCallback(null);
    callTool = (name, args) => handler({
      method: 'tools/call',
      params: { name, arguments: args },
    }, {});

    if (!fs.existsSync(TEST_CWD)) {
      fs.mkdirSync(TEST_CWD, { recursive: true });
    }
  });

  after(() => {
    if (previousConfigDir === undefined) {
      delete process.env.AGENT_PORTAL_CONFIG_DIR;
    } else {
      process.env.AGENT_PORTAL_CONFIG_DIR = previousConfigDir;
    }
    if (previousPoolDepth === undefined) {
      delete process.env.AGENT_POOL_DEPTH;
    } else {
      process.env.AGENT_POOL_DEPTH = previousPoolDepth;
    }
    if (fs.existsSync(TEST_CWD)) {
      fs.rmSync(TEST_CWD, { recursive: true, force: true });
    }
  });

  it('round-trips role effort, the subagent column and assignment ownership across clone and rename', async () => {
    let { assignCloudAgent, copyGroup, resolveGroupRole } = await import('../src/tools/groups.js');
    createGroup(TEST_CWD, {
      name: 'role-source',
      provider: 'codex',
      model: 'fixture',
      reasoningEffort: 'high',
      roles: { execute: { provider: 'codex', model: 'fixture', reasoningEffort: 'low' } },
    });
    assignCloudAgent(TEST_CWD, 'worker', 'role-source', 'subagent');
    copyGroup(TEST_CWD, 'role-source', 'role-copy');
    assert.equal(getGroup(TEST_CWD, 'role-copy').__agentColumns, undefined);
    assert.throws(() => copyGroup(TEST_CWD, 'role-source', 'role-copy'), /exists/);
    copyGroup(TEST_CWD, 'role-source', 'role-renamed', true);
    let group = getGroup(TEST_CWD, 'role-renamed');
    assert.equal(group.__agentColumns.worker, 'subagent');
    assert.equal(resolveGroupRole(group, 'execute').reasoningEffort, 'low');
    assert.equal(resolveGroupRole(group, 'audit').reasoningEffort, 'high');
    deleteGroup(TEST_CWD, 'role-renamed');
    deleteGroup(TEST_CWD, 'role-copy');
  });

  it('createGroup creates a group with rotation settings', () => {
    const res = createGroup(TEST_CWD, {
      name: 'test-group',
      rotation_mode: 'round_robin',
      profiles: [
        { provider: 'codex', model: 'modelA' },
        { provider: 'codex', model: 'modelB' },
        { provider: 'codex', model: 'modelC' },
      ],
      approval_mode: 'auto_edit',
      timeout: 450,
      allowed_tools: ['Bash(node --check *)'],
    });

    assert.strictEqual(res.name, 'test-group');
    assert.strictEqual(res.created, true);

    const group = getGroup(TEST_CWD, 'test-group');
    assert.strictEqual(group.rotation_mode, 'round_robin');
    assert.deepStrictEqual(group.profiles, [
      { provider: 'codex', model: 'modelA' },
      { provider: 'codex', model: 'modelB' },
      { provider: 'codex', model: 'modelC' },
    ]);
    assert.equal('fallback_profiles' in group, false);
    assert.strictEqual(group.approval_mode, 'auto_edit');
    assert.strictEqual(group.timeout, 450);
    assert.deepStrictEqual(group.allowed_tools, ['Bash(node --check *)']);
  });

  it('getGroupNextProfile with error_fallback always returns the first ordered profile', () => {
    createGroup(TEST_CWD, {
      name: 'error-group',
      rotation_mode: 'error_fallback',
      profiles: [
        { provider: 'claude', model: 'primary' },
        { provider: 'claude', model: 'secondary' },
      ],
    });

    assert.deepStrictEqual(getGroupNextProfile(TEST_CWD, 'error-group'), {
      provider: 'claude',
      model: 'primary',
      profile: { provider: 'claude', model: 'primary' },
    });
    assert.deepStrictEqual(getGroupNextProfile(TEST_CWD, 'error-group'), {
      provider: 'claude',
      model: 'primary',
      profile: { provider: 'claude', model: 'primary' },
    });
  });

  it('getGroupNextProfile with round_robin rotates cyclically and persists', () => {
    assert.strictEqual(getGroupNextProfile(TEST_CWD, 'test-group').model, 'modelA');
    assert.strictEqual(getGroupNextProfile(TEST_CWD, 'test-group').model, 'modelB');
    assert.strictEqual(getGroupNextProfile(TEST_CWD, 'test-group').model, 'modelC');
    assert.strictEqual(getGroupNextProfile(TEST_CWD, 'test-group').model, 'modelA');

    // Check persistence in file
    const stateFile = path.join(TEST_HOME, 'resource-group-states.json');
    assert.ok(fs.existsSync(stateFile));
    const state = JSON.parse(fs.readFileSync(stateFile, 'utf-8'));
    assert.strictEqual(state['test-group'].currentIndex, 1);
  });

  it('getGroupNextProfile resolves provider/model profiles', () => {
    createGroup(TEST_CWD, {
      name: 'profile-group',
      rotation_mode: 'round_robin',
      profiles: [
        { provider: 'codex', model: 'gpt-5.5', reasoningEffort: 'xhigh' },
        { provider: 'opencode', model: 'openrouter/test-model' },
      ],
    });

    assert.deepStrictEqual(getGroupNextProfile(TEST_CWD, 'profile-group'), {
      provider: 'codex',
      model: 'gpt-5.5',
      profile: { provider: 'codex', model: 'gpt-5.5', reasoningEffort: 'xhigh' },
    });
    assert.deepStrictEqual(getGroupNextProfile(TEST_CWD, 'profile-group'), {
      provider: 'opencode',
      model: 'openrouter/test-model',
      profile: { provider: 'opencode', model: 'openrouter/test-model' },
    });
  });

  it('listGroups and getGroup basic CRUD', () => {
    const list = listGroups(TEST_CWD);
    assert.strictEqual(list.length, 3); // test-group, error-group, profile-group
    
    assert.ok(list.find(g => g.name === 'test-group'));
  });

  it('listGroups returns fields needed for error-reporting summary', () => {
    let list = listGroups(TEST_CWD);
    for (let g of list) {
      assert.strictEqual(typeof g.name, 'string', 'group must expose name');
      assert.ok(g.name.length > 0, 'group name must be non-empty');
      assert.ok('provider' in g, 'group must expose provider field');
      assert.ok('model' in g, 'group must expose model field');
    }
  });

  it('delegate_task missing resource_group reports defined alternatives', async () => {
    createGroup(TEST_CWD, {
      name: 'report-available',
      provider: 'mock',
      model: 'stable',
    });

    let response = await callTool('delegate_task', {
      cwd: TEST_CWD,
      provider: 'mock',
      resource_group: 'missing-report-group',
      prompt: 'probe missing resource group',
    });
    let text = response.content[0].text;

    assert.equal(response.isError, true);
    assert.match(text, /Resource group `missing-report-group` not found/);
    assert.match(text, /Available resource groups/);
    assert.match(text, /`report-available` \(provider: mock, model: stable\)/);
    assert.doesNotMatch(text, /  - `missing-report-group`/);
    assert.doesNotMatch(text, /Use `list_groups`/);
  });

  it('delegate_task on a saturated resource_group waits and reports only groups with capacity', async () => {
    createGroup(TEST_CWD, {
      name: 'saturated-primary',
      provider: 'mock',
      max_agents: 1,
    });
    createGroup(TEST_CWD, {
      name: 'saturated-secondary',
      provider: 'mock',
      max_agents: 1,
    });
    createGroup(TEST_CWD, {
      name: 'capacity-fallback',
      provider: 'mock',
      max_agents: 2,
      profiles: [
        { provider: 'mock', model: 'fallback-primary' },
        { provider: 'mock', model: 'fallback-secondary' },
      ],
    });

    let waitingTaskId = null;
    // Saturate via the slot ledger — the single capacity authority.
    await getSlotLedger().acquire({ admissionId: 'sat-primary', groupKey: 'saturated-primary', limit: 1 });
    await getSlotLedger().acquire({ admissionId: 'sat-secondary', groupKey: 'saturated-secondary', limit: 1 });

    try {
      let response = await callTool('delegate_task', {
        cwd: TEST_CWD,
        provider: 'mock',
        resource_group: 'saturated-primary',
        prompt: 'probe saturated resource group',
      });
      let text = response.content[0].text;
      waitingTaskId = response.structuredContent.taskId;

      assert.equal(response.isError, undefined);
      assert.match(text, /Waiting for capacity, starts automatically/);
      assert.match(
        text,
        /Resource group `saturated-primary` is at capacity \(1\/1 active tasks\)/,
      );
      assert.match(text, /Available resource groups/);
      assert.match(text, /`capacity-fallback`/);
      assert.match(text, /fallback: mock\/fallback-primary -> mock\/fallback-secondary/);
      assert.match(text, /capacity: 0\/2/);
      assert.doesNotMatch(text, /`saturated-secondary`/);
    } finally {
      if (waitingTaskId) await callTool('cancel_task', { task_id: waitingTaskId });
      await getSlotLedger().release({ admissionId: 'sat-primary' });
      await getSlotLedger().release({ admissionId: 'sat-secondary' });
    }
  });

  it('getGroup returns null for non-existent group', () => {
    let g = getGroup(TEST_CWD, 'nonexistent-group');
    assert.strictEqual(g, null);
  });

  it('getGroupNextProfile returns null provider/model for missing group', () => {
    let profile = getGroupNextProfile(TEST_CWD, 'nonexistent-group');
    assert.deepStrictEqual(profile, { provider: null, model: null, profile: null });
  });

  it('deleteGroup removes the group', () => {
    const deleted = deleteGroup(TEST_CWD, 'error-group');
    assert.strictEqual(deleted, true);
    
    const group = getGroup(TEST_CWD, 'error-group');
    assert.strictEqual(group, null);
    
    const list = listGroups(TEST_CWD);
    assert.equal(list.some(g => g.name === 'error-group'), false);
    assert.ok(list.find(g => g.name === 'test-group'));
    assert.ok(list.find(g => g.name === 'profile-group'));
  });

  it('keeps a groups file that does not parse instead of replacing it with an empty set', () => {
    let file = path.join(TEST_HOME, 'resource-groups.json');
    let saved = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, '{"test-group": {');
    assert.throws(() => listGroups(TEST_CWD), { code: 'invalid-file' });
    assert.throws(() => createGroup(TEST_CWD, {
      name: 'late-group',
      profiles: ['claude'],
    }), { code: 'invalid-file' });
    assert.equal(fs.readFileSync(file, 'utf8'), '{"test-group": {');
    fs.writeFileSync(file, saved);
  });
  it('DEFAULT_GROUP_ROLES includes subagent and custom role keys still load', async () => {
    const { DEFAULT_GROUP_ROLES } = await import('../src/tools/groups.js');
    assert.ok(DEFAULT_GROUP_ROLES.includes('subagent'));

    createGroup(TEST_CWD, {
      name: 'role-keys-group',
      roles: { Reviewer: { provider: 'codex', model: 'gpt-5.5' } },
    });
    const group = getGroup(TEST_CWD, 'role-keys-group');
    assert.deepStrictEqual(Object.keys(group.roles), ['reviewer']);
    assert.equal(group.roles.reviewer.provider, 'codex');
  });

  it('BUILTIN_GROUP_IDS is frozen and names no saved group or model', async () => {
    const { BUILTIN_GROUP_IDS } = await import('../src/tools/groups.js');
    assert.ok(Object.isFrozen(BUILTIN_GROUP_IDS));
    assert.deepStrictEqual([...BUILTIN_GROUP_IDS], ['free-pool', 'economy', 'balanced', 'performance', 'maximum']);
    for (const id of BUILTIN_GROUP_IDS) {
      assert.equal(getGroup(TEST_CWD, id), null);
      assert.equal(listGroups(TEST_CWD).some(g => g.name === id), false);
    }
  });

  it('createGroup refuses a new name that is not kebab-case and saves nothing', async () => {
    const { BUILTIN_GROUP_IDS } = await import('../src/tools/groups.js');
    for (const name of ['Bad_Name', 'My Team', 'team--x', '-team', 'team-', undefined]) {
      assert.throws(() => createGroup(TEST_CWD, { name, profiles: [] }), /Invalid group name/);
      assert.equal(getGroup(TEST_CWD, String(name)), null);
    }
    assert.ok(BUILTIN_GROUP_IDS.every(id => /^[a-z0-9]+(-[a-z0-9]+)*$/.test(id)));
  });

  it('createGroup still updates an existing saved group whose name is not kebab-case', () => {
    let file = path.join(TEST_HOME, 'resource-groups.json');
    let saved = fs.readFileSync(file, 'utf8');
    let groups = JSON.parse(saved);
    groups['Legacy_Group'] = { provider: 'codex', model: 'gpt-5.5', profiles: [], created_at: '2026-01-01T00:00:00.000Z' };
    fs.writeFileSync(file, JSON.stringify(groups));

    try {
      const res = createGroup(TEST_CWD, { name: 'Legacy_Group', provider: 'claude', profiles: [] });
      assert.deepStrictEqual(res, { name: 'Legacy_Group', created: false });
      assert.equal(getGroup(TEST_CWD, 'Legacy_Group').provider, 'claude');
    } finally {
      fs.writeFileSync(file, saved);
    }
  });

  it('binds an execute run by its agent, then its column, then its stage', async () => {
    let { groupRoleKey } = await import('../src/tools/groups.js');
    let binding = { profiles: [{ provider: 'codex', model: 'fixture' }] };
    let group = { roles: { execute: binding, audit: binding, review: binding, 'ui-designer': binding } };
    assert.equal(groupRoleKey(group, 'review', 'execute', 'ui-designer'), 'ui-designer');
    assert.equal(groupRoleKey(group, 'review', 'execute', 'qa-engineer'), 'review');
    assert.equal(groupRoleKey(group, 'in-progress', 'execute', 'qa-engineer'), 'execute');
    assert.equal(groupRoleKey(group, 'review', 'audit', 'ui-designer'), 'review', 'only the execute stage');
    assert.equal(groupRoleKey(group, 'review', 'execute'), 'review');
    assert.equal(groupRoleKey(null, 'review', 'execute', 'ui-designer'), 'execute');
  });

  it('refuses a cleared Portal column before any fallback to the generic group model', async () => {
    createGroup(TEST_CWD, {
      name: 'missing-route',
      provider: 'codex',
      model: 'fixture',
      roles: { execute: { provider: 'codex', model: 'fixture' }, review: { profiles: [] } },
    });
    let result = await callTool('delegate_task', {
      cwd: TEST_CWD, prompt: 'fixture', context_mode: 'off', stage: 'execute',
      resource_group: 'missing-route', resource_group_role: 'review',
    });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /explicit profile for role review/);
  });

  it('keeps profile, group and role effort through the create_group handler', async () => {
    await callTool('create_group', {
      cwd: TEST_CWD,
      name: 'effort-group',
      reasoningEffort: 'high',
      profiles: [{ provider: 'codex', model: 'gpt-5.5', reasoningEffort: 'xhigh' }],
      roles: { execute: { provider: 'claude', model: 'claude-haiku-5-5', reasoningEffort: 'low' } },
    });
    let group = getGroup(TEST_CWD, 'effort-group');
    assert.equal(group.reasoningEffort, 'high');
    assert.equal(group.profiles[0].reasoningEffort, 'xhigh');
    assert.equal(group.roles.execute.reasoningEffort, 'low');
  });
});

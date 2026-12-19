import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { builtInModelRouting } from '../src/runner/model-routing.js';
import { consultPeer, consultTimeout } from '../src/tools/consult.js';
import { createGroup } from '../src/tools/groups.js';
import { completeTask, createTask, getTask, listAllTasks, recordConsultation, removeTask } from '../src/tools/results.js';

const TEST_CWD = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-pool-consult-'));
after(() => fs.rmSync(TEST_CWD, { recursive: true, force: true }));
const limits = {
  timeout: 600,
  hardTimeoutMax: 1800,
};

/**
 * @param {import('node:test').TestContext} test
 * @param {object|null} consult
 */
function configureGroup(test, consult) {
  let overrides = {
    AGENT_PORTAL_CONFIG_DIR: TEST_CWD,
    PORTAL_CONFIG_PATH: path.join(TEST_CWD, 'agent-portal.json'),
    AGENT_POOL_PROVIDERS: 'claude,codex,opencode',
    AGENT_POOL_DEFAULT_PROVIDER: 'claude',
    AGENT_POOL_MODEL_ROUTING: JSON.stringify({ reasoningEffort: { stages: { consult: 'medium' } } }),
  };
  for (let [key, value] of Object.entries(overrides)) {
    let previous = process.env[key];
    test.after(() => {
      if (previous === undefined) delete process.env[key];
      else process.env[key] = previous;
    });
    process.env[key] = value;
  }
  fs.writeFileSync(overrides.PORTAL_CONFIG_PATH, JSON.stringify({ agentPortal: { activeResourceGroup: 'team' } }));
  createGroup(TEST_CWD, { name: 'team', provider: 'opencode', model: 'other-stage', roles: { consult } });
}

describe('consultation role of the active resource group', () => {
  let { models } = builtInModelRouting();
  let request = { context: 'Task', proposal: 'Review', wait: true };

  it('checks and runs the same profile once per request, including the tool grant and effort cap', async test => {
    configureGroup(test, {
      timeout: 120,
      rotation_mode: 'round_robin',
      profiles: [
        { provider: 'opencode' },
        { provider: 'codex', model: models.codex.routine, reasoningEffort: 'low' },
        { provider: 'claude', model: models.claude.routine, reasoningEffort: 'high' },
      ],
    });
    let checked = [];
    let calls = [];
    let options = {
      guardProvider: provider => { checked.push(provider); },
      selectRunner: provider => async ({ model, reasoningEffort, timeout, runGuard }) => {
        calls.push([provider, model, reasoningEffort, timeout, runGuard.readOnly, runGuard.consultation.mode]);
        return { response: '## Verdict: AGREE' };
      },
    };
    for (let mode of ['review', 'advisory']) {
      let result = await consultPeer({ ...request, mode }, TEST_CWD, options);
      assert.equal(result.structuredContent.status, 'done');
      assert.equal(result.structuredContent.routing.resourceGroup, 'team');
      removeTask(result.structuredContent.taskId);
    }
    assert.deepEqual(checked, ['codex', 'claude']);
    assert.deepEqual(calls, [
      ['codex', models.codex.routine, 'low', 120, true, 'review'],
      ['claude', models.claude.routine, 'medium', 120, true, 'advisory'],
    ]);
  });

  for (let [provider, model, reason] of [
    ['antigravity', models.antigravity.routine, 'provider_disabled'],
    ['claude', models.claude.premium, 'tier_guard'],
    ['opencode', 'test/free', 'consultation_guard_unavailable'],
  ]) {
    it('refuses the role before admission for ' + reason, async test => {
      let before = listAllTasks().length;
      let options = { selectRunner: () => assert.fail('a refused route cannot run') };
      configureGroup(test, { provider, model });
      let reply = await consultPeer(request, TEST_CWD, options);
      assert.equal(reply.structuredContent.routing.reason, reason);
      assert.equal(listAllTasks().length, before);
    });
  }

  it('requires an enforceable tool grant for an explicit provider too', async test => {
    configureGroup(test, null);
    let reply = await consultPeer({ ...request, provider: 'opencode', model: 'test/free' }, TEST_CWD, {
      selectRunner: () => assert.fail('the provider cannot enforce a consultation grant'),
    });
    assert.equal(reply.structuredContent.routing.reason, 'consultation_guard_unavailable');
  });

  it('preserves a lower tool ceiling of the role when reading resources', async test => {
    configureGroup(test, { provider: 'claude', model: models.claude.routine, approval_mode: 'plan' });
    let reply = await consultPeer({ ...request, mode: 'review' }, TEST_CWD, {
      selectRunner: () => assert.fail('the role denied the reading mode'),
    });
    assert.equal(reply.structuredContent.routing.reason, 'tool_ceiling');
  });

  it('keeps stage policy when the active group only configures other roles', async test => {
    configureGroup(test, null);
    let reply = await consultPeer(request, TEST_CWD, {
      guardProvider: provider => ({ provider, isError: true }),
      selectRunner: () => assert.fail('the CLI guard refused'),
    });
    assert.deepEqual(reply, { provider: 'claude', isError: true });
  });
});

describe('peer consultation', () => {
  it('runs within a bounded time: the default run time, or the requested time up to the hard limit', () => {
    assert.equal(consultTimeout(undefined, limits), 600);
    assert.equal(consultTimeout(0, limits), 600);
    assert.equal(consultTimeout(120, limits), 120);
    assert.equal(consultTimeout(99999, limits), 1800);
  });

  it('adds a consultation to its initiator as a separate share, without changing its own tokens', () => {
    createTask('consult-parent', 'parent', null, 'plan', TEST_CWD);
    createTask('consult-child-1', 'peer', null, 'plan', TEST_CWD, 'peer-reviewer', 'consult-parent');
    createTask('consult-child-2', 'peer', null, 'plan', TEST_CWD, 'peer-reviewer', 'consult-parent');

    recordConsultation('consult-parent', 'consult-child-1', {
      tokens: {
        total: 1000,
      },
      cost: 0.02,
    });
    completeTask('consult-parent', {
      stats: {
        tokens: {
          total: 5000,
        },
        cost: 0.1,
      },
    });
    recordConsultation('consult-parent', 'consult-child-2', {
      tokens: {
        total: 500,
      },
      cost: null,
    });

    let parent = getTask('consult-parent');
    assert.equal(parent.parentId, null);
    assert.equal(getTask('consult-child-1').parentId, 'consult-parent');
    assert.equal(parent.result.stats.tokens.total, 5000);
    assert.equal(parent.result.stats.cost, 0.1);
    assert.deepEqual(parent.result.stats.consultations, {
      count: 2,
      tokens: 1500,
      costUsd: null,
      taskIds: [
        'consult-child-1',
        'consult-child-2',
      ],
    });
    for (let id of ['consult-parent', 'consult-child-1', 'consult-child-2']) removeTask(id);
  });
});

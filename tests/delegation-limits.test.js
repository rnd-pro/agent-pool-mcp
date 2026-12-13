import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { builtInModelRouting, mergeModelRouting } from '../src/runner/model-routing.js';
import {
  DELEGATION_ENFORCEMENT,
  DELEGATION_LIMIT_KEYS,
  effectiveDelegationLimits,
} from '../src/runner/delegation-limits.js';
import { consultPeer, consultationRefusal } from '../src/tools/consult.js';
import { completeTask, createTask, getTask, recordConsultation, removeTask } from '../src/tools/results.js';

const TEST_CWD = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-pool-delegation-limits-'));
const created = [];

function task(id, slug = 'developer', parentId = null) {
  createTask(id, id, null, 'plan', TEST_CWD, slug, parentId);
  created.push(id);
}

after(() => {
  for (let id of created) removeTask(id);
  fs.rmSync(TEST_CWD, { recursive: true, force: true });
});

describe('delegation limits in the resource policy', () => {
  it('has economical built-in limits, each with the boundary that applies it', () => {
    let policy = builtInModelRouting();
    assert.deepEqual(policy.delegation, {
      maxDepth: 6,
      maxChildren: 64,
      maxRuns: 128,
      maxRetries: 3,
      maxConsultations: 3,
      maxSpendUsd: null,
      skipPlanning: [
        'low',
      ],
    });
    for (let key of DELEGATION_LIMIT_KEYS) {
      assert.ok(['enforced', 'launch_only'].includes(DELEGATION_ENFORCEMENT[key].enforcement), key);
      assert.ok(DELEGATION_ENFORCEMENT[key].at, key);
    }
    assert.equal(DELEGATION_ENFORCEMENT.maxSpendUsd.enforcement, 'launch_only');
  });

  it('drops invalid entries and lets a project only lower a global limit', () => {
    let policy = mergeModelRouting(builtInModelRouting(), {
      delegation: {
        maxDepth: 0,
        maxConsultations: 2,
        maxSpendUsd: '1.5',
        maxRetries: -1,
      },
      projects: {
        site: {
          delegation: {
            maxConsultations: 5,
            maxChildren: 10,
            maxSpendUsd: 0.5,
            skipPlanning: [
              'low',
              'normal',
            ],
          },
        },
      },
    });
    assert.equal(policy.delegation.maxDepth, 6);
    assert.equal(policy.delegation.maxRetries, 3);
    assert.equal(policy.delegation.maxSpendUsd, 1.5);
    let { limits, sources } = effectiveDelegationLimits(policy, 'site');
    assert.equal(limits.maxConsultations, 2, 'a project cannot raise the global limit');
    assert.equal(sources.maxConsultations, 'global');
    assert.equal(limits.maxChildren, 10);
    assert.equal(sources.maxChildren, 'project');
    assert.equal(limits.maxSpendUsd, 0.5);
    assert.deepEqual(limits.skipPlanning, ['low', 'normal']);
    assert.deepEqual(effectiveDelegationLimits(policy, 'other').limits, policy.delegation);
  });

  it('keeps the native sub-agent total and types in the policy', () => {
    let policy = mergeModelRouting(builtInModelRouting(), {
      nativeSubagents: {
        maxPerRun: 3,
        types: [
          'Explore',
        ],
      },
    });
    assert.equal(policy.nativeSubagents.maxPerRun, 3);
    assert.deepEqual(policy.nativeSubagents.types, ['Explore']);
    assert.equal(builtInModelRouting().nativeSubagents.maxPerRun, 8);
  });
});

describe('consultation limits per initiator', () => {
  let limits = {
    maxConsultations: 2,
    maxSpendUsd: 0.05,
  };

  it('refuses a consultation from a consultation (a cycle)', () => {
    task('dl-peer', 'peer-reviewer');
    assert.equal(consultationRefusal(getTask('dl-peer'), 'dl-peer', limits).reason, 'consultation_cycle');
  });

  it('refuses past the initiator\'s count and past its recorded consultation cost', () => {
    task('dl-initiator');
    assert.equal(consultationRefusal(getTask('dl-initiator'), 'dl-initiator', limits), null);
    task('dl-c1', 'peer-reviewer', 'dl-initiator');
    recordConsultation('dl-initiator', 'dl-c1', {
      tokens: {
        total: 100,
      },
      cost: 0.06,
    });
    let spendRefusal = consultationRefusal(getTask('dl-initiator'), 'dl-initiator', limits);
    assert.equal(spendRefusal.reason, 'spend_limit');
    assert.match(spendRefusal.message, /reached an API-equivalent estimate of \$/);
    assert.equal(consultationRefusal(getTask('dl-initiator'), 'dl-initiator', {
      ...limits,
      maxSpendUsd: null,
    }), null);
    task('dl-c2', 'peer-reviewer', 'dl-initiator');
    let refusal = consultationRefusal(getTask('dl-initiator'), 'dl-initiator', {
      ...limits,
      maxSpendUsd: null,
    });
    assert.equal(refusal.reason, 'consultation_limit');
    assert.match(refusal.message, /used its 2 consultations/);
  });

  it('measures only without a known initiator', () => {
    assert.equal(consultationRefusal(null, null, limits), null);
  });

  it('refuses at the tool before any run starts, with the caller limit lowering the policy', async () => {
    task('dl-tool-initiator');
    task('dl-tool-c1', 'peer-reviewer', 'dl-tool-initiator');
    let result = await consultPeer({
      context: 'ctx',
      proposal: 'proposal',
      provider: 'mock',
      parent_task_id: 'dl-tool-initiator',
      limits: {
        maxConsultations: 1,
      },
    }, TEST_CWD);
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent.reason, 'consultation_limit');
    assert.equal(result.structuredContent.parentTaskId, 'dl-tool-initiator');
  });

  it('returns the verdict to the waiting initiator and counts the consultation on it', async () => {
    // The earlier records count as running tasks for host admission; the peer would wait for a slot.
    for (let id of created.splice(0)) removeTask(id);
    task('dl-wait-initiator');
    let result = await consultPeer({
      context: 'ctx',
      proposal: 'proposal',
      provider: 'mock',
      parent_task_id: 'dl-wait-initiator',
      wait: true,
    }, TEST_CWD);
    created.push(result.structuredContent.taskId);
    assert.equal(result.isError, undefined);
    assert.equal(result.structuredContent.status, 'done');
    assert.equal(result.structuredContent.parentTaskId, 'dl-wait-initiator');
    assert.equal(result.structuredContent.response, 'Mock final response');
    assert.match(result.content[0].text, /decision stays with the initiator/);
    assert.equal(getTask('dl-wait-initiator').consultations.count, 1);
    assert.deepEqual(getTask('dl-wait-initiator').consultations.taskIds, [result.structuredContent.taskId]);
    completeTask('dl-wait-initiator', {
      stats: {
        tokens: {
          total: 10,
        },
      },
    });
  });
});

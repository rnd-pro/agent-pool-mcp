import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { consultTimeout } from '../src/tools/consult.js';
import { completeTask, createTask, getTask, recordConsultation, removeTask } from '../src/tools/results.js';

const TEST_CWD = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-pool-consult-'));
const limits = {
  timeout: 600,
  hardTimeoutMax: 1800,
};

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

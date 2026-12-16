import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';

import {
  completeTask,
  createTask,
  listAllTasks,
  purgeExpiredTasks,
  removeTask,
  setTaskPid,
} from '../src/tools/results.js';

const TEST_CWD = path.join(os.tmpdir(), `agent-pool-soft-purge-${Date.now()}`);
const TASK_ID = 'soft-purge-task';

function softTimedOutTask() {
  createTask(TASK_ID, 'slow prompt', null, 'plan', TEST_CWD, 'reviewer', null, 'chat-purge', null, null, 'review', {
    provider: 'opencode',
    model: 'deepseek/deepseek-v4-pro',
  });
  setTaskPid(TASK_ID, 4321);
  completeTask(TASK_ID, {
    exitCode: 0,
    response: 'Partial response',
    softTimeout: true,
    timeoutSeconds: 300,
  });
}

function isListed() {
  return listAllTasks().some(task => task.id === TASK_ID);
}

describe('cleanup of soft-timed-out tasks', () => {
  after(() => {
    removeTask(TASK_ID);
  });

  it('keeps a soft-timed-out task while its worker pid is alive', () => {
    softTimedOutTask();

    purgeExpiredTasks(Date.now(), () => true);

    assert.equal(isListed(), true);
  });

  it('purges a soft-timed-out task once its worker pid is no longer alive', () => {
    softTimedOutTask();

    purgeExpiredTasks(Date.now(), () => false);

    assert.equal(isListed(), false);
  });
});

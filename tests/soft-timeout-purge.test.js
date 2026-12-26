import { after, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';

import {
  completeTask,
  createTask,
  getTask,
  listAllTasks,
  purgeExpiredTasks,
  removeTask,
  setTaskPid,
  updateTaskResult,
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

  it('keeps a soft-timed-out task after its worker process has ended, and purges it once it is settled', () => {
    softTimedOutTask();
    let later = Date.now() + 60 * 60 * 1000;

    purgeExpiredTasks(later);
    assert.equal(isListed(), true);

    updateTaskResult(TASK_ID, {
      exitCode: 0,
      response: 'Answer',
      errors: [],
    });
    purgeExpiredTasks(later);
    assert.equal(isListed(), false);
  });

  it('keeps a task that still runs after its soft timeout until its outcome arrives', () => {
    let outcome = (code, timeout, status) => ({
      process: {
        code,
        signal: null,
        timeout,
      },
      turn: {
        status,
        finalAnswer: '',
      },
      tools: [],
      workflowResult: null,
    });
    createTask(TASK_ID, 'slow prompt', null, 'plan', TEST_CWD);
    setTaskPid(TASK_ID, 4321);
    completeTask(TASK_ID, {
      exitCode: null,
      softTimeout: true,
      outcome: outcome(null, 'soft', 'pending'),
    });

    purgeExpiredTasks();
    updateTaskResult(TASK_ID, {
      exitCode: 0,
      errors: [],
      outcome: outcome(0, null, 'completed'),
    });

    assert.equal(getTask(TASK_ID)?.status, 'done');
  });
});

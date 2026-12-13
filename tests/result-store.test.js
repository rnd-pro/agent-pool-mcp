import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';

import { readTaskResult } from '../src/runner/result-store.js';
import { completeTask, createTask, failTask, formatTaskResult, removeTask, setNotifyCallback } from '../src/tools/results.js';

// 4F.8: a finished task's result is durable before anyone is notified, and still answered after the
// in-memory task is gone (an Agent Pool restart).
describe('durable task results', () => {
  afterEach(() => setNotifyCallback(null));

  it('persists the result before the notification and answers it after a restart', () => {
    let taskId = randomUUID();
    createTask(taskId, 'Write the page', null, 'default');
    let seenAtNotify = null;
    setNotifyCallback((id, type) => {
      if (id === taskId) seenAtNotify = [type, readTaskResult(id)?.result?.response ?? null];
    });
    completeTask(taskId, { response: 'The page is written.', stats: {} });
    assert.deepEqual(seenAtNotify, ['done', 'The page is written.'], 'on disk when the caller hears of it');
    removeTask(taskId);
    let answer = formatTaskResult(taskId);
    assert.notEqual(answer.isError, true);
    assert.match(answer.content.map(part => part.text).join('\n'), /The page is written\./);
  });

  it('keeps a failure the same way', () => {
    let taskId = randomUUID();
    createTask(taskId, 'Write the page', null, 'default');
    let persisted = null;
    setNotifyCallback(id => {
      if (id === taskId) persisted = readTaskResult(id);
    });
    failTask(taskId, 'provider exited with code 1');
    assert.deepEqual([persisted.status, persisted.error], ['error', 'provider exited with code 1']);
    removeTask(taskId);
    assert.match(formatTaskResult(taskId).content[0].text, /provider exited with code 1/);
  });
});

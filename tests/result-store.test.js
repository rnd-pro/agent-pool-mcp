import { afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { readTaskResult, resultForAdmission } from '../src/runner/result-store.js';
import { getSlotLedger } from '../src/runner/slot-ledger.js';
import { completeTask, createTask, failTask, formatTaskResult, removeTask, setNotifyCallback } from '../src/tools/results.js';

// 4F.8: a finished task's result is durable before anyone is notified, and still answered after the
// in-memory task is gone (an Agent Pool restart).
describe('durable task results', () => {
  afterEach(() => setNotifyCallback(null));

  for (let status of ['done', 'error']) {
    it(`recovers a ${status} result by admission after the slot and memory are gone`, () => {
      let taskId = randomUUID();
      let admissionId = randomUUID();
      createTask(taskId, 'Review', null, 'plan', process.cwd(), 'reviewer', null, null, null, null, null, { admissionId });
      if (status === 'done') completeTask(taskId, { response: 'Done', stats: {} });
      else failTask(taskId, 'Interrupted');
      removeTask(taskId);
      let record = resultForAdmission(admissionId);
      assert.equal(record.taskId, taskId);
      assert.equal(record.status, status);
      assert.equal(resultForAdmission(randomUUID()), null);
      let file = path.join(getSlotLedger().dir, 'results', `${taskId}.json`);
      fs.writeFileSync(file, JSON.stringify({ ...record, admissionId: randomUUID() }));
      assert.equal(resultForAdmission(admissionId), null);
    });
  }

  it('treats an incomplete or damaged admission pointer as unconfirmed', () => {
    let admissionId = randomUUID();
    let key = createHash('sha256').update(admissionId).digest('hex');
    let file = path.join(getSlotLedger().dir, 'results', `${key}.admission`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ taskId: randomUUID() }));
    assert.equal(resultForAdmission(admissionId), null);
    fs.writeFileSync(file, '{');
    assert.equal(resultForAdmission(admissionId), null);
  });

  it('returns a typed settlement after restart without exposing the prompt, session or nested credentials', () => {
    let taskId = randomUUID();
    createTask(taskId, 'private-prompt', null, 'plan');
    let read = () => formatTaskResult(taskId, { structured: true });
    assert.equal(read().structuredContent.status, 'running');
    completeTask(taskId, {
      response: 'Answer\n## Stats\nThis belongs to the answer.',
      sessionId: 'private-handle',
      stats: { tokens: { total: 42 }, taskSecret: 'private-key' },
      toolCalls: [{
        id: 'a', name: 'Read',
        args: {
          token: 'private-token', refreshToken: 'private-refresh', provider_session_id: 'private-session',
          headers: { 'X-API-Key': 'private-key', 'X-Agent-Portal-Task-Secret': 'private-header' },
        },
      }],
    });
    removeTask(taskId);
    let report = read();
    assert.equal(report.structuredContent.status, 'done');
    assert.equal(report.structuredContent.taskId, taskId);
    assert.equal(report.structuredContent.result.response, 'Answer\n## Stats\nThis belongs to the answer.');
    assert.equal(report.structuredContent.result.stats.tokens.total, 42);
    assert.equal(report.structuredContent.result.toolCalls[0].id, 'a');
    assert.doesNotMatch(JSON.stringify(report), /private-|__RESULT_JSON__|__EVENTS__/);
  });

  it('does not attribute another task’s persisted settlement to the requested id', () => {
    let taskId = randomUUID();
    let file = path.join(getSlotLedger().dir, 'results', taskId + '.json');
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ taskId: randomUUID(), status: 'done', result: { response: 'unrelated' } }));
    let report = formatTaskResult(taskId, { structured: true });
    assert.equal(report.structuredContent.status, 'unknown');
    assert.deepEqual(report.structuredContent.result, {});
    assert.equal(formatTaskResult(taskId).isError, true);
  });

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

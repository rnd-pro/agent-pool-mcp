import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { getSlotLedger } from '../src/runner/slot-ledger.js';
import {
  completeTask,
  createTask,
  failTask,
  finishTask,
  formatTaskResult,
  getActiveTasks,
  getTask,
  listAllTasks,
  listTaskState,
  pushTaskEvent,
  pushTaskStderr,
  removeTask,
  setTaskPid,
  setTaskWaiting,
  updateTaskResult,
} from '../src/tools/results.js';
import { listChildren, trackChild, untrackChild } from '../src/runner/process-manager.js';
import { readTaskResult } from '../src/runner/result-store.js';

const TEST_CWD = path.join(os.tmpdir(), `agent-pool-results-${Date.now()}`);

describe('task results', () => {
  after(() => {
    removeTask('missing-prompt-task');
    removeTask('running-format-task');
    removeTask('retained-result-task');
    removeTask('terminal-elapsed-task');
    removeTask('soft-timeout-task');
    removeTask('finish-parent-task');
    removeTask('finish-child-task');
    removeTask('finish-done-task');
    removeTask('list-tracked-task');
    removeTask('list-nochildren-task');
    removeTask('list-event-task');
    untrackChild(2147484001);
    untrackChild(2147484002);
    untrackChild(2147484003);
    fs.rmSync(TEST_CWD, { recursive: true, force: true });
  });

  it('keeps admission policy separate from the login reported at settlement', t => {
    let id = 'usage-login';
    let routing = { billingPolicy: 'subscription', billing: 'unknown' };
    let start = () => createTask(id, 'inspect', null, 'plan', TEST_CWD, 'worker',
      null, null, null, null, null, { routing });
    let route = () => listAllTasks().find(task => task.id === id).routing;
    t.after(() => removeTask(id));
    start();
    assert.deepEqual(route(), routing);
    completeTask(id, { stats: { billing: 'subscription' } });
    assert.deepEqual(route(), { ...routing, billing: 'subscription' });
    start();
    failTask(id, 'failed', { stats: { observed: { apiKeySource: 'user' } } });
    assert.deepEqual(route(), { ...routing, billing: 'api' });
    start();
    completeTask(id, { stats: {} });
    assert.equal(route().billing, 'unknown');
  });

  it('calls a run without an API key a subscription run only with a plan window and no extra usage', t => {
    let id = 'billing-evidence';
    t.after(() => removeTask(id));
    let billingOf = rateLimit => {
      createTask(id, 'inspect', null, 'plan', TEST_CWD, 'worker', null, null, null, null, null, { routing: {} });
      completeTask(id, { stats: { observed: { apiKeySource: 'none', rateLimit } } });
      return listAllTasks().find(task => task.id === id).routing.billing;
    };
    assert.equal(billingOf(null), 'unknown', 'no key can also be a cloud provider');
    assert.equal(billingOf({ rateLimitType: null }), 'unknown');
    assert.equal(billingOf({ rateLimitType: 'overage' }), 'unknown');
    assert.equal(billingOf({ rateLimitType: 'seven_day_overage_included' }), 'unknown', 'its meaning is not documented');
    assert.equal(billingOf({ rateLimitType: 'five_hour' }), 'subscription');
    assert.equal(billingOf({ rateLimitType: 'seven_day_fable' }), 'subscription');
    assert.equal(billingOf({ rateLimitType: 'seven_day' }), 'subscription');
    assert.equal(billingOf({ rateLimitType: 'seven_day', isUsingOverage: true }), 'unknown');
  });

  it('formats active task summaries even when prompt is missing', () => {
    fs.mkdirSync(TEST_CWD, { recursive: true });
    createTask('missing-prompt-task', undefined, null, 'plan', TEST_CWD);

    const active = getActiveTasks();
    const result = formatTaskResult('missing-prompt-task');

    assert.match(active, /missing-/);
    assert.match(result.content[0].text, /Task is still running/);
  });

  it('formats running task progress and diagnostics', () => {
    fs.mkdirSync(TEST_CWD, { recursive: true });
    createTask('running-format-task', 'inspect prompt', 'custom wait hint', 'yolo', TEST_CWD);
    pushTaskEvent('running-format-task', {
      type: 'tool_use',
      tool_id: 'tool-1',
      tool_name: 'read_file',
      parameters: { file_path: '/tmp/example/project/src/index.js' },
      timestamp: '2026-01-01T00:00:00.000Z',
    });
    pushTaskEvent('running-format-task', {
      type: 'tool_result',
      tool_id: 'tool-1',
      status: 'success',
      output: 'loaded file contents',
      timestamp: '2026-01-01T00:00:02.000Z',
    });
    pushTaskEvent('running-format-task', {
      type: 'message',
      role: 'assistant',
      content: 'reviewing the implementation',
    });
    pushTaskStderr('running-format-task', 'src/example.js:429:5\n429 Too Many Requests retryDelayMs: 42000');

    let result = formatTaskResult('running-format-task');

    assert.match(result.content[0].text, /Task is still running/);
    assert.match(result.content[0].text, /full-access/);
    assert.match(result.content[0].text, /custom wait hint/);
    assert.match(result.content[0].text, /Tools \(1\)/);
    assert.match(result.content[0].text, /read_file/);
    assert.match(result.content[0].text, /loaded file contents/);
    assert.match(result.content[0].text, /Rate limited \(×1\).*42s/);
    assert.match(result.content[0].text, /reviewing the implementation/);
    assert.match(result.content[1].text, /^__EVENTS__:/);
  });

  it('retains completed task reports across multiple get_task_result calls', () => {
    fs.mkdirSync(TEST_CWD, { recursive: true });
    createTask('retained-result-task', 'audit prompt', null, 'plan', TEST_CWD, 'reviewer', 'parent-chat', 'chat-1', null, null, 'review', {
      provider: 'opencode',
      model: 'deepseek/deepseek-v4-pro',
      sessionId: 'session-1',
    });
    completeTask('retained-result-task', {
      exitCode: 0,
      response: 'Full audit report body',
      sessionId: 'session-2',
      stats: { total_tokens: 123 },
    });

    let first = formatTaskResult('retained-result-task');
    let second = formatTaskResult('retained-result-task');
    let task = listAllTasks().find((item) => item.id === 'retained-result-task');

    assert.match(first.content[0].text, /Full audit report body/);
    assert.match(second.content[0].text, /Full audit report body/);
    assert.match(second.content[0].text, /Provider: opencode/);
    assert.ok(second.content[0].text.includes('Model: deepseek/deepseek-v4-pro'));
    assert.equal(task.chatId, 'chat-1');
    assert.equal(task.resourceGroup, 'review');
    assert.equal(task.sessionId, 'session-2');
  });

  it('names a reported USD figure as an API-equivalent estimate, not a cost', () => {
    fs.mkdirSync(TEST_CWD, { recursive: true });
    createTask('estimate-result-task', 'prompt', null, 'plan', TEST_CWD, 'reviewer', 'parent-chat', 'chat-1');
    completeTask('estimate-result-task', {
      exitCode: 0,
      response: 'Done',
      stats: {
        total_tokens: 10,
        cost: 0.01234,
        consultations: {
          count: 1,
          tokens: 5,
          costUsd: 0.002,
        },
      },
    });
    let text = formatTaskResult('estimate-result-task').content[0].text;
    removeTask('estimate-result-task');
    assert.match(text, /^- API-equivalent estimate: \$0\.0123$/m);
    assert.match(text, /- Consultations: 1 \(5 tokens, API-equivalent estimate \$0\.0020\)/);
    assert.doesNotMatch(text, /Cost:/);
  });

  it('returns the record of a failed run, so a caller can see its route check', () => {
    fs.mkdirSync(TEST_CWD, { recursive: true });
    createTask('stopped-route-task', 'prompt', null, 'plan', TEST_CWD);
    failTask('stopped-route-task', 'the model is not authorized', {
      exitCode: 1,
      routeCheck: {
        checked: true,
        requested: 'haiku',
        actual: [
          'opus',
        ],
        action: 'stop',
      },
    });
    let failed = formatTaskResult('stopped-route-task');
    assert.equal(failed.isError, true);
    let record = failed.content.find(item => item.text.startsWith('__RESULT_JSON__:'));
    assert.equal(JSON.parse(record.text.slice('__RESULT_JSON__:'.length)).routeCheck.action, 'stop');
  });

  it('uses the failed provider for sign-in guidance, including after result reload', t => {
    let id = 'auth-guidance';
    t.after(() => removeTask(id));
    createTask(id, 'inspect', null, 'plan', TEST_CWD);
    failTask(id, '401 Unauthorized', { exitCode: 1, provider: 'codex' });
    let text = formatTaskResult(id).content[0].text;
    assert.match(text, /codex login status/);
    assert.doesNotMatch(text, /agy/);
    removeTask(id);
    assert.equal(formatTaskResult(id).content[0].text, text);
    createTask(id, 'inspect', null, 'plan', TEST_CWD);
    failTask(id, '401 Unauthorized', { exitCode: 1, provider: 'antigravity' });
    assert.match(formatTaskResult(id).content[0].text, /agy/);
  });

  it('freezes elapsed time when a task reaches a terminal state', async () => {
    createTask('terminal-elapsed-task', 'timed prompt', null, 'plan', TEST_CWD);
    await new Promise(resolve => setTimeout(resolve, 5));
    completeTask('terminal-elapsed-task', { exitCode: 0, response: 'done' });

    let first = listTaskState().tasks.find(task => task.id === 'terminal-elapsed-task').elapsedMs;
    await new Promise(resolve => setTimeout(resolve, 10));
    let second = listTaskState().tasks.find(task => task.id === 'terminal-elapsed-task').elapsedMs;

    assert.equal(second, first);
  });

  it('updates soft-timeout tasks with final results and refreshes metadata', () => {
    fs.mkdirSync(TEST_CWD, { recursive: true });
    createTask('soft-timeout-task', 'slow prompt', null, 'plan', TEST_CWD, 'reviewer', null, 'chat-2', null, null, 'review', {
      provider: 'opencode',
      model: 'deepseek/deepseek-v4-pro',
    });
    completeTask('soft-timeout-task', {
      exitCode: 0,
      response: 'Partial response',
      softTimeout: true,
      timeoutSeconds: 300,
    });

    updateTaskResult('soft-timeout-task', {
      exitCode: 0,
      response: 'Final response',
      sessionId: 'session-final',
      stats: { total_tokens: 456 },
    });

    let result = formatTaskResult('soft-timeout-task');
    let task = listAllTasks().find((item) => item.id === 'soft-timeout-task');

    assert.match(result.content[0].text, /Final response/);
    assert.doesNotMatch(result.content[0].text, /Soft timeout/);
    assert.equal(task.sessionId, 'session-final');
  });

  it('keeps the worker pid and the soft-timeout flag until the late result replaces them', () => {
    fs.mkdirSync(TEST_CWD, { recursive: true });
    createTask('soft-pid-task', 'slow prompt', null, 'plan', TEST_CWD, 'reviewer', null, 'chat-3', null, null, 'review', {
      provider: 'opencode',
      model: 'deepseek/deepseek-v4-pro',
    });
    setTaskPid('soft-pid-task', 4321);
    completeTask('soft-pid-task', {
      exitCode: 0,
      response: 'Partial response',
      softTimeout: true,
      timeoutSeconds: 300,
    });

    let waiting = listTaskState().tasks.find((item) => item.id === 'soft-pid-task');
    assert.equal(waiting.softTimeout, true);
    assert.equal(waiting.pid, 4321);

    updateTaskResult('soft-pid-task', {
      exitCode: 0,
      response: 'Final response',
    });

    let finished = listTaskState().tasks.find((item) => item.id === 'soft-pid-task');
    assert.equal(finished.softTimeout, false);
    assert.equal(finished.pid, null);
  });

  it('cancels a soft-timed-out task that is finished on request, whatever its run reports late', () => {
    createTask('soft-finished-task', 'slow prompt', null, 'plan', TEST_CWD);
    setTaskPid('soft-finished-task', 2147483646);
    completeTask('soft-finished-task', {
      exitCode: null,
      softTimeout: true,
    });
    finishTask('soft-finished-task');
    updateTaskResult('soft-finished-task', {
      exitCode: null,
      signal: 'SIGTERM',
      errors: [],
    });
    assert.equal(getTask('soft-finished-task').status, 'cancelled');
  });

  it('reads a stored record of a version without outcome fields', () => {
    let results = path.join(getSlotLedger().dir, 'results');
    fs.mkdirSync(results, { recursive: true });
    for (let [status, isError] of [['done', undefined], ['error', true]]) {
      let taskId = `stored-${status}`;
      fs.writeFileSync(path.join(results, `${taskId}.json`), JSON.stringify({
        taskId,
        status,
        result: {
          sessionId: 'old-session',
          response: 'Old answer',
          stats: null,
          toolCalls: [],
          toolResults: [],
          errors: [],
          exitCode: status === 'done' ? 0 : 1,
          totalEvents: 3,
        },
        error: status === 'done' ? null : 'old failure',
        completedAt: 1,
      }));
      let { structuredContent } = formatTaskResult(taskId, { structured: true });
      assert.equal(structuredContent.status, status);
      assert.equal(structuredContent.result.response, 'Old answer');
      assert.equal('outcome' in structuredContent.result, false);
      let text = formatTaskResult(taskId);
      assert.equal(text.isError, isError);
      assert.match(text.content[0].text, status === 'done' ? /Old answer/ : /old failure/);
    }
  });

  it('keeps a soft timeout live and exposes only the first settlement after reconnect', t => {
    let id = 'diagnose-after-timeout';
    let task = () => listAllTasks().find(item => item.id === id);
    t.after(() => removeTask(id));
    createTask(id, 'inspect', null, 'plan', TEST_CWD);
    let response = 'RECOVERY_DECISION: {"runId":"earlier"}';
    completeTask(id, { softTimeout: true, response });
    assert.equal(task().status, 'running');
    assert.equal(task().recoveryFinal, undefined);
    let resumeFailure = { sessionId: 'lost-session', provider: 'kimi', evidence: 'uncertain' };
    updateTaskResult(id, { exitCode: 1, resumeFailure, errors: ['unavailable'] });
    completeTask(id, { response, exitCode: 0 });
    assert.equal(task().status, 'error');
    assert.deepEqual(task().resumeFailure, resumeFailure);
    assert.equal(task().recoveryFinal, undefined);
    let other = id + '-decision';
    t.after(() => removeTask(other));
    createTask(other, 'inspect', null, 'plan', TEST_CWD);
    completeTask(other, { response, exitCode: 0 });
    failTask(other, 'stale');
    assert.equal(listAllTasks().find(item => item.id === other).recoveryFinal, response);
  });

  it('omits a disputed recovery decision on reconnect even when the provider returned text', t => {
    let response = 'RECOVERY_DECISION: {"runId":"earlier"}';
    for (let conflict of [{ taskId: 'other' }, { signal: 'SIGTERM' }, { timeout: true }, { cancelled: true },
      { error: 'lost' }, { deliveryUnknown: true }, { routeViolation: true }, { stopped: { reason: 'inactivity' } }]) {
      let id = 'disputed-' + Object.keys(conflict)[0];
      t.after(() => removeTask(id));
      createTask(id, 'inspect', null, 'plan', TEST_CWD);
      completeTask(id, { exitCode: 0, response, ...conflict });
      assert.equal(listAllTasks().find(task => task.id === id).recoveryFinal, undefined, id);
    }
  });

  it('keeps a recovery decision that was complete before a run limit stopped the CLI', t => {
    let response = 'RECOVERY_DECISION: {"runId":"earlier"}';
    let id = 'answered-before-stop';
    t.after(() => removeTask(id));
    createTask(id, 'inspect', null, 'plan', TEST_CWD);
    completeTask(id, {
      exitCode: null,
      response,
      signal: 'SIGTERM',
      stopped: {
        reason: 'inactivity',
      },
      answeredBeforeStop: true,
    });
    let task = listAllTasks().find(item => item.id === id);
    assert.equal(task.status, 'done');
    assert.equal(task.recoveryFinal, response);
  });

  it('persists the late result of a soft-timed-out task', () => {
    fs.mkdirSync(TEST_CWD, { recursive: true });
    createTask('soft-persist-task', 'slow prompt', null, 'plan', TEST_CWD, 'reviewer', null, 'chat-4', null, null, 'review', {
      provider: 'opencode',
      model: 'deepseek/deepseek-v4-pro',
    });
    completeTask('soft-persist-task', {
      exitCode: 0,
      response: 'Partial response',
      softTimeout: true,
      timeoutSeconds: 300,
    });

    updateTaskResult('soft-persist-task', {
      exitCode: 0,
      response: 'Final response',
      sessionId: 'session-persist',
    });

    assert.equal(readTaskResult('soft-persist-task').result.response, 'Final response');
  });

  it('finishes running task trees and clears tracked child processes', () => {
    fs.mkdirSync(TEST_CWD, { recursive: true });
    createTask('finish-parent-task', 'parent prompt', null, 'plan', TEST_CWD);
    createTask('finish-child-task', 'child prompt', null, 'plan', TEST_CWD, 'reviewer', 'finish-parent-task');

    setTaskPid('finish-parent-task', 2147483001);
    trackChild(2147483001, 'finish-parent-task', 'fake-parent');
    trackChild(2147483002, 'finish-child-task', 'fake-child');

    const result = finishTask('finish-parent-task');
    const parent = listAllTasks().find((item) => item.id === 'finish-parent-task');
    const child = listAllTasks().find((item) => item.id === 'finish-child-task');

    assert.match(result.content[0].text, /running -> cancelled/);
    assert.equal(parent.status, 'cancelled');
    assert.equal(parent.pid, null);
    assert.equal(child.status, 'cancelled');
    assert.deepEqual(listChildren().filter((childProcess) => childProcess.taskId.startsWith('finish-')), []);
  });

  it('finishes completed tasks without deleting reports unless requested', () => {
    fs.mkdirSync(TEST_CWD, { recursive: true });
    createTask('finish-done-task', 'done prompt', null, 'plan', TEST_CWD);
    completeTask('finish-done-task', { exitCode: 0, response: 'Persisted report' });

    const kept = finishTask('finish-done-task');
    const report = formatTaskResult('finish-done-task');

    assert.match(kept.content[0].text, /already done/);
    assert.match(report.content[0].text, /Persisted report/);

    finishTask('finish-done-task', { remove_from_memory: true });
    const removed = formatTaskResult('finish-done-task');

    assert.equal(removed.isError, true);
  });

  it('exposes tracked child process info per task in listTaskState', () => {
    fs.mkdirSync(TEST_CWD, { recursive: true });
    createTask('list-tracked-task', 'task with children', null, 'plan', TEST_CWD);
    setTaskPid('list-tracked-task', 2147484001);
    trackChild(2147484001, 'list-tracked-task', 'spawn');
    trackChild(2147484002, 'list-tracked-task', 'worker');
    createTask('list-nochildren-task', 'task without children', null, 'plan', TEST_CWD);

    const result = listTaskState();
    const tracked = result.tasks.find((t) => t.id === 'list-tracked-task');
    const nochildren = result.tasks.find((t) => t.id === 'list-nochildren-task');

    assert.equal(tracked.trackedChildren.length, 2);
    assert.ok(tracked.trackedChildren.every((c) => typeof c.pid === 'number' && typeof c.label === 'string' && typeof c.elapsedMs === 'number'));
    assert.equal(nochildren.trackedChildren.length, 0);
  });

  it('exposes safe event counters in listTaskState without raw live diagnostics', () => {
    fs.mkdirSync(TEST_CWD, { recursive: true });
    createTask('list-event-task', 'task with events', null, 'plan', TEST_CWD);

    let before = listTaskState().tasks.find((t) => t.id === 'list-event-task');
    assert.equal(before.eventCount, 0);
    assert.equal(before.lastEventAt, null);
    assert.equal('liveEvents' in before, false);
    assert.equal('stderr' in before, false);

    pushTaskEvent('list-event-task', {
      type: 'tool_use',
      tool_name: 'read_file',
      parameters: { path: 'src/index.js' },
    });
    pushTaskStderr('list-event-task', 'secret stderr diagnostics');

    let afterEvent = listTaskState().tasks.find((t) => t.id === 'list-event-task');
    assert.equal(afterEvent.eventCount, 1);
    assert.equal(typeof afterEvent.lastEventAt, 'number');
    assert.equal('liveEvents' in afterEvent, false);
    assert.equal('stderr' in afterEvent, false);
    assert.equal(JSON.stringify(afterEvent).includes('secret stderr diagnostics'), false);
  });

  it('exposes bounded system load and capacity in listTaskState', () => {
    fs.mkdirSync(TEST_CWD, { recursive: true });
    createTask('list-system-load-task', 'task with system load', null, 'plan', TEST_CWD);

    const result = listTaskState();

    assert.equal(result.systemLoad.capacity.runningTaskCount >= 1, true);
    assert.equal(typeof result.systemLoad.cpu.count, 'number');
    assert.equal(typeof result.systemLoad.memory.totalBytes, 'number');
    assert.equal(typeof result.systemLoad.memory.availableBytes, 'number');
    assert.equal(typeof result.systemLoad.memory.estimatedNewTaskBytes, 'number');
    assert.equal(typeof result.systemLoad.capacity.state, 'string');
    assert.equal(typeof result.systemLoad.capacity.recommendedMaxParallelTasks, 'number');
    assert.equal(typeof result.systemLoad.capacity.estimatedAdditionalTaskSlots, 'number');
    assert.equal('liveEvents' in result.systemLoad, false);
    assert.equal('stderr' in result.systemLoad, false);
  });

  it('counts a task waiting for admission as waiting, not as a running agent', () => {
    fs.mkdirSync(TEST_CWD, { recursive: true });
    createTask('list-waiting-task', 'task waiting for capacity', null, 'plan', TEST_CWD);
    let started = listTaskState().systemLoad.capacity;

    setTaskWaiting('list-waiting-task', {
      reason: 'host_cpu',
      message: 'CPU busy',
    });
    let waiting = listTaskState().systemLoad.capacity;

    assert.equal(waiting.runningTaskCount, started.runningTaskCount - 1);
    assert.equal(waiting.waitingTaskCount, started.waitingTaskCount + 1);
    removeTask('list-waiting-task');
  });

  it('detects stale tracked processes when taskStore has no matching entry', () => {
    fs.mkdirSync(TEST_CWD, { recursive: true });
    trackChild(2147484003, 'stale-orphan-task', 'orphan');

    const result = listTaskState();

    assert.equal(result.staleProcesses.length, 1);
    const stale = result.staleProcesses[0];
    assert.equal(stale.pid, 2147484003);
    assert.equal(stale.taskId, 'stale-orphan-task');
    assert.equal(stale.label, 'orphan');
    assert.ok(typeof stale.elapsedMs === 'number');
    assert.ok(!result.tasks.some((t) => t.id === 'stale-orphan-task'));
  });
});

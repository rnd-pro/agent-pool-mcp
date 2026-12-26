// The durable record of a task that was stopped on request.
import { after, afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { readTaskResult } from '../src/runner/result-store.js';
import { getSlotLedger } from '../src/runner/slot-ledger.js';
import {
  cancelTask, completeTask, createTask, failTask, finishTask, formatTaskResult, getTask, pushTaskEvent, removeTask,
  setNotifyCallback, setTaskPid, setTaskSessionId, updateTaskResult,
} from '../src/tools/results.js';
import { stopTaskWithProof } from '../src/tools/task-stop.js';

const CWD = fs.mkdtempSync(path.join(os.tmpdir(), 'stop-record-'));
let TASK;
let CHILD;
const STOPS = [['cancel_task', cancelTask], ['finish_task', finishTask]];
const LATE = {
  exitCode: 0,
  response: 'Late answer',
  errors: [],
};

let children = [];

async function startTask(script = 'setInterval(() => {}, 1000);') {
  let child = spawn(process.execPath, ['-e', `${script} console.log('ready');`], {
    detached: true,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
  children.push(child);
  await once(child.stdout, 'data');
  createTask(TASK, 'go', null, 'plan', CWD);
  setTaskPid(TASK, child.pid);
  setTaskSessionId(TASK, 'native-session');
  pushTaskEvent(TASK, {
    type: 'message',
    role: 'assistant',
    content: 'First part',
  });
  pushTaskEvent(TASK, {
    type: 'message',
    role: 'assistant',
    content: 'of a helper',
    parent_tool_use_id: 'tool',
  });
  return child;
}

describe('the record of a stopped task', () => {
  after(() => fs.rmSync(CWD, {
    recursive: true,
    force: true,
  }));

  beforeEach(() => {
    TASK = randomUUID();
    CHILD = randomUUID();
  });

  afterEach(() => {
    for (let { pid } of children.splice(0)) {
      try {
        process.kill(-pid, 'SIGKILL');
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    }
    setNotifyCallback(null);
    removeTask(TASK);
    removeTask(CHILD);
  });

  for (let [tool, stop] of STOPS) {
    it(`${tool}: keeps the status, the reason, the partial answer and the proof, whatever comes late`, async () => {
      await startTask();
      createTask(CHILD, 'help', null, 'plan', CWD, 'helper', TASK);
      let notified = [];
      setNotifyCallback((id, type) => {
        if (id === TASK && type !== 'event') notified.push([type, readTaskResult(TASK)?.status]);
      });
      let { structuredContent } = await stopTaskWithProof(TASK, stop);
      assert.equal(structuredContent.stop.ended, true);
      completeTask(TASK, LATE);
      failTask(TASK, 'late failure', LATE);
      updateTaskResult(TASK, LATE);
      assert.deepEqual(notified, [['cancelled', 'cancelled']]);

      let live = formatTaskResult(TASK, { structured: true }).structuredContent;
      removeTask(TASK);
      let record = readTaskResult(TASK);
      assert.equal(record.status, 'cancelled');
      assert.equal(record.error, `The task was stopped on request (${tool}).`);
      assert.ok(record.completedAt);
      assert.deepEqual(record.result, {
        sessionId: 'native-session',
        response: 'First part',
        stats: null,
        errors: [],
        exitCode: null,
        stop: structuredContent.stop,
      });
      let restarted = formatTaskResult(TASK, { structured: true }).structuredContent;
      assert.equal(restarted.status, 'cancelled');
      assert.equal(restarted.error, record.error);
      assert.deepEqual(restarted.result, live.result);
      assert.equal('sessionId' in restarted.result, false);
      assert.match(formatTaskResult(TASK).content[0].text, /cancelled/);
      assert.equal(readTaskResult(CHILD).status, 'cancelled');
    });
  }

  it('does not claim the end of a process that still runs', async () => {
    let deaf = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);";
    await startTask(deaf);
    cancelTask(TASK);
    assert.deepEqual(readTaskResult(TASK)?.result.stop, {
      ended: false,
      reason: 'not_confirmed',
      processes: [],
    });
    await startTask(deaf);
    let now = 0;
    await stopTaskWithProof(TASK, cancelTask, {}, {
      now: () => now,
      sleep: async () => { now += 10_000; },
    });
    let { stop } = readTaskResult(TASK).result;
    assert.equal(stop.ended, false);
    assert.equal(stop.reason, 'process_alive_or_unknown');
  });

  const DEAF = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);";

  function noWait() {
    let now = 0;
    return {
      now: () => now,
      sleep: async () => { now += 10_000; },
    };
  }

  it('does not prove the end of a child or a parent through a later stop of the other', async () => {
    await startTask(DEAF);
    let helper = spawn(process.execPath, ['-e', `${DEAF} console.log('ready');`], {
      detached: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    children.push(helper);
    await once(helper.stdout, 'data');
    createTask(CHILD, 'help', null, 'plan', CWD, 'helper', TASK);
    setTaskPid(CHILD, helper.pid);
    for (let id of [TASK, CHILD, TASK]) {
      let { structuredContent } = await stopTaskWithProof(id, cancelTask, {}, noWait());
      assert.equal(structuredContent.stop.ended, false, id);
      for (let stopped of [TASK, CHILD]) assert.equal(readTaskResult(stopped).result.stop.ended, false, stopped);
      assert.ok(structuredContent.stop.processes.some(item => item.pid === helper.pid));
    }
  });

  it('proves the same processes in two stops at once', async () => {
    let { pid } = await startTask(DEAF);
    let first = stopTaskWithProof(TASK, cancelTask, {}, { timeoutMs: 300 });
    let second = await stopTaskWithProof(TASK, finishTask, {}, noWait());
    assert.equal(second.structuredContent.stop.ended, false);
    assert.equal(second.structuredContent.stop.processes[0].pid, pid);
    assert.equal(readTaskResult(TASK).result.stop.ended, false);
    assert.equal((await first).structuredContent.stop.ended, false);
  });

  it('does not take a stop without any process as the proof of an end', async () => {
    createTask(TASK, 'go', null, 'plan', CWD);
    for (let stop of [cancelTask, finishTask]) {
      let { structuredContent } = await stopTaskWithProof(TASK, stop);
      assert.equal(structuredContent.stop.reason, 'no_process_recorded');
      assert.deepEqual(readTaskResult(TASK).result.stop, structuredContent.stop);
    }
  });

  it('keeps a proven end through a later stop, also of a task no longer in memory', async () => {
    await startTask();
    let { stop } = (await stopTaskWithProof(TASK, cancelTask)).structuredContent;
    assert.equal(stop.ended, true);
    await stopTaskWithProof(TASK, finishTask);
    removeTask(TASK);
    await stopTaskWithProof(TASK, finishTask);
    assert.deepEqual(readTaskResult(TASK).result.stop, stop);
  });

  it('stops the task also when its record cannot be written', async () => {
    await startTask();
    let folder = path.join(getSlotLedger().dir, 'results');
    fs.rmSync(folder, {
      recursive: true,
      force: true,
    });
    fs.mkdirSync(path.dirname(folder), { recursive: true });
    fs.writeFileSync(folder, '');
    try {
      let { structuredContent } = await stopTaskWithProof(TASK, cancelTask);
      assert.equal(structuredContent.stop.ended, true);
      assert.equal(getTask(TASK).status, 'cancelled');
    } finally {
      fs.rmSync(folder);
    }
  });
});

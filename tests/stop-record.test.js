// The durable record of a task that was stopped on request.
import { after, afterEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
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
const TASK = 'stopped-task';
const CHILD = 'stopped-child';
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

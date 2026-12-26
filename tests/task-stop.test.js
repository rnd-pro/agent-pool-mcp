import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { proveStop } from '../src/tools/task-stop.js';
import { processEnd, readProcessIdentity, readProcessTable } from '../src/operations/process-identity.js';

const IGNORE_TERM = "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);";

function spawnOwnChild(script) {
  let child = spawn(process.execPath, ['-e', script], { detached: true, stdio: 'ignore' });
  child.unref();
  return child;
}

async function waitFor(check, ms = 3000) {
  let until = Date.now() + ms;
  while (Date.now() < until) {
    if (check()) return true;
    await new Promise(resolve => setTimeout(resolve, 50));
  }
  return check();
}

describe('stop proof on a real child process', () => {
  it('reports alive for a process that ignores SIGTERM, then ended after SIGKILL', async () => {
    let child = spawnOwnChild(IGNORE_TERM);
    await waitFor(() => readProcessIdentity(child.pid) !== null);
    await new Promise(resolve => setTimeout(resolve, 300));
    let identity = readProcessIdentity(child.pid);
    let target = { pid: child.pid, identity, exists: true };
    try {
      process.kill(-child.pid, 'SIGTERM');
      let alive = await proveStop({ found: true, running: true, targets: [target] }, { timeoutMs: 400, pollMs: 50 });
      assert.equal(alive.ended, false);
      assert.equal(alive.processes[0].state, 'alive');
    } finally {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    }
    let ended = await proveStop({ found: true, running: true, targets: [target] }, { timeoutMs: 2000, pollMs: 50 });
    assert.equal(ended.ended, true);
    assert.equal(ended.processes[0].state, 'ended');
  });
});

describe('stop proof decisions', () => {
  it('never proves a task that is not in memory', async () => {
    let proof = await proveStop({ found: false, running: false, targets: [] }, { timeoutMs: 10 });
    assert.deepEqual(proof, { ended: false, reason: 'task_not_found', processes: [] });
  });

  it('does not prove a running task that has no recorded process', async () => {
    let proof = await proveStop({ found: true, running: true, targets: [] }, { timeoutMs: 10 });
    assert.equal(proof.ended, false);
    assert.equal(proof.reason, 'no_process_recorded');
  });

  it('proves a settled task that has no process left', async () => {
    let proof = await proveStop({ found: true, running: false, targets: [] }, { timeoutMs: 10 });
    assert.equal(proof.ended, true);
  });

  it('treats a PID with another start identity as ended and does not claim it alive', () => {
    let table = { rows: new Map([[4242, { pid: 4242, startedAt: 9_000_000, name: 'other' }]]) };
    let end = processEnd({ pid: 4242, identity: { pid: 4242, startedAt: 1000, name: 'mine' }, exists: true }, table, () => false);
    assert.equal(end.state, 'ended');
  });

  it('reports unknown, not ended, when a recorded process has no readable identity', () => {
    let end = processEnd({ pid: 4243, identity: null, exists: true }, readProcessTable(), () => false);
    assert.equal(end.state, 'unknown');
  });
});

describe('repeated stop keeps unproven processes', () => {
  it('does not prove a second stop while the first process still lives, and proves it after its real end', async () => {
    let { taskStore } = await import('../src/tools/task-store.js');
    let { stopTaskWithProof } = await import('../src/tools/task-stop.js');
    let child = spawnOwnChild(IGNORE_TERM);
    let taskId = `task-stop-test-${child.pid}`;
    let entry = { status: 'running', pid: child.pid, startedAt: Date.now(), cwd: process.cwd() };
    taskStore.set(taskId, entry);
    let stop = () => {
      entry.status = 'cancelled';
      entry.pid = null;
      return { content: [{ type: 'text', text: 'stopped' }] };
    };
    try {
      await waitFor(() => readProcessIdentity(child.pid) !== null);
      let first = await stopTaskWithProof(taskId, stop, {}, { timeoutMs: 300, pollMs: 50 });
      assert.equal(first.structuredContent.stop.ended, false);
      let second = await stopTaskWithProof(taskId, stop, {}, { timeoutMs: 300, pollMs: 50 });
      assert.equal(second.structuredContent.stop.ended, false);
    } finally {
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch (error) {
        if (error.code !== 'ESRCH') throw error;
      }
    }
    let third = await stopTaskWithProof(taskId, stop, {}, { timeoutMs: 2000, pollMs: 50 });
    assert.equal(third.structuredContent.stop.ended, true);
    taskStore.delete(taskId);
  });
});

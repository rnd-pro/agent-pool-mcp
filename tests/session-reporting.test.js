import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let oldPath;
let oldPortalConfigDir;
let tmpDir;

function writeFakeBinary(name, body) {
  let file = path.join(tmpDir, name);
  fs.writeFileSync(file, `#!/usr/bin/env node\n${body}\n`);
  fs.chmodSync(file, 0o755);
}

async function collectSessions(taskId, run) {
  let { createTask, removeTask, setNotifyCallback } = await import('../src/tools/results.js');
  let notified = [];
  setNotifyCallback((id, type, data) => {
    if (id === taskId && type === 'session') notified.push(data.sessionId);
  });
  createTask(taskId, 'hello', null, 'yolo', tmpDir, 'impl', null, null, null, null, null, {});
  try {
    await run();
  } finally {
    setNotifyCallback(null);
    removeTask(taskId);
  }
  return notified;
}

describe('session reporting for opencode and antigravity runs', () => {
  beforeEach(() => {
    oldPath = process.env.PATH;
    oldPortalConfigDir = process.env.PORTAL_CONFIG_DIR;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'session-reporting-test-'));
    process.env.PORTAL_CONFIG_DIR = tmpDir;
    writeFakeBinary('opencode', `
const args = process.argv.slice(2);
if (args[0] === 'session') { console.log('[]'); process.exit(0); }
console.log(JSON.stringify({ type: 'text', text: 'opencode answer', sessionID: 'ses-opencode-1' }));
`);
    writeFakeBinary('agy', `
const conversation_id = 'agy-session-1';
console.log(JSON.stringify({ event: 'init', conversation_id, init: { cwd: process.cwd(), tools: [] } }));
console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id, step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'agy answer' } }));
console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id, step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: '\\n' } }));
console.log(JSON.stringify({ event: 'result', result: { conversation_id, status: 'SUCCESS', response: 'agy answer\\n', num_turns: 1 } }));
`);
    process.env.PATH = `${tmpDir}${path.delimiter}${oldPath}`;
  });

  afterEach(() => {
    process.env.PATH = oldPath;
    if (oldPortalConfigDir === undefined) {
      delete process.env.PORTAL_CONFIG_DIR;
    } else {
      process.env.PORTAL_CONFIG_DIR = oldPortalConfigDir;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('reports the opencode session id at launch when resumed, and as the stream names it', async () => {
    let { runOpencodeStreaming } = await import('../src/runner/opencode-runner.js');
    let taskId = '3f9b6e4c-8a2d-4d7e-9b0f-7c1e3a4b5d6e';
    let notified = await collectSessions(taskId, () => runOpencodeStreaming({
      prompt: 'hello',
      cwd: tmpDir,
      timeout: 5,
      taskId,
      sessionId: 'ses-recorded-1',
    }));
    assert.deepEqual(notified, ['ses-recorded-1', 'ses-opencode-1']);
  });

  it('reports the antigravity session id as its init event names it', async () => {
    let { runAntigravityStreaming } = await import('../src/runner/antigravity-runner.js');
    let taskId = '4a0c7f5d-9b3e-4e8f-8c1a-8d2f4b5c6e7f';
    let notified = await collectSessions(taskId, () => runAntigravityStreaming({
      prompt: 'hello',
      cwd: tmpDir,
      timeout: 5,
      taskId,
      approvalMode: 'yolo',
    }));
    assert.deepEqual(notified, ['agy-session-1']);
  });
});

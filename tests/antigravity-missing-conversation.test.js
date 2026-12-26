import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const MISSING_CONVERSATION_ID = '00000000-0000-4000-8000-00000000dead';
const FALLBACK_PROMPT = 'FALLBACK BRIEF with the full context';

let oldPath;
let oldPortalConfigDir;
let tmpDir;
let callsLog;

function writeFakeAgy() {
  let file = path.join(tmpDir, 'agy');
  fs.writeFileSync(file, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
fs.appendFileSync(process.env.AGY_CALLS_LOG, JSON.stringify(args) + '\\n');
if (process.env.AGY_STDERR) {
  process.stderr.write(process.env.AGY_STDERR + '\\n');
  process.exit(1);
}
const CONVERSATION = 'fresh-conversation-1';
if (args.includes('--conversation')) {
  let id = args[args.indexOf('--conversation') + 1];
  let message = 'conversation "' + id + '" not found';
  console.log(JSON.stringify({ event: 'result', result: { conversation_id: id, status: 'ERROR', response: '', error: message, num_turns: 0 } }));
  process.stderr.write('error: ' + message + '\\n');
  process.exit(1);
}
console.log(JSON.stringify({ event: 'init', conversation_id: CONVERSATION, init: { cwd: process.cwd(), tools: [] } }));
console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: CONVERSATION, step_index: 0, state: 'DONE', step_type: 'user_input' } }));
console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: CONVERSATION, step_index: 1, state: 'ACTIVE', step_type: 'agent_response', text_delta: 'fresh answer' } }));
console.log(JSON.stringify({ event: 'step_update', step_update: { conversation_id: CONVERSATION, step_index: 1, state: 'DONE', step_type: 'agent_response', text_delta: '\\n' } }));
console.log(JSON.stringify({ event: 'result', result: { conversation_id: CONVERSATION, status: 'SUCCESS', response: 'fresh answer\\n', num_turns: 1 } }));
`);
  fs.chmodSync(file, 0o755);
}

function readCalls() {
  if (!fs.existsSync(callsLog)) return [];
  return fs.readFileSync(callsLog, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}

function runOptions(overrides = {}) {
  return {
    prompt: 'original prompt',
    fallbackPrompt: FALLBACK_PROMPT,
    cwd: tmpDir,
    timeout: 10,
    approvalMode: 'yolo',
    sessionId: MISSING_CONVERSATION_ID,
    ...overrides,
  };
}

describe('antigravity runs with a missing conversation', () => {
  beforeEach(() => {
    oldPath = process.env.PATH;
    oldPortalConfigDir = process.env.PORTAL_CONFIG_DIR;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-missing-conversation-'));
    callsLog = path.join(tmpDir, 'calls.jsonl');
    process.env.PORTAL_CONFIG_DIR = tmpDir;
    process.env.AGY_CALLS_LOG = callsLog;
    delete process.env.AGY_STDERR;
    writeFakeAgy();
    process.env.PATH = `${tmpDir}${path.delimiter}${oldPath}`;
  });

  afterEach(() => {
    process.env.PATH = oldPath;
    delete process.env.AGY_CALLS_LOG;
    delete process.env.AGY_STDERR;
    if (oldPortalConfigDir === undefined) {
      delete process.env.PORTAL_CONFIG_DIR;
    } else {
      process.env.PORTAL_CONFIG_DIR = oldPortalConfigDir;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('reports missing evidence without starting a new conversation', async () => {
    let { runAntigravityStreaming } = await import('../src/runner/antigravity-runner.js');
    let result = await runAntigravityStreaming(runOptions());

    let calls = readCalls();
    assert.equal(calls.length, 1);
    assert.ok(calls[0].includes('--conversation'));
    assert.equal(result.resumeFailure.evidence, 'missing_reported');
    assert.equal(result.resumeFailure.sessionId, MISSING_CONVERSATION_ID);
  });

  it('clears the pending wakes when the run ends', async () => {
    let { runAntigravityStreaming } = await import('../src/runner/antigravity-runner.js');
    let { createTask, removeTask } = await import('../src/tools/results.js');
    let { runControlFile } = await import('../src/runner/run-controls.js');
    let { requestWake } = await import('../src/runner/run-wakes.js');
    for (let sessionId of [MISSING_CONVERSATION_ID, null]) {
      let taskId = randomUUID();
      let controlFile = runControlFile(taskId);
      let wakeFile = path.join(path.dirname(controlFile), `${taskId}.wake-w1.json`);
      createTask(taskId, 'go', null, 'yolo', tmpDir);
      requestWake(controlFile, { wakeId: 'w1', message: 'Owner reply.' });
      assert.equal(fs.existsSync(wakeFile), true);
      await runAntigravityStreaming(runOptions({ sessionId, taskId }));
      removeTask(taskId);
      assert.equal(fs.existsSync(wakeFile), false, String(sessionId));
    }
  });

  it('does not restart for a failure that is not a missing conversation', async () => {
    process.env.AGY_STDERR = 'error: quota exceeded for this account';
    let { runAntigravityStreaming } = await import('../src/runner/antigravity-runner.js');
    let result = await runAntigravityStreaming(runOptions());

    assert.equal(readCalls().length, 1);
    assert.equal(result.exitCode, 1);
  });

  it('never passes a cwd flag, which the agy CLI does not define', async () => {
    let { runAntigravityStreaming } = await import('../src/runner/antigravity-runner.js');
    await runAntigravityStreaming(runOptions({ sessionId: null }));

    let calls = readCalls();
    assert.equal(calls.length, 1);
    assert.ok(!calls[0].some(arg => arg === '--cwd' || arg === '-cwd'));
  });
});

import { describe, it, beforeEach, afterEach } from 'node:test';
import { randomUUID } from 'node:crypto';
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

describe('session reporting', () => {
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

  it('believes a limit of the antigravity result, not a JSON line of its output', async () => {
    let { runAntigravityStreaming } = await import('../src/runner/antigravity-runner.js');
    let limitOf = async line => {
      writeFakeBinary('agy', `console.log(${JSON.stringify(JSON.stringify(line))}); process.exitCode = 1;`);
      return (await runAntigravityStreaming({ prompt: 'hello', cwd: tmpDir, timeout: 5, approvalMode: 'yolo' })).providerLimit;
    };
    let limit = 'HTTP 429, Retry-After: 7200';
    assert.equal(await limitOf({ type: 'error', message: limit }), undefined);
    assert.ok((await limitOf({ event: 'result', result: { status: 'ERROR', error: limit } })).until > Date.now());
  });

  for (let provider of ['kimi', 'opencode']) {
    it(`replaces a missing ${provider} session once with the full brief and same grants`, async t => {
      let { selectStreamingRunner } = await import('../src/runner/provider-runners.js');
      let { getTask } = await import('../src/tools/results.js');
      let taskId = randomUUID();
      let runner = selectStreamingRunner(provider, taskId);
      let portal = process.env.PORTAL_MCP_URL;
      process.env.PORTAL_MCP_URL = 'http://127.0.0.1:1/mcp';
      t.after(() => {
        if (portal === undefined) delete process.env.PORTAL_MCP_URL;
        else process.env.PORTAL_MCP_URL = portal;
      });
      writeFakeBinary(provider, `
let fs = require('node:fs');
let args = process.argv.slice(2);
let env = process.env;
let kimi = args.includes('-p');
let config = JSON.parse(fs.readFileSync(kimi ? env.KIMI_CODE_HOME + '/mcp.json' : env.OPENCODE_CONFIG));
let endpoint = kimi ? config.mcpServers['agent-portal-chat'] : config.mcp['agent-portal'];
let guarded = kimi ? env.KIMI_MODEL_THINKING_EFFORT === 'high' : config.permission.edit === 'deny';
let scoped = endpoint.headers['X-Agent-Portal-Task-Secret'] === 'fixture-grant'
  && env.AGENT_PORTAL_TASK_SECRET === 'fixture-grant'
  && endpoint.url.endsWith('?chatId=chat-test') && guarded && args.includes('fixture-model');
let prompt = kimi ? args[1] : args.at(-1);
let resume = args.includes(kimi ? '-S' : '--session');
fs.appendFileSync('attempts', JSON.stringify({ scoped, resume, prompt }) + '\\n');
if (resume) {
  if (kimi) process.stderr.write('Session "lost" not found');
  else {
    let error = { data: { message: 'Session not found: lost' } };
    console.log(JSON.stringify({ type: 'error', error }));
  }
  process.exitCode = 1;
} else if (kimi) {
  console.log(JSON.stringify({ role: 'assistant', content: 'answer' }));
  process.stdout.write(JSON.stringify({ role: 'meta', type: 'session.resume_hint', session_id: 'new' }));
} else {
  process.stdout.write(JSON.stringify({ type: 'text', sessionID: 'new', text: 'answer' }));
}
`);
      let sessions = await collectSessions(taskId, async () => {
        let result = await runner({
          cwd: tmpDir,
          prompt: 'delta',
          fallbackPrompt: 'complete',
          teamInstructions: 'policy',
          sessionId: 'lost',
          taskId,
          model: 'fixture-model',
          taskSecret: 'fixture-grant',
          chat_id: 'chat-test',
          thinkingEffort: 'high',
          runGuard: { readOnly: true },
          timeout: 5,
        });
        assert.equal(result.exitCode, 0);
        assert.equal(result.response, 'answer');
        assert.equal(result.sessionId, 'new');
        assert.deepEqual(result.errors, []);
        let events = getTask(taskId).liveEvents;
        assert.equal(events.filter(event => event.content?.startsWith('[RECOVER]')).length, 1);
        assert.equal(events.filter(event => event.type === 'error').length, 0);
        assert.equal(events.filter(event => event.role === 'assistant').length, 1);
      });
      assert.deepEqual(sessions, ['lost', 'new']);
      let log = fs.readFileSync(path.join(tmpDir, 'attempts'), 'utf8').trim();
      assert.deepEqual(log.split('\n').map(line => JSON.parse(line)), [
        { scoped: true, resume: true, prompt: 'policy\n\nTask:\ndelta' },
        { scoped: true, resume: false, prompt: 'policy\n\nTask:\ncomplete' },
      ]);
    });
  }

  for (let provider of ['codex', 'claude', 'antigravity']) {
    it(`never replays an uncertain ${provider} resume`, async () => {
      let { selectStreamingRunner } = await import('../src/runner/provider-runners.js');
      let run = selectStreamingRunner(provider);
      let cli = provider === 'antigravity' ? 'agy' : provider;
      let attempts = path.join(tmpDir, 'attempts');
      writeFakeBinary(cli, `
let fs = require('node:fs');
let mode = fs.readFileSync('scenario', 'utf8');
let id = mode === 'unrelated' ? 'other' : 'lost';
let cli = ${JSON.stringify(cli)};
fs.appendFileSync('attempts', process.argv.includes('lost') ? 'R' : 'F');
if (mode === 'mixed') console.error('Permission denied');
if (cli === 'claude') {
  if (mode === 'started') {
    let tool = { type: 'tool_use', id: 'step', name: 'Read', input: {} };
    console.log(JSON.stringify({ type: 'assistant', message: { content: [tool] } }));
  }
  process.stdout.write(JSON.stringify({
    type: 'result', is_error: true, session_id: id, startup_failure_reason: 'resume_target_not_found',
  }));
} else if (cli === 'agy') {
  if (mode === 'started') {
    let step = { conversation_id: id, state: 'ACTIVE', step_type: 'tool' };
    console.log(JSON.stringify({ event: 'step_update', step_update: step }));
  }
  process.stderr.write('error: conversation "' + id + '" not found');
} else {
  if (mode === 'started') {
    let item = { type: 'command_execution', status: 'completed', command: 'pwd', exit_code: 0 };
    console.log(JSON.stringify({ type: 'item.completed', item }));
  }
  process.stderr.write('Error: thread/resume: thread/resume failed: no rollout found for thread id '
    + id + ' (code -32600)');
}
process.exitCode = 1;
`);
      for (let mode of ['unrelated', 'mixed', 'started']) {
        fs.writeFileSync(path.join(tmpDir, 'scenario'), mode);
        fs.writeFileSync(attempts, '');
        let result = await run({ sessionId: 'lost', cwd: tmpDir, prompt: 'resume', timeout: 5 });
        assert.equal(fs.readFileSync(attempts, 'utf8'), 'R', mode);
        assert.equal(result.exitCode, 1);
        assert.ok(result.errors.length);
      }
    });
  }

  it('preserves a second failure and never retries an ambiguous or started run', async () => {
    let { runOpencodeStreaming } = await import('../src/runner/opencode-runner.js');
    writeFakeBinary('opencode', `
let args = process.argv.slice(2);
let mode = args.at(-1);
require('node:fs').appendFileSync('attempts', args.includes('--session') ? 'R' : 'F');
if (mode === 'started') console.log(JSON.stringify({ type: 'tool_call', name: 'write' }));
let id = mode === 'unrelated' ? 'other' : 'lost';
process.stderr.write('Error: Session not found: ' + id);
process.exitCode = 1;
`);
    for (let prompt of ['started', 'unrelated', 'retry']) {
      let result = await runOpencodeStreaming({ prompt, sessionId: 'lost', cwd: tmpDir, timeout: 5 });
      assert.equal(result.exitCode, 1);
      assert.match(result.errors.join(' '), /Session not found/);
    }
    assert.equal(fs.readFileSync(path.join(tmpDir, 'attempts'), 'utf8'), 'RRRF');
  });
});

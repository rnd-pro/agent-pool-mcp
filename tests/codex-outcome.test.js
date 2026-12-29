import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { it } from 'node:test';
import { codexSnapshot, normalizeCodexEvent } from '../src/runner/codex-stream-events.js';
import { recordRateLimitFromResult } from '../src/runner/process-manager.js';
import { readTaskResult } from '../src/runner/result-store.js';
import { getSlotLedger } from '../src/runner/slot-ledger.js';
import { isFailedRunResult } from '../src/runner/run-result.js';
import {
  completeTask, createTask, formatTaskResult, removeTask, updateTaskResult,
} from '../src/tools/results.js';

const THREAD = '12345678-1234-1234-1234-123456789abc';
const STAMP = '2026-12-26T04:25:17.174Z';
const START = Date.parse(STAMP) - 100;
const FINAL = 'Plan\nWORKFLOW_RESULT: needs_follow_up';
const EVENTS = [
  { type: 'thread.started', thread_id: THREAD },
  { type: 'turn.started' },
  { type: 'item.completed', item: {
    type: 'agent_message', phase: 'commentary', text: 'WAIT_FOR: self | stale\nWORKFLOW_RESULT: completed',
  } },
  { type: 'item.completed', item: { type: 'agent_message', phase: 'final_answer', text: FINAL } },
  { type: 'turn.completed' },
];
const GUARD = 'Command blocked by PreToolUse hook: [agent-pool run guard] The orchestrate stage plans '
  + 'and delegates; it does not execute. Only read-only shell commands run here. Use the next stage.'
  + ' Command: echo HTTP 429';
const FAILURE = 'exec_command failed: CreateProcess { message: "Rejected: command not permitted" }';
const SPAN = 'code_mode.grpc.callback{session.id=session execution.id=exec cell.id=2 invocation.id=one}'
  + `:code_mode.broker.invoke_tool{conversation.id=${THREAD} cell.id=2 runtime_tool_call_id="tool-4" `
  + 'tool_name="exec_command"}';
const ANALYTICS = STAMP + ' WARN codex_analytics::client: events failed with status 400 Bad Request: {\n'
  + '  "error":{"message":"invalid event","type":"invalid_request_error"}\n}';

function trace(message) {
  let event = (name, nested) => STAMP + ' INFO ' + (nested ? SPAN : 'session_loop{thread_id=test}')
    + `: codex_otel.trace_safe: event.name="codex.${name}" conversation.id=${THREAD} turn_id="turn" `
    + (nested ? 'call_id="inner" tool_name="exec_command" tool_source="code_mode"'
      : 'call_id="outer" tool_name="exec" tool_source="direct"');
  return [
    event('tool_call_received', false),
    event('code_mode.nested_tool_dispatched', true),
    STAMP + ' ERROR ' + SPAN + ': codex_core::tools::router: error=' + message,
    event('tool_result_ready', true),
    event('tool_result_ready', false),
  ].join('\n');
}

function session(t) {
  let previous = process.env.CODEX_HOME;
  let root = fs.mkdtempSync(path.join(os.tmpdir(), 'turn-evidence-'));
  process.env.CODEX_HOME = root;
  t.after(() => {
    if (previous === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = previous;
    fs.rmSync(root, { recursive: true });
  });
  let dir = path.join(root, 'sessions', '2026', '12', '26');
  fs.mkdirSync(dir, { recursive: true });
  let file = path.join(dir, `rollout-test-${THREAD}.jsonl`);
  let boundary = type => ({ type: 'event_msg', timestamp: STAMP, payload: { type, turn_id: 'turn' } });
  return (text, timestamp = STAMP, extra = []) => {
    let record = {
      type: 'response_item', timestamp,
      payload: {
        type: 'custom_tool_call_output', call_id: 'outer',
        output: [text, ...extra].map(value => ({ type: 'input_text', text: value })),
      },
    };
    let rows = [boundary('task_started'), record, boundary('task_complete')];
    fs.writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n'));
  };
}

function snapshot(stderrData = '', exit = {}, events = EVENTS) {
  return codexSnapshot(events, START, null, { code: 0, stderrData, ...exit });
}

function failed(result) {
  assert.ok(isFailedRunResult(result));
  assert.ok(result.errors.length);
  assert.equal(result.outcome.workflowResult, null);
}

it('keeps the final answer when only MCP session deletion failed', () => {
  let line = STAMP + ' ERROR rmcp::transport::streamable_http_client: fail to delete session:'
    + ' Client error: HTTP request failed: error sending request for url (http://localhost/mcp?chatId=private)';
  let result = snapshot(line);
  assert.deepEqual(result.errors, []);
  assert.equal(result.outcome.workflowResult, 'needs_follow_up');
  assert.match(result.warnings[0], /MCP session cleanup failed/);
  assert.doesNotMatch(result.warnings[0], /chatId/);
  failed(snapshot(line, { code: null, signal: 'SIGTERM' }));
  failed(snapshot(line, {}, EVENTS.slice(0, -1)));
  failed(snapshot(line.replace('delete', 'create')));
  failed(snapshot(line + '\ntransport failed'));
});

it('reads CreateProcess proof through the production session filter, excluding commentary', t => {
  let write = session(t);
  let stderr = ANALYTICS + '\n' + trace(FAILURE);
  let proof = 'Script error:\n' + FAILURE;
  write(proof);
  let result = snapshot(stderr);
  assert.deepEqual(result.errors, []);
  assert.equal(result.warnings.length, 2);
  assert.equal(result.response, FINAL);
  assert.equal(result.outcome.workflowResult, 'needs_follow_up');
  assert.deepEqual(result.outcome.tools, [
    { name: 'exec_command', callId: 'inner', parentCallId: 'outer', status: 'failed' },
  ]);
  failed(snapshot(stderr.replace('\n}', '\ninvalid\n}')));
  failed(snapshot(stderr.replace('not permitted', 'different')));
  failed(snapshot(stderr, { code: 1 }));
  failed(snapshot(stderr, {}, EVENTS.slice(0, -1)));
  write(proof, new Date(START - 1).toISOString());
  failed(snapshot(stderr));
  write('unrelated');
  failed(snapshot(stderr));
});

it('requires one dispatch and result for a shortened denial in the same outer call and turn', t => {
  let write = session(t);
  let short = GUARD.slice(0, 100);
  let stderr = trace(GUARD);
  for (let output of ['Script error:\n' + GUARD, short]) {
    write(output);
    let result = snapshot(stderr);
    assert.deepEqual(result.errors, []);
    assert.equal(result.outcome.tools[0].status, 'denied');
    assert.match(result.warnings[0], /run guard blocked/);
    assert.doesNotMatch(JSON.stringify(result), /HTTP 429/);
    assert.equal(recordRateLimitFromResult(result, 'codex'), false);
    for (let broken of [
      stderr + '\n' + stderr,
      stderr.replace('call_id="inner"', 'call_id="foreign"'),
      stderr.replaceAll('turn_id="turn"', 'turn_id="previous"'),
      stderr.replaceAll(THREAD, randomUUID()),
      stderr + '\n' + STAMP + ' ERROR codex_core::transport: failure',
    ]) {
      let rejected = snapshot(broken);
      failed(rejected);
      assert.equal(recordRateLimitFromResult(rejected, 'codex'), false);
    }
    failed(snapshot(stderr, { code: 1 }));
    failed(snapshot(stderr, {}, EVENTS.slice(0, -1)));
  }
  failed(snapshot(stderr.split('\n')[2]));
  failed(snapshot(stderr.replace('tool-4', 'different')));
  failed(snapshot(stderr.replace('invocation.id=one', 'invocation.id=other')));
  failed(snapshot(stderr.replaceAll('call_id="outer"', 'call_id="another"')));
  write(short, STAMP, [short]);
  failed(snapshot(stderr));
  write(short, '2026-12-26T04:25:19.000Z');
  failed(snapshot(stderr));
  write('missing');
  failed(snapshot(stderr));
});

it('keeps real transport, process, protocol and quota failures distinct from tool text', () => {
  let direct = STAMP + ' ERROR codex_core::tools::router: error=' + FAILURE;
  let transport = snapshot(direct + '\nError: transport failed');
  failed(transport);
  assert.match(transport.errors.join('\n'), /transport failed/);
  failed(snapshot('', { code: null }));
  failed(snapshot('', { signal: 'SIGTERM' }));
  failed(snapshot('', { timeout: 'ceiling' }, EVENTS.slice(0, -1)));
  let cleanedUp = snapshot('', { code: null, signal: 'SIGTERM', timeout: 'ceiling' });
  assert.deepEqual(cleanedUp.errors, []);
  assert.equal(cleanedUp.outcome.workflowResult, 'needs_follow_up');
  failed(snapshot('', {}, [...EVENTS, { type: 'turn.started' }]));
  failed(snapshot('', {}, [...EVENTS, { type: 'turn.failed', message: 'stopped' }]));
  let quota = snapshot('', {}, [{ type: 'turn.failed', message: 'HTTP 429 Too Many Requests' }]);
  failed(quota);
  assert.equal(recordRateLimitFromResult(quota, 'codex'), true);
});

it('takes the output of a failed tool with it, up to the next log entry or error line', () => {
  let router = STAMP + ' ERROR codex_core::tools::router: error=';
  for (let text of [
    'exec_command failed: exit status 1:\nline one\nline two',
    'write_stdin failed: test log:\nHTTP 429 Too Many Requests\nmore output',
    'exec_command failed: CreateProcess { message: "No such file\nwhile running: ls" }',
  ]) {
    let result = snapshot(router + text);
    assert.deepEqual(result.errors, [], text);
    assert.equal(result.outcome.tools.length, 1);
    assert.equal(isFailedRunResult(result), false);
    for (let end of ['Error: transport failed', 'error=transport failed', STAMP + ' ERROR codex_core::transport: transport failed']) {
      let broken = snapshot(`${router}${text}\n${end}`);
      failed(broken);
      assert.match(broken.errors.join(), /transport failed/);
    }
  }
});

it('settles once after a soft timeout and reopens the identical outcome after restart', t => {
  session(t)('Script error:\n' + GUARD);
  for (let [status, exit] of [['done', {}], ['error', { code: null, signal: 'SIGTERM' }]]) {
    let taskId = randomUUID();
    let pending = codexSnapshot(EVENTS.slice(0, -1), START, null);
    createTask(taskId, 'Review', null, 'plan');
    completeTask(taskId, { ...pending, exitCode: null, softTimeout: true });
    let read = () => formatTaskResult(taskId, { structured: true }).structuredContent;
    assert.equal(read().status, 'running');
    assert.equal(readTaskResult(taskId), null);
    let result = snapshot(trace(GUARD), exit);
    updateTaskResult(taskId, result);
    updateTaskResult(taskId, snapshot('Error: duplicate result'));
    assert.equal(read().status, status);
    assert.deepEqual(read().result.outcome, result.outcome);
    removeTask(taskId);
    assert.deepEqual(read().result.outcome, result.outcome);
    let record = execFileSync(process.execPath, ['--input-type=module', '-e', `
      import { readTaskResult } from './src/runner/result-store.js';
      let [, id, dir] = process.argv;
      console.log(JSON.stringify(readTaskResult(id, { dir })));
    `, taskId, getSlotLedger().dir], { encoding: 'utf8' });
    let restored = JSON.parse(record);
    assert.equal(restored.status, status);
    assert.deepEqual(restored.result.outcome, result.outcome);
    assert.doesNotMatch(record, /duplicate result|HTTP 429/);
  }
});

it('reads the live child stream, session output and final marker through one runner close', async t => {
  let { runCodexStreaming } = await import('../src/runner/codex-runner.js');
  session(t)('Script error:\n' + FAILURE);
  let home = process.env.CODEX_HOME;
  let oldPath = process.env.PATH;
  t.after(() => { process.env.PATH = oldPath; });
  let file = path.join(home, 'sessions', '2026', '12', '26', `rollout-test-${THREAD}.jsonl`);
  let fixture = `#!/usr/bin/env node
let fs = require('node:fs');
let file = ${JSON.stringify(file)};
let now = new Date().toISOString();
let log = fs.readFileSync(file, 'utf8').replaceAll('${STAMP}', now);
fs.writeFileSync(file, log);
process.stderr.write(${JSON.stringify(trace(FAILURE))}.replaceAll('${STAMP}', now));
process.stdout.write(${JSON.stringify(EVENTS.map(event => JSON.stringify(event)).join('\n'))});
`;
  fs.writeFileSync(path.join(home, 'codex'), fixture, { mode: 0o755 });
  process.env.PATH = home + path.delimiter + oldPath;
  let result = await runCodexStreaming({ prompt: 'Review', cwd: home, approvalMode: 'plan', timeout: 5 });
  assert.deepEqual(result.errors, []);
  assert.equal(result.response, FINAL);
  assert.equal(result.outcome.tools[0].callId, 'inner');
  assert.equal(result.outcome.workflowResult, 'needs_follow_up');
});

it('retains distinct equal commands and keeps a blocked business result separate', () => {
  let item = id => ({
    type: 'item.completed',
    item: { id, type: 'command_execution', command: 'pwd', status: 'failed', exit_code: 2 },
  });
  let answer = { type: 'agent_message', phase: 'final_answer', text: 'WORKFLOW_RESULT: blocked' };
  let events = [
    ...EVENTS.slice(0, 2), item('a'), item('b'),
    { type: 'item.completed', item: answer }, { type: 'turn.completed' },
  ];
  let result = snapshot('', {}, events);
  assert.equal(isFailedRunResult(result), false);
  assert.equal(result.outcome.workflowResult, 'blocked');
  assert.deepEqual(result.outcome.tools.map(tool => tool.callId), ['a', 'b']);
  assert.ok(result.outcome.tools.every(tool => tool.status === 'failed'));
});

it('shortens stderr texts and takes the task secret out of them', () => {
  let secret = 'task-secret-value';
  let result = snapshot(`Error: refused ${secret}\n${'Error: transport failed\n'.repeat(500)}`, { taskSecret: secret });
  failed(result);
  assert.match(result.errors[0], /^Error: refused \[redacted\]\n/);
  assert.ok(result.errors.join('').length <= 2000);
  assert.doesNotMatch(JSON.stringify(result), new RegExp(secret));
});

it('sees a limit behind the shortened text, and shortens and redacts error events too', () => {
  let secret = 'task-secret-value';
  let noise = 'Error: something noisy happened\n'.repeat(200);
  let limited = snapshot(`${noise}Error: HTTP 429 Too Many Requests\n${noise}`, { code: 1 }, EVENTS.slice(0, 2));
  assert.equal(limited.errors.length, 2);
  assert.match(limited.errors[1], /^HTTP 429/);
  assert.ok(limited.errors.every(text => text.length <= 2000));
  assert.equal(recordRateLimitFromResult(limited, 'codex'), true);
  let message = `refused ${secret} ${'x'.repeat(1e5)}`;
  let event = snapshot('', { code: 1, taskSecret: secret }, [{ type: 'turn.failed', message }]);
  failed(event);
  assert.match(event.errors[0], /^refused \[redacted\]/);
  assert.ok(event.errors.join('').length <= 2000);
  assert.doesNotMatch(JSON.stringify(event), new RegExp(secret));
});

it('shortens and redacts a live error event like the error of the result', () => {
  let secret = 'fixture-task-identity';
  let text = `refused ${secret} ${'transport failed '.repeat(500)}`;
  for (let event of [{ message: text }, { error: text }, { error: { message: text } }]) {
    let live = normalizeCodexEvent({ type: 'error', ...event }, 0, secret);
    assert.match(live.message, /refused \[redacted\]/);
    assert.doesNotMatch(live.message, new RegExp(secret));
    assert.ok(live.message.length <= 2000);
    assert.equal(live.error, live.message);
  }
  assert.equal(normalizeCodexEvent({ type: 'error', message: 'stream disconnected' }, 0).message, 'stream disconnected');
});

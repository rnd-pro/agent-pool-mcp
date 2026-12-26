import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resetConfig } from '../src/runner/config.js';
import { codexSnapshot, codexTurnDiagnostics } from '../src/runner/codex-stream-events.js';

const CATALOG_FAILURE = '2026-12-19T10:51:23.880996Z ERROR codex_models_manager::manager: '
  + 'failed to refresh available models: unexpected status 401 Unauthorized: expired, url: private';

let oldPath;
let oldArgsFile;
let oldEnvFile;
let oldStderr;
let oldPortalMcpUrl;
let oldRunnerMode;
let oldAgentPoolNpmCache;
let oldCwd;
let tmpDir;

describe('codex runner', () => {
  beforeEach(() => {
    oldPath = process.env.PATH;
    oldArgsFile = process.env.CODEX_RUNNER_ARGS_FILE;
    oldEnvFile = process.env.CODEX_RUNNER_ENV_FILE;
    oldStderr = process.env.CODEX_RUNNER_STDERR;
    oldPortalMcpUrl = process.env.PORTAL_MCP_URL;
    oldRunnerMode = process.env.CODEX_RUNNER_MODE;
    oldAgentPoolNpmCache = process.env.AGENT_POOL_NPM_CACHE;
    oldCwd = process.cwd();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-runner-test-'));

    let binPath = path.join(tmpDir, 'codex');
    fs.writeFileSync(binPath, `#!/usr/bin/env node
const fs = require('node:fs');
if (process.env.CODEX_RUNNER_ARGS_FILE) {
  fs.writeFileSync(process.env.CODEX_RUNNER_ARGS_FILE, JSON.stringify(process.argv.slice(2)));
}
if (process.env.CODEX_RUNNER_ENV_FILE) {
  fs.writeFileSync(process.env.CODEX_RUNNER_ENV_FILE, JSON.stringify({
    NPM_CONFIG_CACHE: process.env.NPM_CONFIG_CACHE || null,
    npm_config_cache: process.env.npm_config_cache || null,
    runGuard: process.env.AGENT_POOL_RUN_GUARD || null,
    taskIdentityPreserved: process.env.AGENT_PORTAL_TASK_SECRET === 'fixture-task-identity'
  }));
}
if (process.env.CODEX_RUNNER_STDERR) {
  process.stderr.write(process.env.CODEX_RUNNER_STDERR);
}
const missingSessionError = 'Error: thread/resume: thread/resume failed: '
  + 'no rollout found for thread id stale-thread (code -32600)';
if (process.env.CODEX_RUNNER_MODE === 'failure-exit') {
  process.exit(2);
} else if (process.env.CODEX_RUNNER_MODE === 'missing-rollout-on-resume'
  && process.argv.includes('resume')) {
  process.stderr.write(missingSessionError);
  process.exit(1);
} else if (['resume-other-error', 'resume-tool-before-error']
  .includes(process.env.CODEX_RUNNER_MODE)) {
  if (process.env.CODEX_RUNNER_MODE === 'resume-tool-before-error') {
    console.log(JSON.stringify({
      type: 'item.started', item: { type: 'command_execution', command: 'pwd' },
    }));
    process.stderr.write(missingSessionError);
  } else {
    process.stderr.write('Error: unexpected failure');
  }
  process.exit(1);
} else if (process.env.CODEX_RUNNER_MODE === 'bootstrap-stall') {
  console.log(JSON.stringify({ type: 'session_meta', payload: {} }));
  console.log(JSON.stringify({ type: 'event_msg', payload: { type: 'task_started' } }));
  setInterval(() => {}, 1000);
} else if (process.env.CODEX_RUNNER_MODE === 'stderr-after-start') {
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thread-test' }));
  setInterval(() => process.stderr.write('still waiting on stderr\\n'), 50);
} else if (process.env.CODEX_RUNNER_MODE === 'silent-after-start') {
  console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thread-test' }));
  setInterval(() => {}, 1000);
} else if (process.env.CODEX_RUNNER_MODE === 'follow-up-plan') {
  console.log(JSON.stringify({ type: 'turn.started' }));
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', phase: 'commentary', text: 'Inspecting' } }));
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'command_execution', status: 'failed', exit_code: 1 } }));
  console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', phase: 'final_answer', text: '{"status":"needs_follow_up","plan":"Delegate implementation"}' } }));
  console.log(JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 2 } }));
} else if (['structured-error', 'failed-turn', 'missing-turn', 'missing-response', 'unfinished-turn'].includes(process.env.CODEX_RUNNER_MODE)) {
  const mode = process.env.CODEX_RUNNER_MODE;
  console.log(JSON.stringify({ type: 'turn.started' }));
  if (mode !== 'missing-response') {
    console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Codex response' } }));
  }
  if (mode === 'structured-error') console.log(JSON.stringify({ type: 'error', message: 'Structured failure' }));
  if (mode === 'failed-turn') console.log(JSON.stringify({ type: 'turn.failed', error: { message: 'Turn failed' } }));
  else if (mode !== 'missing-turn') console.log(JSON.stringify({ type: 'turn.completed' }));
  if (mode === 'unfinished-turn') console.log(JSON.stringify({ type: 'turn.started' }));
} else {
  const events = [
    { type: 'thread.started', thread_id: 'thread-test' },
    { type: 'item.completed', item: { type: 'command_execution', command: 'pwd', aggregated_output: 'ok', exit_code: 0, status: 'completed' } },
    { type: 'item.completed', item: { type: 'agent_message', text: 'Codex response' } },
    { type: 'turn.completed', usage: { input_tokens: 1, cached_input_tokens: 0, output_tokens: 2, reasoning_output_tokens: 3 } }
  ];
  for (const event of events) console.log(JSON.stringify(event));
}
`);
    fs.chmodSync(binPath, 0o755);
    process.env.PATH = `${tmpDir}${path.delimiter}${oldPath}`;
  });

  afterEach(() => {
    process.env.PATH = oldPath;
    if (oldArgsFile === undefined) {
      delete process.env.CODEX_RUNNER_ARGS_FILE;
    } else {
      process.env.CODEX_RUNNER_ARGS_FILE = oldArgsFile;
    }
    if (oldEnvFile === undefined) {
      delete process.env.CODEX_RUNNER_ENV_FILE;
    } else {
      process.env.CODEX_RUNNER_ENV_FILE = oldEnvFile;
    }
    if (oldStderr === undefined) {
      delete process.env.CODEX_RUNNER_STDERR;
    } else {
      process.env.CODEX_RUNNER_STDERR = oldStderr;
    }
    if (oldPortalMcpUrl === undefined) {
      delete process.env.PORTAL_MCP_URL;
    } else {
      process.env.PORTAL_MCP_URL = oldPortalMcpUrl;
    }
    if (oldRunnerMode === undefined) {
      delete process.env.CODEX_RUNNER_MODE;
    } else {
      process.env.CODEX_RUNNER_MODE = oldRunnerMode;
    }
    if (oldAgentPoolNpmCache === undefined) {
      delete process.env.AGENT_POOL_NPM_CACHE;
    } else {
      process.env.AGENT_POOL_NPM_CACHE = oldAgentPoolNpmCache;
    }
    process.chdir(oldCwd);
    resetConfig();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('runs codex exec --json and parses JSONL events', async () => {
    let argsFile = path.join(tmpDir, 'args.json');
    process.env.CODEX_RUNNER_ARGS_FILE = argsFile;

    let { runCodexStreaming } = await import('../src/runner/codex-runner.js');
    let result = await runCodexStreaming({ prompt: 'hello', cwd: tmpDir, timeout: 5 });

    assert.equal(result.exitCode, 0);
    assert.equal(result.sessionId, 'thread-test');
    assert.equal(result.response, 'Codex response');
    assert.equal(result.stats.tokens.total, 3);
    assert.deepEqual(result.toolCalls, [{ id: 'codex-event-1', name: 'shell', args: { command: 'pwd' } }]);
    assert.equal(result.toolResults[0].id, result.toolCalls[0].id);

    let args = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
    assert.deepEqual(args.slice(0, 7), ['-a', 'never', 'exec', '--json', '--skip-git-repo-check', '-s', 'danger-full-access']);
    assert.match(args.at(-1), /hello$/);
  });

  it('passes a writable npm cache to Codex child processes', async () => {
    let envFile = path.join(tmpDir, 'env.json');
    let npmCache = path.join(tmpDir, 'npm-cache');
    process.env.CODEX_RUNNER_ENV_FILE = envFile;
    process.env.AGENT_POOL_NPM_CACHE = npmCache;

    let { runCodexStreaming } = await import('../src/runner/codex-runner.js');
    await runCodexStreaming({ prompt: 'hello', cwd: tmpDir, timeout: 5 });

    let env = JSON.parse(fs.readFileSync(envFile, 'utf8'));
    assert.equal(env.NPM_CONFIG_CACHE, npmCache);
    assert.equal(env.npm_config_cache, npmCache);
    fs.writeFileSync(path.join(env.NPM_CONFIG_CACHE, 'probe'), 'ok');
  });

  it('filters Codex stdin notice out of final errors', async () => {
    process.env.CODEX_RUNNER_STDERR = 'Reading additional input from stdin...\n';

    let { runCodexStreaming } = await import('../src/runner/codex-runner.js');
    let result = await runCodexStreaming({ prompt: 'hello', cwd: tmpDir, timeout: 5 });

    assert.deepEqual(result.errors, []);
  });

  it('keeps the follow-up answer and a safe warning after a recovered catalog 401', async () => {
    process.env.CODEX_RUNNER_MODE = 'follow-up-plan';
    process.env.CODEX_RUNNER_STDERR = `${CATALOG_FAILURE}\nReading additional input from stdin...\n`;
    let { runCodexStreaming } = await import('../src/runner/codex-runner.js');
    let result = await runCodexStreaming({ prompt: 'hello', cwd: tmpDir, timeout: 5 });
    assert.equal(result.exitCode, 0);
    assert.deepEqual(result.errors, []);
    assert.match(result.response, /needs_follow_up/);
    assert.match(result.warnings[0], /catalog.*401/);
    assert.doesNotMatch(JSON.stringify(result), /private/);
  });

  it('never uses the catalog exception for failed, incomplete or unrelated diagnostics', () => {
    let answer = { type: 'item.completed', item: { type: 'agent_message', text: 'Done' } };
    let complete = { type: 'turn.completed' };
    let success = [answer, complete];
    for (let [events, code, stderr] of [
      [success, 1, CATALOG_FAILURE],
      [success, null, CATALOG_FAILURE],
      [[answer], 0, CATALOG_FAILURE],
      [[complete], 0, CATALOG_FAILURE],
      [[{ ...answer, item: { ...answer.item, phase: 'commentary' } }, complete], 0, CATALOG_FAILURE],
      [[answer, { type: 'turn.failed' }], 0, CATALOG_FAILURE],
      [[...success, { type: 'error', message: 'denied' }], 0, CATALOG_FAILURE],
      [success, 0, `${CATALOG_FAILURE}\n401 Unauthorized`],
      [success, 0, CATALOG_FAILURE.replace('models_manager::manager', 'core::session')],
      [success, 0, CATALOG_FAILURE.replace('401', '403')],
    ]) {
      let result = codexTurnDiagnostics(events, stderr, code);
      assert.ok(result.errors.length, JSON.stringify({ events, code, stderr }));
      assert.equal(result.warnings, undefined);
    }
  });

  it('does not fail a completed turn for timestamped Codex tracing and bounded multiline tool logs', () => {
    let events = [
      { type: 'turn.started' },
      { type: 'item.completed', item: { type: 'agent_message', text: 'WORKFLOW_RESULT: completed' } },
      { type: 'turn.completed', usage: {} },
    ];
    let stamp = '2026-12-25T23:42:10.261816Z';
    let trace = [
      stamp + ' INFO codex.exec{otel.kind="internal"}: codex_cloud_config::service: Cloud config bundle load completed (none)',
      stamp + ' WARN app_server.request{otel.kind="server"}: codex_skills::interface: ignoring icon path',
      stamp + ' INFO code_mode.grpc.callback{session.id=example}: tool finished output=Wall time: 0.10 seconds',
      'Output:',
      '  {"ok":true,"recorded":true}',
      ' terminal.type=dumb model=gpt-example slug=gpt-example',
      stamp + ' INFO session_loop{thread_id=example}: tool response code=example',
      ' output=Script completed',
      ' terminal.type=dumb model=gpt-example slug=gpt-example',
    ].join('\n');
    assert.deepEqual(codexTurnDiagnostics(events, trace, 0).errors, []);
    for (let failure of [
      'Error: unexpected failure',
      stamp + ' ERROR codex_core::session: transport failed',
      stamp + ' INFO code_mode.grpc.callback{session.id=example}: incomplete output\nError: unexpected failure',
    ]) {
      assert.ok(codexTurnDiagnostics(events, trace + '\n' + failure, 0).errors.length, failure);
    }
    assert.ok(codexTurnDiagnostics(events, trace, 1).errors.length);
    assert.ok(codexTurnDiagnostics(events.slice(0, 2), trace, 0).errors.length);
    assert.ok(codexTurnDiagnostics([...events, { type: 'turn.failed', message: 'failed' }], trace, 0).errors.length);
  });

  it('retains recovered diagnostics without failing a completed turn', async () => {
    let { runCodexStreaming } = await import('../src/runner/codex-runner.js');
    for (let diagnostic of [
      '2026-12-16T12:00:00.000Z WARN codex_core::shell_snapshot: Failed to create shell snapshot',
      'Error: apply_patch verification failed: Failed to find expected lines',
      'Tool call blocked by PreToolUse hook: command denied',
      '2026-12-16T21:06:44.511794Z ERROR codex_core::tools::router: error=Tool call blocked by PreToolUse hook: command denied',
      '2026-12-16T21:09:31.564876Z ERROR codex_core::tools::router: error=apply_patch verification failed: Failed to find expected lines',
      '2026-12-17T00:35:09.019604Z ERROR codex_core::tools::router: error=exec_command failed: '
        + 'CreateProcess { message: "Rejected(permission denied)" }',
      '2026-12-17T00:35:09.019604Z ERROR codex_core::tools::router: error=write_stdin failed: test log:\n'
        + 'HTTP 429 Too Many Requests, Retry-After: 604800',
    ]) {
      process.env.CODEX_RUNNER_STDERR = diagnostic + '\n';
      let result = await runCodexStreaming({ prompt: 'hello', cwd: tmpDir, timeout: 5 });
      assert.equal(result.exitCode, 0);
      assert.deepEqual(result.errors, []);
    }
  });

  it('only recovers router diagnostics for successful final turns', async () => {
    let { runCodexStreaming } = await import('../src/runner/codex-runner.js');
    let routerError = '2026-12-17T00:35:09.019604Z ERROR codex_core::tools::router: error=exec_command failed: CreateProcess { message: "Rejected(permission denied)" }';
    let otherError = '2026-12-17T00:35:09.019604Z ERROR codex_core::session: error=Tool call blocked by PreToolUse hook: unexpected failure';
    process.env.CODEX_RUNNER_STDERR = `${routerError}\n${otherError}\n`;
    let result = await runCodexStreaming({ prompt: 'hello', cwd: tmpDir, timeout: 5 });
    assert.match(result.errors.join('\n'), /unexpected failure/);

    process.env.CODEX_RUNNER_STDERR = routerError + '\n';
    for (let mode of ['structured-error', 'failed-turn', 'unfinished-turn', 'failure-exit']) {
      process.env.CODEX_RUNNER_MODE = mode;
      result = await runCodexStreaming({ prompt: 'hello', cwd: tmpDir, timeout: 5 });
      assert.match(result.errors.join('\n'), /exec_command failed/, mode);
      assert.ok(result.errors.length > 0, mode);
    }
  });

  it('keeps unexpected stderr and real failures even when diagnostics are recoverable', async () => {
    let { runCodexStreaming } = await import('../src/runner/codex-runner.js');
    process.env.CODEX_RUNNER_STDERR = 'Error: apply_patch verification failed: missing lines\nError: unexpected failure\n';
    let result = await runCodexStreaming({ prompt: 'hello', cwd: tmpDir, timeout: 5 });
    assert.match(result.errors.join('\n'), /unexpected failure/);

    process.env.CODEX_RUNNER_STDERR = 'Tool call blocked by PreToolUse hook: command denied\n';
    for (let mode of ['structured-error', 'failed-turn', 'missing-turn', 'missing-response', 'unfinished-turn', 'failure-exit']) {
      process.env.CODEX_RUNNER_MODE = mode;
      result = await runCodexStreaming({ prompt: 'hello', cwd: tmpDir, timeout: 5 });
      assert.ok(result.errors.length > 0, mode);
      assert.match(result.errors.join('\n'), /Tool call blocked by PreToolUse hook/, mode);
    }
  });

  it('matches a multiline guard echo to this invocation and keeps unrelated stderr fatal', () => {
    let events = [
      { type: 'item.completed', item: { type: 'agent_message', text: 'WORKFLOW_RESULT: needs_follow_up' } },
      { type: 'turn.completed' },
    ];
    let timestamp = '2026-12-19T11:37:20.616Z';
    let denial = 'Command blocked by PreToolUse hook: [agent-pool run guard] Read only. Command: head a\nhead b';
    let stderr = timestamp + ' ERROR codex_core::tools::router: error=' + denial;
    let output = [{ type: 'input_text', text: 'Script error:\n' + denial }];
    let records = [{ type: 'response_item', timestamp, payload: { type: 'custom_tool_call_output', output } }];
    let start = Date.parse(timestamp);
    let result = codexTurnDiagnostics(events, stderr, 0, records, start);
    assert.deepEqual(result.errors, []);
    assert.match(result.warnings[0], /blocked a tool request/);
    assert.ok(codexTurnDiagnostics(events, stderr, 0, records, start + 1).errors.length);
    assert.ok(codexTurnDiagnostics(events, stderr + 'x', 0, records, start).errors.length);
    assert.ok(codexTurnDiagnostics(events, stderr + '\nError: failed', 0, records, start).errors.length);
    assert.ok(codexTurnDiagnostics(events, stderr, 1, records, start).errors.length);
  });

  it('requires same-invocation proof for multiline MCP guard echoes', () => {
    let events = [
      { type: 'item.completed', item: { type: 'agent_message', text: 'Done' } },
      { type: 'turn.completed' },
    ];
    let timestamp = '2026-12-20T11:37:20.616Z';
    let denial = 'Tool call blocked by PreToolUse hook: [agent-pool run guard] Read only.\n'
      + 'Only reading MCP tools run here. .. Tool: mcp__codex_apps__google_drive__get_spreadsheet_range';
    let router = timestamp + ' ERROR codex_core::tools::router: error=' + denial;
    let warning = timestamp + ' WARN codex_core::shell_snapshot: Failed to create shell snapshot';
    let stderr = warning + '\n' + router + '\n';
    let record = {
      type: 'response_item', timestamp,
      payload: {
        type: 'function_call_output',
        output: [{ type: 'input_text', text: 'Script error:\n' + denial }],
      },
    };
    let start = Date.parse(timestamp);
    let result = codexTurnDiagnostics(events, stderr, 0, [record], start);
    assert.deepEqual(result.errors, []);
    assert.ok(result.warnings.every(warning => !warning.includes(denial)));
    assert.equal(record.payload.output[0].text, 'Script error:\n' + denial);
    for (let [stream, code, records, since] of [
      [stderr, 0, [], start],
      [stderr, 0, [record], start + 1],
      [stderr.replace('Read only.', 'Different.'), 0, [record], start],
      [stderr + 'Error: transport failed', 0, [record], start],
      [stderr + timestamp + ' ERROR codex_core::tools::router: error=transport failed', 0, [record], start],
      [stderr, 1, [record], start],
    ]) {
      assert.ok(codexTurnDiagnostics(events, stream, code, records, since).errors.length);
    }
    assert.ok(codexTurnDiagnostics(events.slice(0, 1), stderr, 0, [record], start).errors.length);
    let failed = [...events, { type: 'turn.failed' }];
    assert.ok(codexTurnDiagnostics(failed, stderr, 0, [record], start).errors.length);
  });

  it('recovers only a proven multiline patch echo from split script output', () => {
    let timestamp = '2026-12-20T11:37:20.616Z';
    let diagnostic = 'apply_patch verification failed: Failed to find expected lines in src/example.js:\n'
      + '  let first = 1;\n  let second = 2;\n  let third = 3;';
    let stderr = timestamp + ' ERROR codex_core::tools::router: error=' + diagnostic + '\n';
    let output = [
      { type: 'input_text', text: 'Script failed\nWall time 0.0 seconds\nOutput:\n' },
      { type: 'input_text', text: 'Script error:\n' + diagnostic },
    ];
    let record = {
      type: 'response_item', timestamp, payload: { type: 'custom_tool_call_output', output },
    };
    let events = [
      { type: 'item.completed', item: { type: 'agent_message', text: 'Done' } },
      { type: 'turn.completed' },
    ];
    let start = Date.parse(timestamp);
    let result = codexTurnDiagnostics(events, stderr, 0, [record], start);
    assert.deepEqual(result.errors, []);
    assert.match(result.warnings[0], /patch did not match/);
    assert.doesNotMatch(result.warnings.join('\n'), /let first|let second|let third/);
    assert.equal(output[1].text, 'Script error:\n' + diagnostic);

    let mismatched = { ...record, payload: { ...record.payload, output: [
      { type: 'input_text', text: 'Script error:\n' + diagnostic.replace('third', 'other') },
    ] } };
    for (let [stream, code, records, since] of [
      [stderr, 0, [], start],
      [stderr, 0, [record], start + 1],
      [stderr, 0, [mismatched], start],
      [stderr + 'Error: transport failed\n', 0, [record], start],
      [stderr + timestamp + ' ERROR codex_core::tools::router: error=transport failed\n', 0, [record], start],
      [stderr, 1, [record], start],
    ]) {
      assert.ok(codexTurnDiagnostics(events, stream, code, records, since).errors.length);
    }
    assert.ok(codexTurnDiagnostics(events.slice(0, 1), stderr, 0, [record], start).errors.length);
    assert.ok(codexTurnDiagnostics([...events, { type: 'error', message: 'failed' }],
      stderr, 0, [record], start).errors.length);
  });

  it('loads the patch echo from the session file for snapshot recovery', () => {
    let threadId = '12345678-1234-1234-1234-123456789abc';
    let timestamp = '2026-12-20T11:37:20.616Z';
    let diagnostic = 'apply_patch verification failed: Failed to find expected lines in src/example.js:\n'
      + '  let first = 1;\n  let second = 2;\n  let third = 3;';
    let record = {
      type: 'response_item', timestamp,
      payload: { type: 'custom_tool_call_output', output: [
        { type: 'input_text', text: 'Script failed\nWall time 0.0 seconds\nOutput:\n' },
        { type: 'input_text', text: 'Script error:\n' + diagnostic },
      ] },
    };
    let dir = path.join(tmpDir, 'sessions', '2026', '12', '20');
    fs.mkdirSync(dir, { recursive: true });
    let file = path.join(dir, `rollout-test-${threadId}.jsonl`);
    let events = [
      { type: 'thread.started', thread_id: threadId },
      { type: 'item.completed', item: { type: 'agent_message', text: 'Done' } },
      { type: 'turn.completed' },
    ];
    let stderrData = timestamp + ' ERROR codex_core::tools::router: error=' + diagnostic + '\n';
    let startedAt = Date.parse(timestamp);
    let previousHome = process.env.CODEX_HOME;
    process.env.CODEX_HOME = tmpDir;
    try {
      let snapshot = (stderr = stderrData) =>
        codexSnapshot(events, startedAt, null, { stderrData: stderr, code: 0 });
      let write = item => fs.writeFileSync(file, item ? JSON.stringify(item) + '\n' : '');
      write(record);
      let result = snapshot();
      assert.deepEqual(result.errors, []);
      assert.match(result.warnings[0], /patch did not match/);
      assert.doesNotMatch(result.warnings.join('\n'), /let first|let second|let third/);
      assert.ok(snapshot(stderrData.replace('third', 'other')).errors.length);
      assert.ok(snapshot(stderrData + 'Error: transport failed\n').errors.length);
      write({ ...record, timestamp: '2026-12-20T11:37:19.616Z' });
      assert.ok(snapshot().errors.length);
      write(null);
      assert.ok(snapshot().errors.length);
    } finally {
      if (previousHome === undefined) delete process.env.CODEX_HOME;
      else process.env.CODEX_HOME = previousHome;
    }
  });

  it('recovers a single-line MCP denial after a script output part', () => {
    let timestamp = '2026-12-20T11:37:20.616Z';
    let denial = 'Tool call blocked by PreToolUse hook: [agent-pool run guard] Read only. '
      + '.. Tool: mcp__codex_apps__google_drive__get_spreadsheet_range';
    let stderr = timestamp + ' WARN codex_core::shell_snapshot: warning\n'
      + timestamp + ' ERROR codex_core::tools::router: error=' + denial;
    let output = [
      { type: 'input_text', text: 'Script failed\nWall time 0.1 seconds\nOutput:\n' },
      { type: 'input_text', text: 'Script error:\n' + denial },
    ];
    let records = [{
      type: 'response_item', timestamp, payload: { type: 'custom_tool_call_output', output },
    }];
    let events = [
      { type: 'item.completed', item: { type: 'agent_message', text: 'Done' } },
      { type: 'turn.completed' },
    ];
    let result = codexTurnDiagnostics(events, stderr, 0, records, Date.parse(timestamp));
    assert.deepEqual(result.errors, []);
    assert.match(result.warnings[0], /blocked a tool request/);
    assert.ok(!JSON.stringify(result.warnings).includes(denial));
    assert.equal(output[1].text, 'Script error:\n' + denial);
  });

  it("retains completed follow-up after the exact scoped tool error and analytics warning", () => {
    let timestamp = "2026-12-26T03:16:32.329700Z";
    let diagnostic = "exec_command failed: CreateProcess { message: \"Rejected: command not permitted\" }";
    let stderr = timestamp + " WARN codex_analytics::client: events failed with status 400 Bad Request: {\n"
      + "  \"error\": {\"message\": \"invalid event\", \"type\": \"invalid_request_error\"}\n}\n"
      + timestamp + " ERROR code_mode.grpc.callback{session.id=test}:code_mode.broker.invoke_tool{tool_name=\"exec_command\"}: codex_core::tools::router: error=" + diagnostic;
    let events = [{ type: "item.completed", item: { type: "agent_message", text: "WORKFLOW_RESULT: needs_follow_up" } }, { type: "turn.completed" }];
    let records = [{ type: "response_item", timestamp, payload: { type: "custom_tool_call_output", output: [{type: "input_text", text: "Script error:\n" + diagnostic}] } }];
    let started = Date.parse(timestamp);
    let outcome = codexTurnDiagnostics(events, stderr, 0, records, started);
    assert.deepEqual(outcome.errors, []);
    assert.equal(outcome.warnings.length, 2);
    assert.ok(codexTurnDiagnostics(events, stderr, 0, [], started).errors.length);
    assert.ok(codexTurnDiagnostics(events, stderr, 0, records, started + 1).errors.length);
    assert.ok(codexTurnDiagnostics(events, stderr, 1, records, started).errors.length);
    assert.ok(codexTurnDiagnostics(events.slice(0,1), stderr, 0, records, started).errors.length);
    assert.ok(codexTurnDiagnostics(events, stderr + "\n" + timestamp + " ERROR codex_core::transport: failure", 0, records, started).errors.length);
    assert.ok(codexTurnDiagnostics(events, stderr.replace("\n}\n", "\nunknown\n}\n"), 0, records, started).errors.length);
  });

  it("recognizes a proven single-line scoped run-guard denial without weakening the guard", () => {
    let timestamp = "2026-12-26T03:35:31.167828Z";
    let denial = "Command blocked by PreToolUse hook: [agent-pool run guard] Read only. Command: cat a; git diff";
    let header = timestamp + " ERROR code_mode.grpc.callback{session.id=test}:code_mode.broker.invoke_tool{tool_name=\"exec_command\"}: codex_core::tools::router: error=";
    let stderr = header + denial;
    let records = [{ type: "response_item", timestamp, payload: { type: "custom_tool_call_output", output: [{type: "input_text", text: "Script error:\n" + denial}] } }];
    let events = [{ type: "item.completed", item: { type: "agent_message", text: "WORKFLOW_RESULT: completed" } }, { type: "turn.completed" }];
    let started = Date.parse(timestamp);
    let good = codexTurnDiagnostics(events, stderr, 0, records, started);
    assert.deepEqual(good.errors, []);
    assert.match(good.warnings[0], /run guard blocked/);
    for (let [stream,code,proof,since] of [[stderr,0,[],started],[stderr,0,records,started+1],[stderr,1,records,started],[stderr+" changed",0,records,started],[stderr+"\n"+timestamp+" ERROR transport: fatal",0,records,started]]) {
      assert.ok(codexTurnDiagnostics(events, stream, code, proof, since).errors.length);
    }
    assert.ok(codexTurnDiagnostics(events.slice(0,1), stderr, 0, records, started).errors.length);
  });

  it("recognizes only time-correlated truncated orchestration guard proof in a completed turn", () => {
    let timestamp = "2026-12-26T04:25:17.174Z";
    let denial = "Command blocked by PreToolUse hook: [agent-pool run guard] The orchestrate stage plans and delegates; it does not execute. Only read-only shell commands run here. Put the plan in your answer.. Command: git worktree list";
    let header = timestamp + " ERROR code_mode.grpc.callback{session.id=test}:code_mode.broker.invoke_tool{tool_name=\"exec_command\"}: codex_core::tools::router: error=";
    let stderr = header + denial;
    let records = [{ type: "response_item", timestamp: "2026-12-26T04:25:17.175Z", payload: { type: "custom_tool_call_output", output: [{type: "input_text", text: denial.slice(0,100)}] } }];
    let events = [{ type: "item.completed", item: { type: "agent_message", text: "WORKFLOW_RESULT: completed" } }, { type: "turn.completed" }];
    let started = Date.parse(timestamp);
    let good = codexTurnDiagnostics(events, stderr, 0, records, started);
    assert.deepEqual(good.errors, []);
    assert.match(good.warnings[0], /run guard blocked/);
    const unrelated = [{...records[0],timestamp:"2026-12-26T04:25:19.000Z"}];
    assert.ok(codexTurnDiagnostics(events, stderr, 0, unrelated, started).errors.length);
    assert.ok(codexTurnDiagnostics(events, stderr, 0, [], started).errors.length);
    assert.ok(codexTurnDiagnostics(events, stderr, 1, records, started).errors.length);
    assert.ok(codexTurnDiagnostics(events, stderr+"\n"+timestamp+" ERROR transport: fatal", 0, records, started).errors.length);
    assert.ok(codexTurnDiagnostics(events, stderr+"\n"+stderr, 0, records, started).errors.length);
    assert.ok(codexTurnDiagnostics(events.slice(0,1), stderr, 0, records, started).errors.length);
  });

  it('accepts a completed follow-up plan after the orchestrate guard denies a command', async () => {
    process.env.CODEX_RUNNER_MODE = 'follow-up-plan';
    let guardError = '2026-12-17T00:29:09.120709Z ERROR codex_core::tools::router: error=Command blocked by PreToolUse hook: [agent-pool run guard] The orchestrate stage plans and delegates; it does not execute. Only read-only shell commands run here.';
    process.env.CODEX_RUNNER_STDERR = guardError + '\nPut the plan in your answer (the execute stage runs it) or create child cards with the workflow_board decompose action.\n';

    let { runCodexStreaming } = await import('../src/runner/codex-runner.js');
    let result = await runCodexStreaming({ prompt: 'hello', cwd: tmpDir, timeout: 5 });
    assert.equal(result.exitCode, 0);
    assert.match(result.response, /needs_follow_up/);
    assert.deepEqual(result.errors, []);
    assert.match(result.warnings[0], /blocked a tool request before execution/);
    assert.equal(result.toolCalls.length, 1, 'the blocked request is separate from the executed command');

    process.env.CODEX_RUNNER_STDERR += 'Error: unexpected failure\n';
    result = await runCodexStreaming({ prompt: 'hello', cwd: tmpDir, timeout: 5 });
    assert.match(result.errors.join('\n'), /unexpected failure/);
  });

  it('fails and kills Codex when bootstrap output never becomes substantive', async () => {
    process.env.CODEX_RUNNER_MODE = 'bootstrap-stall';
    fs.writeFileSync(path.join(tmpDir, 'agent-pool.config.json'), JSON.stringify({
      limits: {
        bootstrapTimeout: 0.2,
        timeout: 5,
      },
    }));
    process.chdir(tmpDir);
    resetConfig();

    let { runCodexStreaming } = await import('../src/runner/codex-runner.js');
    let startedAt = Date.now();
    let result = await runCodexStreaming({ prompt: 'hello', cwd: tmpDir, timeout: 5 });

    assert.equal(result.bootstrapStalled, true);
    assert.equal(result.exitCode, -1);
    assert.equal(result.softTimeout, false);
    assert.ok(result.totalEvents <= 2);
    assert.match(result.errors.join('\n'), /Codex bootstrap stalled/);
    assert.ok(Date.now() - startedAt < 2000);
  });

  it('does not treat stderr-only noise as Codex progress after bootstrap', async () => {
    process.env.CODEX_RUNNER_MODE = 'stderr-after-start';
    fs.writeFileSync(path.join(tmpDir, 'agent-pool.config.json'), JSON.stringify({
      limits: {
        bootstrapTimeout: 1,
        timeout: 0.2,
        hardTimeoutMultiplier: 3,
        hardTimeoutMax: 2,
      },
    }));
    process.chdir(tmpDir);
    resetConfig();

    let { runCodexStreaming } = await import('../src/runner/codex-runner.js');
    let startedAt = Date.now();
    let result = await runCodexStreaming({ prompt: 'hello', cwd: tmpDir, timeout: 0.2 });

    assert.equal(result.softTimeout, true);
    assert.equal(result.exitCode, null);
    assert.equal(result.bootstrapStalled, undefined);
    assert.ok(Date.now() - startedAt < 1500);
  });

  it('does not pass the UI default sentinel as a real model', async () => {
    let argsFile = path.join(tmpDir, 'args-default.json');
    process.env.CODEX_RUNNER_ARGS_FILE = argsFile;

    let { runCodexStreaming } = await import('../src/runner/codex-runner.js');
    await runCodexStreaming({ prompt: 'hello', cwd: tmpDir, model: 'default', timeout: 5 });

    let args = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
    assert.equal(args.includes('--model'), false);
    assert.equal(args.includes('default'), false);
  });

  it('passes Codex model and reasoning effort overrides, including service tier and validation', async () => {
    let argsFile = path.join(tmpDir, 'args-reasoning.json');
    process.env.CODEX_RUNNER_ARGS_FILE = argsFile;

    let { runCodexStreaming } = await import('../src/runner/codex-runner.js');
    await runCodexStreaming({
      prompt: 'hello',
      cwd: tmpDir,
      model: 'gpt-5.5',
      reasoningEffort: 'ultra',
      serviceTier: 'priority',
      timeout: 5,
    });

    let args = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
    assert.equal(args[args.indexOf('--model') + 1], 'gpt-5.5');

    const reasoningIndex = args.indexOf('model_reasoning_effort="ultra"');
    assert.ok(reasoningIndex > 0);
    assert.equal(args[reasoningIndex - 1], '-c');

    const tierIndex = args.indexOf('service_tier="priority"');
    assert.ok(tierIndex > 0);
    assert.equal(args[tierIndex - 1], '-c');

    await assert.rejects(
      () => runCodexStreaming({ prompt: 'hello', cwd: tmpDir, reasoningEffort: 123, timeout: 5 }),
      /Invalid reasoningEffort: must be a string/
    );

    await assert.rejects(
      () => runCodexStreaming({ prompt: 'hello', cwd: tmpDir, reasoningEffort: '   ', timeout: 5 }),
      /Invalid reasoningEffort: must be a non-empty string/
    );

    await assert.rejects(
      () => runCodexStreaming({ prompt: 'hello', cwd: tmpDir, serviceTier: true, timeout: 5 }),
      /Invalid serviceTier: must be a string/
    );

    await assert.rejects(
      () => runCodexStreaming({ prompt: 'hello', cwd: tmpDir, serviceTier: '', timeout: 5 }),
      /Invalid serviceTier: must be a non-empty string/
    );
  });

  it('trims default setting sentinels instead of forwarding them', async () => {
    let argsFile = path.join(tmpDir, 'args-default-settings.json');
    process.env.CODEX_RUNNER_ARGS_FILE = argsFile;
    let { runCodexStreaming } = await import('../src/runner/codex-runner.js');

    await runCodexStreaming({
      prompt: 'hello',
      cwd: tmpDir,
      reasoningEffort: ' default ',
      serviceTier: ' default ',
      timeout: 5,
    });

    let args = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
    assert.equal(args.some(arg => arg.startsWith('model_reasoning_effort=')), false);
    assert.equal(args.some(arg => arg.startsWith('service_tier=')), false);
  });

  it('passes a chat-scoped portal MCP config override to Codex', async () => {
    let argsFile = path.join(tmpDir, 'args-chat-mcp.json');
    process.env.CODEX_RUNNER_ARGS_FILE = argsFile;
    process.env.PORTAL_MCP_URL = 'http://127.0.0.1:52395/mcp?transport=stream';

    let { runCodexStreaming } = await import('../src/runner/codex-runner.js');
    await runCodexStreaming({
      prompt: 'hello',
      cwd: tmpDir,
      chat_id: 'chat 123',
      timeout: 5,
    });

    let args = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
    let configIndex = args.indexOf('-c');
    assert.notEqual(configIndex, -1);
    assert.equal(
      args[configIndex + 1],
      'mcp_servers.agent-portal-chat={url="http://127.0.0.1:52395/mcp?transport=stream&chatId=chat%20123"}',
    );
    assert.ok(args.includes('tools.network_access=true'));
    assert.ok(args.includes('sandbox_workspace_write.network_access=true'));
    assert.ok(args.includes('mcp_servers.agent-portal-chat.tools.workflow_board.approval_mode="approve"'));
    assert.ok(args.includes('mcp_servers.agent-portal-chat.tools.get_chat_task_result.approval_mode="approve"'));
  });

  it('passes the task secret to the portal MCP server as an env-sourced header, not in argv', async () => {
    let argsFile = path.join(tmpDir, 'args-chat-secret.json');
    process.env.CODEX_RUNNER_ARGS_FILE = argsFile;
    process.env.PORTAL_MCP_URL = 'http://127.0.0.1:52395/mcp?transport=stream';

    let { runCodexStreaming } = await import('../src/runner/codex-runner.js');
    await runCodexStreaming({
      prompt: 'hello',
      cwd: tmpDir,
      chat_id: 'chat 123',
      taskSecret: 'plain-secret-value',
      timeout: 5,
    });

    let args = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
    assert.ok(args.includes(
      'mcp_servers.agent-portal-chat={url="http://127.0.0.1:52395/mcp?transport=stream&chatId=chat%20123",'
      + 'env_http_headers={"X-Agent-Portal-Task-Secret"="AGENT_PORTAL_TASK_SECRET"}}',
    ));
    assert.equal(args.some(arg => arg.includes('plain-secret-value')), false);
  });

  it('maps approval modes to Codex sandbox modes', async () => {
    let argsFile = path.join(tmpDir, 'args-plan.json');
    process.env.CODEX_RUNNER_ARGS_FILE = argsFile;

    let { runCodexStreaming } = await import('../src/runner/codex-runner.js');
    await runCodexStreaming({ prompt: 'hello', cwd: tmpDir, approvalMode: 'plan', timeout: 5 });

    let args = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
    assert.equal(args[args.indexOf('-s') + 1], 'read-only');

    argsFile = path.join(tmpDir, 'args-auto-edit.json');
    process.env.CODEX_RUNNER_ARGS_FILE = argsFile;
    await runCodexStreaming({ prompt: 'hello', cwd: tmpDir, approvalMode: 'auto_edit', timeout: 5 });

    args = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
    assert.equal(args[args.indexOf('-s') + 1], 'workspace-write');
    assert.deepEqual(args.slice(0, 7), ['-a', 'never', 'exec', '--json', '--skip-git-repo-check', '-s', 'workspace-write']);
  });

  it('preserves the selected sandbox on resume without changing approval policy', async () => {
    let argsFile = path.join(tmpDir, 'args-resume-sandbox.json');
    process.env.CODEX_RUNNER_ARGS_FILE = argsFile;
    let { runCodexStreaming } = await import('../src/runner/codex-runner.js');
    for (let [approvalMode, sandbox] of [['plan', 'read-only'], ['auto_edit', 'workspace-write']]) {
      await runCodexStreaming({
        prompt: 'continue', cwd: tmpDir, sessionId: 'thread-test', approvalMode, timeout: 5,
      });
      let args = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
      assert.deepEqual(args.slice(0, 8), [
        '-a', 'never', 'exec', 'resume', '--json', '--skip-git-repo-check',
        '-c', `sandbox_mode="${sandbox}"`,
      ]);
      assert.equal(args[8], 'thread-test');
      assert.match(args.at(-1), /continue$/);
      assert.equal(args.includes('--dangerously-bypass-approvals-and-sandbox'), false);
    }
  });

  it('applies the operation rule only to a run without a sandbox, where the wrapper can work', async () => {
    let envFile = path.join(tmpDir, 'env-operations.json');
    process.env.CODEX_RUNNER_ENV_FILE = envFile;
    let { runCodexStreaming } = await import('../src/runner/codex-runner.js');
    let operations = {
      mode: 'require',
      wrapper: 'agent-pool op run',
    };
    let guardOf = async (options) => {
      await runCodexStreaming({
        prompt: 'hello',
        cwd: tmpDir,
        timeout: 5,
        runGuard: {
          stage: 'execute',
          workerRun: true,
          access: { enforced: false },
          operations,
        },
        ...options,
      });
      return JSON.parse(JSON.parse(fs.readFileSync(envFile, 'utf8')).runGuard);
    };
    for (let sessionId of [undefined, 'thread-test']) {
      for (let approvalMode of ['plan', 'auto_edit']) {
        let guard = await guardOf({ approvalMode, sessionId });
        assert.deepEqual([guard.operations, guard.workerRun], [null, true], approvalMode);
      }
      assert.deepEqual((await guardOf({ approvalMode: 'yolo', sessionId })).operations, operations);
    }
  });

  it('does not retry a resume after another failure or tool activity', async () => {
    let argsFile = path.join(tmpDir, 'args-resume-failure.json');
    process.env.CODEX_RUNNER_ARGS_FILE = argsFile;
    let { runCodexStreaming } = await import('../src/runner/codex-runner.js');
    for (let mode of ['resume-other-error', 'resume-tool-before-error']) {
      process.env.CODEX_RUNNER_MODE = mode;
      let result = await runCodexStreaming({
        prompt: 'continue', cwd: tmpDir, sessionId: 'stale-thread',
        approvalMode: 'auto_edit', timeout: 5,
      });
      let args = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
      assert.equal(args[3], 'resume');
      assert.notEqual(result.exitCode, 0);
      assert.ok(result.errors.length > 0);
    }
  });

  it('falls back to a fresh Codex thread when resume rollout is missing', async () => {
    let argsFile = path.join(tmpDir, 'args-missing-rollout.json');
    let envFile = path.join(tmpDir, 'env-missing-rollout.json');
    process.env.CODEX_RUNNER_ARGS_FILE = argsFile;
    process.env.CODEX_RUNNER_ENV_FILE = envFile;
    process.env.PORTAL_MCP_URL = 'http://127.0.0.1:52395/mcp';
    process.env.CODEX_RUNNER_MODE = 'missing-rollout-on-resume';

    let { runCodexStreaming } = await import('../src/runner/codex-runner.js');
    let result = await runCodexStreaming({
      prompt: 'continue',
      fallbackPrompt: 'FULL-BRIEF',
      cwd: tmpDir,
      chat_id: 'chat-recovery',
      taskSecret: 'fixture-task-identity',
      sessionId: 'stale-thread',
      approvalMode: 'auto_edit',
      timeout: 5,
    });

    assert.equal(result.exitCode, 0);
    assert.equal(result.sessionId, 'thread-test');
    assert.equal(result.response, 'Codex response');

    let args = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
    assert.deepEqual(args.slice(0, 7), [
      '-a', 'never', 'exec', '--json', '--skip-git-repo-check', '-s', 'workspace-write',
    ]);
    assert.equal(args.includes('stale-thread'), false);
    assert.equal(args.at(-1), 'FULL-BRIEF', 'the fresh thread receives the fallback brief');
    assert.equal(JSON.parse(fs.readFileSync(envFile, 'utf8')).taskIdentityPreserved, true);
    assert.ok(args.some(arg => arg.includes(
      'env_http_headers={"X-Agent-Portal-Task-Secret"="AGENT_PORTAL_TASK_SECRET"}',
    )));
    assert.equal(args.some(arg => arg.includes('fixture-task-identity')), false);
  });

  it('surfaces non-zero exit code and stderr from CLI when invalid/unknown settings are rejected by Codex CLI', async () => {
    let argsFile = path.join(tmpDir, 'args-failure.json');
    process.env.CODEX_RUNNER_ARGS_FILE = argsFile;
    process.env.CODEX_RUNNER_STDERR = 'Error: Unknown config value service_tier="unsupported"\n';
    process.env.CODEX_RUNNER_MODE = 'failure-exit';

    let { runCodexStreaming } = await import('../src/runner/codex-runner.js');
    let result = await runCodexStreaming({
      prompt: 'hello',
      cwd: tmpDir,
      serviceTier: 'unsupported',
      timeout: 5,
    });

    assert.equal(result.exitCode, 2);
    assert.deepEqual(result.errors, ['Error: Unknown config value service_tier="unsupported"']);

    let args = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
    const tierIndex = args.indexOf('service_tier="unsupported"');
    assert.ok(tierIndex > 0);
    assert.equal(args[tierIndex - 1], '-c');
  });

  it('a route hard limit caps the inactivity stop of a silent run, and the stop records that limit', async () => {
    process.env.CODEX_RUNNER_MODE = 'silent-after-start';

    let { runCodexStreaming } = await import('../src/runner/codex-runner.js');
    let result = await runCodexStreaming({ prompt: 'hello', cwd: tmpDir, timeout: 600, hardTimeoutSeconds: 1 });

    assert.equal(result.stopped?.reason, 'inactivity');
    assert.equal(result.stopped?.limitSeconds, 1);
  });

  it('reports the thread id of a new run on its task as the stream names it, and a resumed id at launch', async () => {
    let { runCodexStreaming } = await import('../src/runner/codex-runner.js');
    let { createTask, removeTask, setNotifyCallback } = await import('../src/tools/results.js');
    let taskId = '1d7f4e29-6c3a-4b8e-9f2d-5a0c1b2e3d4f';
    let notified = [];
    setNotifyCallback((id, type, data) => {
      if (id === taskId && type === 'session') notified.push(data.sessionId);
    });
    createTask(taskId, 'hello', null, 'yolo', tmpDir, 'impl', null, null, null, null, null, {});
    try {
      await runCodexStreaming({ prompt: 'hello', cwd: tmpDir, timeout: 5, taskId });
    } finally {
      setNotifyCallback(null);
      removeTask(taskId);
    }
    assert.deepEqual(notified, ['thread-test']);
  });
});

import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

let oldPath;
let oldArgsFile;
let oldEnvFile;
let oldStderr;
let oldPortalConfigDir;
let oldAnthropicBaseUrl;
let oldAnthropicAuthToken;
let oldAnthropicApiKey;
let oldGatewayDiscovery;
let oldEvents;
let tmpDir;

describe('claude runner', () => {
  beforeEach(() => {
    oldPath = process.env.PATH;
    oldArgsFile = process.env.CLAUDE_RUNNER_ARGS_FILE;
    oldEnvFile = process.env.CLAUDE_RUNNER_ENV_FILE;
    oldStderr = process.env.CLAUDE_RUNNER_STDERR;
    oldPortalConfigDir = process.env.PORTAL_CONFIG_DIR;
    oldAnthropicBaseUrl = process.env.ANTHROPIC_BASE_URL;
    oldAnthropicAuthToken = process.env.ANTHROPIC_AUTH_TOKEN;
    oldAnthropicApiKey = process.env.ANTHROPIC_API_KEY;
    oldGatewayDiscovery = process.env.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY;
    oldEvents = process.env.CLAUDE_RUNNER_EVENTS;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-runner-test-'));
    process.env.PORTAL_CONFIG_DIR = tmpDir;

    let binPath = path.join(tmpDir, 'claude');
    fs.writeFileSync(binPath, `#!/usr/bin/env node
const fs = require('node:fs');
if (process.env.CLAUDE_RUNNER_ARGS_FILE) {
  fs.writeFileSync(process.env.CLAUDE_RUNNER_ARGS_FILE, JSON.stringify(process.argv.slice(2)));
}
if (process.env.CLAUDE_RUNNER_ENV_FILE) {
  fs.writeFileSync(process.env.CLAUDE_RUNNER_ENV_FILE, JSON.stringify({
    ANTHROPIC_SMALL_FAST_MODEL: process.env.ANTHROPIC_SMALL_FAST_MODEL || null,
    CLAUDE_CODE_SUBAGENT_MODEL: process.env.CLAUDE_CODE_SUBAGENT_MODEL || null,
    CLAUDE_CODE_SUBAGENT_MODEL_FORCE: process.env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE || null,
    CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS: process.env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS || null,
    ANTHROPIC_BASE_URL: process.env.ANTHROPIC_BASE_URL || null,
    ANTHROPIC_AUTH_TOKEN: process.env.ANTHROPIC_AUTH_TOKEN || null,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY || null,
    CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: process.env.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY || null
  }));
}
if (process.env.CLAUDE_RUNNER_PID_FILE) {
  fs.appendFileSync(process.env.CLAUDE_RUNNER_PID_FILE, process.pid + '\\n');
}
if (process.env.CLAUDE_RUNNER_STDIN_FILE) {
  fs.writeFileSync(process.env.CLAUDE_RUNNER_STDIN_FILE, fs.readFileSync(0));
}
if (process.env.CLAUDE_RUNNER_STDERR) {
  process.stderr.write(process.env.CLAUDE_RUNNER_STDERR);
}
if (process.env.CLAUDE_RUNNER_EVENTS) {
  const resumed = process.argv.includes('--resume');
  const sets = JSON.parse(process.env.CLAUDE_RUNNER_EVENTS);
  for (const event of resumed ? sets.resumed : sets.first) console.log(JSON.stringify(event));
  process.exit(0);
}
const events = [
  { type: 'system', subtype: 'init', session_id: 'session-test' },
  { type: 'assistant', message: { content: [
    { type: 'tool_use', id: 'tool-1', name: 'Bash', input: { command: 'pwd' } },
    { type: 'text', text: 'Claude response' }
  ] } },
  { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'ok' }] }, tool_result_meta: [{ id: 'tool-1', permission_decision: { decision: 'accept', source: 'config' } }] },
  { type: 'result', result: 'Claude final response', total_cost_usd: 0.01, duration_ms: 123, num_turns: 1 }
];
for (const event of events) console.log(JSON.stringify(event));
`);
    fs.chmodSync(binPath, 0o755);
    process.env.PATH = `${tmpDir}${path.delimiter}${oldPath}`;
  });

  afterEach(() => {
    process.env.PATH = oldPath;
    if (oldArgsFile === undefined) {
      delete process.env.CLAUDE_RUNNER_ARGS_FILE;
    } else {
      process.env.CLAUDE_RUNNER_ARGS_FILE = oldArgsFile;
    }
    if (oldEnvFile === undefined) {
      delete process.env.CLAUDE_RUNNER_ENV_FILE;
    } else {
      process.env.CLAUDE_RUNNER_ENV_FILE = oldEnvFile;
    }
    if (oldStderr === undefined) {
      delete process.env.CLAUDE_RUNNER_STDERR;
    } else {
      process.env.CLAUDE_RUNNER_STDERR = oldStderr;
    }
    if (oldPortalConfigDir === undefined) {
      delete process.env.PORTAL_CONFIG_DIR;
    } else {
      process.env.PORTAL_CONFIG_DIR = oldPortalConfigDir;
    }
    if (oldAnthropicBaseUrl === undefined) {
      delete process.env.ANTHROPIC_BASE_URL;
    } else {
      process.env.ANTHROPIC_BASE_URL = oldAnthropicBaseUrl;
    }
    if (oldAnthropicAuthToken === undefined) {
      delete process.env.ANTHROPIC_AUTH_TOKEN;
    } else {
      process.env.ANTHROPIC_AUTH_TOKEN = oldAnthropicAuthToken;
    }
    if (oldAnthropicApiKey === undefined) {
      delete process.env.ANTHROPIC_API_KEY;
    } else {
      process.env.ANTHROPIC_API_KEY = oldAnthropicApiKey;
    }
    if (oldGatewayDiscovery === undefined) {
      delete process.env.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY;
    } else {
      process.env.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY = oldGatewayDiscovery;
    }
    if (oldEvents === undefined) {
      delete process.env.CLAUDE_RUNNER_EVENTS;
    } else {
      process.env.CLAUDE_RUNNER_EVENTS = oldEvents;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  it('counts a resumed run as its share of the session totals, with per-model usage and cost', async () => {
    let sessionId = '6d1c3a52-1c3d-4e5f-9a7b-0c1d2e3f4a5b';
    let usage = (input, output, cacheRead, cacheWrite, costUSD) => ({
      'claude-haiku-5-5': {
        inputTokens: input,
        outputTokens: output,
        cacheReadInputTokens: cacheRead,
        cacheCreationInputTokens: cacheWrite,
        costUSD,
      },
    });
    process.env.CLAUDE_RUNNER_EVENTS = JSON.stringify({
      first: [
        { type: 'system', subtype: 'init', session_id: sessionId },
        { type: 'result', result: 'OK', total_cost_usd: 0.003, usage: { input_tokens: 2, output_tokens: 4, cache_read_input_tokens: 100, cache_creation_input_tokens: 200 }, modelUsage: usage(2, 4, 100, 200, 0.003) },
      ],
      resumed: [
        { type: 'system', subtype: 'init', session_id: sessionId },
        { type: 'result', result: 'AGAIN', total_cost_usd: 0.005, usage: { input_tokens: 2, output_tokens: 7, cache_read_input_tokens: 300, cache_creation_input_tokens: 50 }, modelUsage: usage(4, 11, 400, 250, 0.005) },
      ],
    });
    let { runClaudeStreaming } = await import('../src/runner/claude-runner.js');
    let first = await runClaudeStreaming({ prompt: 'hello', cwd: tmpDir, timeout: 5, newSessionId: sessionId });
    assert.equal(first.stats.tokens.total, 306);
    assert.equal(first.response, 'OK');
    let resumed = await runClaudeStreaming({ prompt: 'again', cwd: tmpDir, timeout: 5, sessionId });
    assert.equal(resumed.response, 'AGAIN', 'the earlier run of the session is not part of the answer');
    assert.deepEqual(resumed.stats.tokens, { input: 2, output: 7, cacheRead: 300, cacheWrite: 50, total: 359 });
    assert.equal(resumed.stats.models['claude-haiku-5-5'].total, 359);
    assert.equal(Number(resumed.stats.cost.toFixed(6)), 0.002);
  });

  it('sends team rules and a system prompt through the system channel, and presets the session id', async () => {
    let argsFile = path.join(tmpDir, 'args.json');
    process.env.CLAUDE_RUNNER_ARGS_FILE = argsFile;
    fs.mkdirSync(path.join(tmpDir, 'context', 'team'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'context', 'team', 'team-rules.md'), 'Use semicolons.');
    let taskId = '3f0c8a52-1c3d-4e5f-9a7b-0c1d2e3f4a5b';

    let { runClaudeStreaming } = await import('../src/runner/claude-runner.js');
    await runClaudeStreaming({ prompt: 'hello', cwd: tmpDir, timeout: 5, taskId, systemPrompt: 'You are the reviewer.' });

    let args = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
    assert.equal(args[1], 'hello', 'the task text stays as it was given');
    let system = args[args.indexOf('--append-system-prompt') + 1];
    assert.match(system, /Use semicolons\./);
    assert.match(system, /LOCAL FALLBACK, not from Team Memory/, 'the local rules file is marked as a fallback');
    assert.match(system, /You are the reviewer\./);
    assert.equal(args[args.indexOf('--session-id') + 1], taskId);
    assert.equal(args.includes('--resume'), false);
  });

  it('reports the preset session id of a new run on its task while the run is alive', async () => {
    let { runClaudeStreaming } = await import('../src/runner/claude-runner.js');
    let { createTask, removeTask, setNotifyCallback } = await import('../src/tools/results.js');
    let taskId = '6b1d9c2e-4a7f-4e8b-9c3d-2f1e0a9b8c7d';
    let notified = [];
    setNotifyCallback((id, type, data) => {
      if (id === taskId && type === 'session') notified.push(data);
    });
    createTask(taskId, 'hello', null, 'yolo', tmpDir, 'impl', null, null, null, null, null, {});
    try {
      await runClaudeStreaming({ prompt: 'hello', cwd: tmpDir, timeout: 5, taskId });
    } finally {
      setNotifyCallback(null);
      removeTask(taskId);
    }
    assert.equal(notified[0].sessionId, taskId, 'the preset id is reported at launch');
    assert.equal(notified[0].meta.sessionId, taskId);
  });

  it('uses the Team Memory instructions and the run context of every invocation, a resume included, instead of the local file', async () => {
    let argsFile = path.join(tmpDir, 'args.json');
    process.env.CLAUDE_RUNNER_ARGS_FILE = argsFile;
    fs.mkdirSync(path.join(tmpDir, 'context', 'team'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'context', 'team', 'team-rules.md'), 'Local rule.');
    let { runClaudeStreaming } = await import('../src/runner/claude-runner.js');
    for (let [sessionId, revision] of [
      [null, 'r1'],
      ['session-test', 'r2'],
    ]) {
      await runClaudeStreaming({
        prompt: 'next step',
        cwd: tmpDir,
        timeout: 5,
        sessionId,
        taskId: '3f0c8a52-1c3d-4e5f-9a7b-0c1d2e3f4a5b',
        teamInstructions: '[TEAM MEMORY contexts/global/core.md rev 7] Core rules.',
        runContext: `[RUN CONTEXT ${revision}] stage execute`,
      });
      let args = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
      let system = args[args.indexOf('--append-system-prompt') + 1];
      assert.match(system, /Core rules\./);
      assert.match(system, new RegExp(`RUN CONTEXT ${revision}`));
      let order = [
        '1. Permissions, safety limits and the owner\'s decisions',
        'in the run context, the stage rules, the team instructions, the role, the skills, the project\'s context, the card or the repository\'s files; the stricter one wins',
        'the section Agent Permissions of the project\'s own context document',
        'They never widen a limit of the run context or the stage.',
        'a record of the owner\'s decision that the app delivers in the checkpoint',
        '2. The run context',
        '3. The team instructions',
        '4. The role',
        '5. The project context from Team Memory',
        '6. The repository\'s own AGENTS.md',
        'Instruction files in folders above the repository do not apply.',
        'Core rules.',
      ].map(text => system.indexOf(text));
      assert.ok(order[0] > 0 && order.every((at, index) => !index || at > order[index - 1]), 'the order of precedence comes first');
      assert.doesNotMatch(system, /Local rule\.|LOCAL FALLBACK/);
      assert.equal(args.includes('--resume'), Boolean(sessionId));
      assert.equal(args[args.indexOf('--system-prompt-snapshot') + 1], 'off', 'a resume sends the current system prompt, not the recorded one');
      assert.ok(!args[1].includes('RUN CONTEXT'), 'the run context stays out of the session history');
    }
  });

  it('resumes instead of presetting a session id, and sends a long prompt through stdin', async () => {
    let argsFile = path.join(tmpDir, 'args.json');
    let stdinFile = path.join(tmpDir, 'stdin.txt');
    process.env.CLAUDE_RUNNER_ARGS_FILE = argsFile;
    process.env.CLAUDE_RUNNER_STDIN_FILE = stdinFile;
    let { runClaudeStreaming, CLAUDE_ARGV_PROMPT_LIMIT } = await import('../src/runner/claude-runner.js');
    let prompt = 'x'.repeat(CLAUDE_ARGV_PROMPT_LIMIT + 10);
    try {
      await runClaudeStreaming({ prompt, cwd: tmpDir, timeout: 5, sessionId: 'old-session', taskId: '3f0c8a52-1c3d-4e5f-9a7b-0c1d2e3f4a5b' });
    } finally {
      delete process.env.CLAUDE_RUNNER_STDIN_FILE;
    }
    let args = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
    assert.equal(args[0], '-p');
    assert.equal(args[1], '--output-format', 'the prompt is not in argv');
    assert.equal(fs.readFileSync(stdinFile, 'utf8'), prompt);
    assert.equal(args[args.indexOf('--resume') + 1], 'old-session');
    assert.equal(args.includes('--session-id'), false);
    let { instructionExcludes } = await import('../src/runner/instruction-files.js');
    assert.deepEqual(JSON.parse(args[args.indexOf('--settings') + 1]).claudeMdExcludes, instructionExcludes(tmpDir), 'a resumed run leaves out the same files');
  });

  it('runs claude print mode and parses stream-json events', async () => {
    let argsFile = path.join(tmpDir, 'args.json');
    process.env.CLAUDE_RUNNER_ARGS_FILE = argsFile;

    let { runClaudeStreaming } = await import('../src/runner/claude-runner.js');
    let result = await runClaudeStreaming({ prompt: 'hello', cwd: tmpDir, timeout: 5 });

    assert.equal(result.exitCode, 0);
    assert.equal(result.sessionId, 'session-test');
    assert.equal(result.response, 'Claude final response');
    assert.equal(result.stats.costUsd, 0.01);
    assert.deepEqual(result.toolCalls, [{ id: 'tool-1', name: 'Bash', args: { command: 'pwd' } }]);
    assert.deepEqual(result.toolResults, [{ id: 'tool-1', name: 'Bash', status: 'success', output: 'ok' }]);

    let args = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
    assert.deepEqual(args.slice(0, 6), ['-p', 'hello', '--output-format', 'stream-json', '--verbose', '--permission-mode']);
    assert.equal(args[6], 'bypassPermissions');
  });

  it('maps read-only approval mode to Claude plan mode', async () => {
    let argsFile = path.join(tmpDir, 'args-plan.json');
    process.env.CLAUDE_RUNNER_ARGS_FILE = argsFile;

    let { runClaudeStreaming } = await import('../src/runner/claude-runner.js');
    await runClaudeStreaming({ prompt: 'hello', cwd: tmpDir, approvalMode: 'plan', timeout: 5 });

    let args = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
    assert.equal(args[args.indexOf('--permission-mode') + 1], 'plan');
  });

  it('passes allowed tool patterns to Claude Code', async () => {
    let argsFile = path.join(tmpDir, 'args-allowed-tools.json');
    process.env.CLAUDE_RUNNER_ARGS_FILE = argsFile;

    let { runClaudeStreaming } = await import('../src/runner/claude-runner.js');
    await runClaudeStreaming({
      prompt: 'hello',
      cwd: tmpDir,
      approvalMode: 'auto_edit',
      allowedTools: ['Bash(node --check *)', 'Bash(node --test *)'],
      timeout: 5,
    });

    let args = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
    let index = args.indexOf('--allowedTools');
    assert.notEqual(index, -1);
    assert.deepEqual(args.slice(index + 1, index + 3), ['Bash(node --check *)', 'Bash(node --test *)']);
    assert.equal(args[args.indexOf('--permission-mode') + 1], 'acceptEdits');
  });

  it('does not pass the UI default sentinel as a real model', async () => {
    let argsFile = path.join(tmpDir, 'args-default.json');
    process.env.CLAUDE_RUNNER_ARGS_FILE = argsFile;

    let { runClaudeStreaming } = await import('../src/runner/claude-runner.js');
    await runClaudeStreaming({ prompt: 'hello', cwd: tmpDir, model: 'default', timeout: 5 });

    let args = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
    assert.equal(args.includes('--model'), false);
    assert.equal(args.includes('default'), false);
  });

  it('runs native sub-agents and small-fast requests on the policy sub-agent model, not the run model', async () => {
    let argsFile = path.join(tmpDir, 'args-model.json');
    let envFile = path.join(tmpDir, 'env-model.json');
    process.env.CLAUDE_RUNNER_ARGS_FILE = argsFile;
    process.env.CLAUDE_RUNNER_ENV_FILE = envFile;

    let { runClaudeStreaming } = await import('../src/runner/claude-runner.js');
    await runClaudeStreaming({ prompt: 'hello', cwd: tmpDir, model: 'claude-sonnet-4-6', timeout: 5 });

    let args = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
    let env = JSON.parse(fs.readFileSync(envFile, 'utf8'));
    assert.equal(args[args.indexOf('--model') + 1], 'claude-sonnet-4-6');
    assert.equal(env.ANTHROPIC_SMALL_FAST_MODEL, 'claude-haiku-5-5');
    assert.equal(env.CLAUDE_CODE_SUBAGENT_MODEL, 'claude-haiku-5-5');
    assert.equal(env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE, '1');
    assert.equal(env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS, '2');
  });

  it('passes Claude reasoning effort to Claude Code', async () => {
    let argsFile = path.join(tmpDir, 'args-effort.json');
    process.env.CLAUDE_RUNNER_ARGS_FILE = argsFile;

    let { runClaudeStreaming } = await import('../src/runner/claude-runner.js');
    await runClaudeStreaming({ prompt: 'hello', cwd: tmpDir, reasoningEffort: 'max', timeout: 5 });

    let args = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
    assert.equal(args[args.indexOf('--effort') + 1], 'max');
  });

  it('limits a portal run to the portal MCP hub', async () => {
    let argsFile = path.join(tmpDir, 'args-hub.json');
    process.env.CLAUDE_RUNNER_ARGS_FILE = argsFile;
    let oldPortalMcpUrl = process.env.PORTAL_MCP_URL;
    process.env.PORTAL_MCP_URL = 'http://portal.test/mcp';
    try {
      let { runClaudeStreaming } = await import('../src/runner/claude-runner.js');
      await runClaudeStreaming({ prompt: 'hello', cwd: tmpDir, timeout: 5 });
    } finally {
      if (oldPortalMcpUrl === undefined) delete process.env.PORTAL_MCP_URL;
      else process.env.PORTAL_MCP_URL = oldPortalMcpUrl;
    }

    let args = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
    assert.ok(args.includes('--mcp-config'));
    assert.ok(args.includes('--strict-mcp-config'));
  });

  it('keeps the profile MCP servers out of a portal run without a reachable hub', async () => {
    let argsFile = path.join(tmpDir, 'args-portal.json');
    process.env.CLAUDE_RUNNER_ARGS_FILE = argsFile;
    let oldPortalMode = process.env.PORTAL_MODE;
    let oldPortalMcpUrl = process.env.PORTAL_MCP_URL;
    process.env.PORTAL_MODE = 'standalone';
    process.env.PORTAL_MCP_URL = '';
    try {
      let { runClaudeStreaming } = await import('../src/runner/claude-runner.js');
      await runClaudeStreaming({ prompt: 'hello', cwd: tmpDir, timeout: 5 });
    } finally {
      if (oldPortalMode === undefined) delete process.env.PORTAL_MODE;
      else process.env.PORTAL_MODE = oldPortalMode;
      if (oldPortalMcpUrl === undefined) delete process.env.PORTAL_MCP_URL;
      else process.env.PORTAL_MCP_URL = oldPortalMcpUrl;
    }

    let args = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
    assert.ok(args.includes('--strict-mcp-config'));
  });

  it('does not inherit Anthropic proxy or API env into direct Claude runs', async () => {
    let envFile = path.join(tmpDir, 'env-direct.json');
    process.env.CLAUDE_RUNNER_ENV_FILE = envFile;
    process.env.ANTHROPIC_BASE_URL = 'http://proxy.local/anthropic';
    process.env.ANTHROPIC_AUTH_TOKEN = 'proxy-token';
    process.env.ANTHROPIC_API_KEY = 'api-key';
    process.env.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY = '1';

    let { runClaudeStreaming } = await import('../src/runner/claude-runner.js');
    await runClaudeStreaming({ prompt: 'hello', cwd: tmpDir, timeout: 5 });

    let env = JSON.parse(fs.readFileSync(envFile, 'utf8'));
    assert.equal(env.ANTHROPIC_BASE_URL, null);
    assert.equal(env.ANTHROPIC_AUTH_TOKEN, null);
    assert.equal(env.ANTHROPIC_API_KEY, null);
    assert.equal(env.CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY, null);
  });

  it('guards an orchestrate-stage run and records the sub-agent policy in the run stats', async () => {
    let argsFile = path.join(tmpDir, 'args-orchestrate.json');
    process.env.CLAUDE_RUNNER_ARGS_FILE = argsFile;

    let { runClaudeStreaming } = await import('../src/runner/claude-runner.js');
    let result = await runClaudeStreaming({ prompt: 'plan', cwd: tmpDir, model: 'claude-sonnet-5-5', stage: 'orchestrate', timeout: 5 });

    let args = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
    assert.ok(args.includes('--settings'));
    let disallowed = args.indexOf('--disallowedTools');
    assert.deepEqual(args.slice(disallowed + 1, disallowed + 5), ['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);
    assert.equal(result.stats.subagents.model, 'claude-haiku-5-5');
    assert.equal(result.stats.subagents.maxConcurrent, 2);
    assert.deepEqual(result.stats.guard, { stage: 'orchestrate', orchestrateOnly: true, consultation: null, refused: 0 });
  });

  it('leaves no process between turns: each turn exits, the next resumes the session', async () => {
    let argsFile = path.join(tmpDir, 'args-turns.json');
    let pidFile = path.join(tmpDir, 'pids.txt');
    process.env.CLAUDE_RUNNER_ARGS_FILE = argsFile;
    process.env.CLAUDE_RUNNER_PID_FILE = pidFile;
    try {
      let { runClaudeStreaming } = await import('../src/runner/claude-runner.js');
      let { listChildren } = await import('../src/runner/process-manager.js');
      let first = await runClaudeStreaming({ prompt: 'turn 1', cwd: tmpDir, timeout: 5, taskId: '7a0c8a52-1c3d-4e5f-9a7b-0c1d2e3f4a5b' });
      let second = await runClaudeStreaming({ prompt: 'turn 2', cwd: tmpDir, timeout: 5, sessionId: first.sessionId });

      let args = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
      assert.equal(args[args.indexOf('--resume') + 1], 'session-test');
      assert.equal(second.stats.scope, 'resumed_session');
      let pids = fs.readFileSync(pidFile, 'utf8').trim().split('\n').map(Number);
      assert.equal(pids.length, 2);
      for (let pid of pids) {
        assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' });
      }
      assert.equal(listChildren().filter(child => pids.includes(child.pid)).length, 0);
    } finally {
      delete process.env.CLAUDE_RUNNER_PID_FILE;
    }
  });

  it('reports a resumed session id on its task at launch, before the stream names it', async () => {
    process.env.CLAUDE_RUNNER_EVENTS = JSON.stringify({
      first: [],
      resumed: [{ type: 'result', result: 'resumed answer', is_error: false, num_turns: 1 }],
    });
    let { runClaudeStreaming } = await import('../src/runner/claude-runner.js');
    let { createTask, removeTask, setNotifyCallback } = await import('../src/tools/results.js');
    let taskId = '9c3e7b41-2d5a-4f6e-8b1c-3a2f1e0d9c8b';
    let notified = [];
    setNotifyCallback((id, type, data) => {
      if (id === taskId && type === 'session') notified.push(data.sessionId);
    });
    createTask(taskId, 'hello', null, 'yolo', tmpDir, 'impl', null, null, null, null, null, {});
    try {
      await runClaudeStreaming({ prompt: 'hello', cwd: tmpDir, timeout: 5, sessionId: 'recorded-session-1', taskId });
    } finally {
      setNotifyCallback(null);
      removeTask(taskId);
    }
    assert.deepEqual(notified, ['recorded-session-1']);
  });

  it('reports a missing transcript without replacing the session', async () => {
    let argsFile = path.join(tmpDir, 'args-fallback.json');
    process.env.CLAUDE_RUNNER_ARGS_FILE = argsFile;
    process.env.CLAUDE_RUNNER_EVENTS = JSON.stringify({
      first: [
        { type: 'system', subtype: 'init', session_id: 'fresh-session-1' },
        { type: 'result', result: 'fresh answer', is_error: false, num_turns: 1 },
      ],
      resumed: [{
        type: 'result',
        subtype: 'error_during_execution',
        is_error: true,
        session_id: 'missing-session-1',
        errors: ['No conversation found with session ID: missing-session-1'],
        startup_failure_reason: 'resume_target_not_found',
      }],
    });
    let { runClaudeStreaming } = await import('../src/runner/claude-runner.js');
    let { createTask, removeTask, setNotifyCallback } = await import('../src/tools/results.js');
    let taskId = '5e8a2c17-9b4d-4f3e-a6c0-7d1b2e3f4a5c';
    let notified = [];
    let recoveries = [];
    setNotifyCallback((id, type, data) => {
      if (id !== taskId) return;
      if (type === 'session') notified.push(data.sessionId);
      if (type === 'event' && String(data.content ?? '').startsWith('[RECOVER]')) recoveries.push(data.content);
    });
    createTask(taskId, 'hello', null, 'yolo', tmpDir, 'impl', null, null, null, null, null, {});
    let result;
    try {
      result = await runClaudeStreaming({ prompt: 'hello', fallbackPrompt: 'FULL-BRIEF', cwd: tmpDir, timeout: 5, sessionId: 'missing-session-1', taskId });
    } finally {
      setNotifyCallback(null);
      removeTask(taskId);
    }
    let args = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
    assert.ok(args.includes('--resume'));
    assert.equal(args.includes('FULL-BRIEF'), false);
    assert.equal(result.resumeFailure.evidence, 'missing_reported');
    assert.equal(result.resumeFailure.sessionId, 'missing-session-1');
    assert.deepEqual(notified, ['missing-session-1']);
    assert.deepEqual(recoveries, []);
  });

  it('keeps only confirmed live wake receipts through task completion and removal', async () => {
    let { createServer } = await import('../src/server.js');
    let { createTask, completeTask, removeTask, setNotifyCallback } = await import('../src/tools/results.js');
    let { runControlFile } = await import('../src/runner/run-controls.js');
    let { takeWakes } = await import('../src/runner/run-wakes.js');
    let { resultForAdmission } = await import('../src/runner/result-store.js');
    let { runClaudeStreaming } = await import('../src/runner/claude-runner.js');
    let handler = createServer()._requestHandlers.get('tools/call');
    setNotifyCallback(null);
    let wakeId = 'wake-' + 'a'.repeat(64);
    let send = async (taskId, key) => {
      let args = { task_id: taskId, wake_id: key, message: 'Private follow-up' };
      let answer = await handler({ method: 'tools/call', params: { name: 'wake_task', arguments: args } }, {});
      return JSON.parse(answer.content[0].text);
    };
    for (let provider of ['codex', 'antigravity', 'claude']) {
      let taskId = crypto.randomUUID();
      let admissionId = 'dispatch-' + taskId;
      let file = runControlFile(taskId);
      let deliveredAt;
      createTask(taskId, 'hello', null, 'yolo', tmpDir, 'impl', null, null, null, null, null, { provider, admissionId });
      try {
        assert.equal((await send(taskId, wakeId)).requested, false);
        let running = provider === 'claude' ? runClaudeStreaming({ prompt: 'hello', cwd: tmpDir, timeout: 5, taskId }) : null;
        let answer = await send(taskId, wakeId);
        assert.equal(answer.requested, provider === 'claude');
        assert.equal(answer.delivered, false);
        deliveredAt = Date.now();
        let messages = takeWakes(file, deliveredAt);
        if (provider !== 'claude') {
          assert.deepEqual(messages, []);
          continue;
        }
        assert.deepEqual(messages, ['Private follow-up']);
        await send(taskId, 'wake-' + 'b'.repeat(64));
        let result = await running;
        completeTask(taskId, result);
        assert.deepEqual(takeWakes(file), []);
        assert.equal((await send(taskId, wakeId)).requested, false);
      } finally {
        removeTask(taskId);
      }
      let stored = resultForAdmission(admissionId);
      assert.equal(stored.taskId, taskId);
      assert.equal(stored.status, 'done');
      assert.deepEqual(stored.result.wakeReceipts, [{ wakeId, deliveredAt }]);
      assert.doesNotMatch(JSON.stringify(stored), /Private follow-up/);
    }
  });

  it('clears a pending wake on terminal resume failure without replay', async () => {
    process.env.CLAUDE_RUNNER_EVENTS = JSON.stringify({
      first: [{ type: 'result', result: 'fresh answer', is_error: false, num_turns: 1 }],
      resumed: [{ type: 'result', is_error: true, startup_failure_reason: 'resume_target_not_found' }],
    });
    let { runClaudeStreaming } = await import('../src/runner/claude-runner.js');
    let { createTask, removeTask, setNotifyCallback } = await import('../src/tools/results.js');
    let { runControlFile } = await import('../src/runner/run-controls.js');
    let { requestWake, takeWakes } = await import('../src/runner/run-wakes.js');
    let taskId = '7b1d9e24-3c6a-4a8f-9e2b-5f0c1d2a3b4c';
    let controlFile = runControlFile(taskId);
    let wakeFile = path.join(path.dirname(controlFile), `${taskId}.wake-w1.json`);
    let pendingAtRetry = null;
    setNotifyCallback((id, type, data) => {
      if (id === taskId && type === 'event' && String(data.content ?? '').startsWith('[RECOVER]')) {
        pendingAtRetry = fs.existsSync(wakeFile);
      }
    });
    createTask(taskId, 'hello', null, 'yolo', tmpDir, 'impl', null, null, null, null, null, {});
    requestWake(controlFile, { wakeId: 'wake-' + 'c'.repeat(64), message: 'Received' });
    assert.deepEqual(takeWakes(controlFile), ['Received']);
    requestWake(controlFile, { wakeId: 'w1', message: 'Owner reply.' });
    try {
      let result = await runClaudeStreaming({ prompt: 'hello', cwd: tmpDir, timeout: 5, sessionId: 'missing-session-2', taskId });
      assert.equal(result.wakeReceipts, undefined);
    } finally {
      setNotifyCallback(null);
      removeTask(taskId);
    }
    assert.equal(pendingAtRetry, null);
    assert.equal(fs.existsSync(wakeFile), false);
  });
});

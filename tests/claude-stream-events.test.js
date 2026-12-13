// Claude Code stream-json events as task events. The fixture follows the shapes of real Claude Code 2.1.341
// captures (structure only); every value is a placeholder.
import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createClaudeStreamNormalizer,
  extractToolCalls,
  extractToolResults,
} from '../src/runner/claude-stream-events.js';

const SESSION = '00000000-0000-4000-8000-000000000001';

function assistant(content, { model = 'claude-haiku-5-5', parent = null } = {}) {
  return {
    type: 'assistant',
    message: {
      model,
      role: 'assistant',
      content,
    },
    parent_tool_use_id: parent,
    session_id: SESSION,
  };
}

function toolResult(id, text, { isError = false, decision = 'accept', source = 'config' } = {}) {
  return {
    type: 'user',
    message: {
      role: 'user',
      content: [
        {
          type: 'tool_result',
          tool_use_id: id,
          content: text,
          ...(isError ? { is_error: true } : {}),
        },
      ],
    },
    parent_tool_use_id: null,
    session_id: SESSION,
    tool_use_result: isError ? text : {
      stdout: text,
      stderr: '',
    },
    tool_result_meta: [
      {
        id,
        permission_decision: {
          decision,
          source,
          reason_type: source,
        },
      },
    ],
  };
}

function fixtureStream({ switchModel = false } = {}) {
  return [
    {
      type: 'system',
      subtype: 'init',
      cwd: '/fixture/project',
      session_id: SESSION,
      tools: ['Bash', 'Read', 'Agent', 'Skill'],
      mcp_servers: [{ name: 'agent-portal', status: 'connected' }],
      model: 'claude-haiku-5-5',
      permissionMode: 'bypassPermissions',
      apiKeySource: 'none',
      claude_code_version: '2.1.341',
      agents: ['general-purpose', 'fixture-reviewer'],
      skills: ['fixture-skill-a', 'fixture-skill-b', 'fixture-skill-c'],
      plugins: [],
      memory_paths: ['/fixture/memory/MEMORY.md'],
    },
    assistant([{ type: 'text', text: 'Listing the project files.' }]),
    assistant([{ type: 'tool_use', id: 'toolu_fx_A', name: 'Bash', input: { command: 'ls' } }]),
    toolResult('toolu_fx_A', 'file-one.txt\nfile-two.txt'),
    assistant([{ type: 'tool_use', id: 'toolu_fx_B', name: 'Bash', input: { command: 'rm -rf build' } }]),
    toolResult('toolu_fx_B', 'Refused by the run guard hook.', { isError: true, decision: 'reject', source: 'hook' }),
    assistant([{ type: 'tool_use', id: 'toolu_fx_C', name: 'Agent', input: { subagent_type: 'fixture-reviewer', prompt: '<fixture prompt>' } }]),
    { type: 'system', subtype: 'task_started', task_id: 'fx-task-1', tool_use_id: 'toolu_fx_C', description: 'Review', subagent_type: 'fixture-reviewer', session_id: SESSION },
    assistant([{ type: 'thinking', thinking: '', signature: 'x' }], { parent: 'toolu_fx_C' }),
    assistant([{ type: 'text', text: 'Reviewer: OK.' }], { parent: 'toolu_fx_C' }),
    { type: 'system', subtype: 'task_notification', task_id: 'fx-task-1', tool_use_id: 'toolu_fx_C', status: 'completed', usage: { total_tokens: 300, tool_uses: 0, duration_ms: 500 }, session_id: SESSION },
    { type: 'system', subtype: 'compact_boundary', compact_metadata: { trigger: 'auto', pre_tokens: 150000 }, session_id: SESSION },
    { type: 'system', subtype: 'api_retry', attempt: 1, max_retries: 10, retry_delay_ms: 500, error_status: 529, error: 'overloaded', session_id: SESSION },
    { type: 'system', subtype: 'thinking_tokens', estimated_tokens: 50, session_id: SESSION },
    assistant([{ type: 'text', text: switchModel ? 'Fixture answer after a model change.' : 'Fixture answer: two files found.' }], { model: switchModel ? 'claude-sonnet-5' : 'claude-haiku-5-5' }),
    ...(switchModel ? [] : [{ type: 'result', subtype: 'success', result: 'Fixture answer: two files found.', session_id: SESSION, total_cost_usd: 0.0012, num_turns: 4 }]),
  ];
}

describe('claude stream events', () => {
  it('maps every reported event of a run to task events, with tool results matched by id', () => {
    let normalizer = createClaudeStreamNormalizer({
      requestedModel: 'claude-haiku-5-5',
      subagentModel: 'claude-haiku-5-5',
    });
    let events = fixtureStream().flatMap(event => normalizer.normalize(event));
    assert.deepEqual(events.map(event => event.type), [
      'run_init',
      'model_observed',
      'message',
      'tool_use',
      'tool_result',
      'tool_use',
      'tool_result',
      'tool_use',
      'subagent',
      'model_observed',
      'message',
      'subagent',
      'compaction',
      'api_retry',
      'message',
    ]);

    let init = events[0];
    assert.equal(init.model, 'claude-haiku-5-5');
    assert.deepEqual(init.counts, { tools: 4, skills: 3, agents: 2, plugins: 0, mcpServers: 1 });
    assert.deepEqual(init.names.mcpServers, ['agent-portal']);
    assert.equal(JSON.stringify(init).includes('/fixture'), false, 'no cwd or memory paths');
    assert.equal('apiKeySource' in init, false);

    let results = events.filter(event => event.type === 'tool_result');
    assert.deepEqual(results.map(event => [event.tool_use_id, event.name, event.status]), [
      ['toolu_fx_A', 'Bash', 'success'],
      ['toolu_fx_B', 'Bash', 'error'],
    ]);
    assert.equal(results[0].output, 'file-one.txt\nfile-two.txt');
    assert.deepEqual(results[1].permission, { decision: 'reject', source: 'hook' });
    assert.equal(events.find(event => event.type === 'tool_use' && event.name === 'Agent').id, 'toolu_fx_C');

    let reviewer = events.find(event => event.type === 'message' && event.parent_tool_use_id === 'toolu_fx_C');
    assert.equal(reviewer.content, 'Reviewer: OK.');
    let subagentModel = events.filter(event => event.type === 'model_observed')[1];
    assert.equal(subagentModel.thread, 'subagent');
    assert.equal(subagentModel.previous, null);
    let finished = events.filter(event => event.type === 'subagent')[1];
    assert.equal(finished.status, 'completed');
    assert.deepEqual(finished.usage, { totalTokens: 300, toolUses: 0, durationMs: 500 });
    assert.deepEqual(events.find(event => event.type === 'compaction'), { type: 'compaction', trigger: 'auto', preTokens: 150000 });
    assert.equal(events.find(event => event.type === 'api_retry').errorStatus, 529);
    assert.equal(JSON.stringify(events).includes('<fixture prompt>'), true, 'tool input is forwarded as the call parameters');
    assert.equal(events.some(event => 'thinking' in event || event.signature), false, 'no thinking blocks');
  });

  it('reports a model only when it first appears or changes in a thread', () => {
    let normalizer = createClaudeStreamNormalizer({ requestedModel: 'claude-haiku-5-5' });
    let observed = fixtureStream({ switchModel: true })
      .flatMap(event => normalizer.normalize(event))
      .filter(event => event.type === 'model_observed' && event.thread === 'main');
    assert.deepEqual(observed.map(event => [event.previous, event.model, event.requested]), [
      [null, 'claude-haiku-5-5', 'claude-haiku-5-5'],
      ['claude-haiku-5-5', 'claude-sonnet-5', 'claude-haiku-5-5'],
    ]);
  });

  it('reports a rate limit only when its status or window changes', () => {
    let normalizer = createClaudeStreamNormalizer();
    let limit = (status, rateLimitType) => ({
      type: 'rate_limit_event',
      rate_limit_info: {
        status,
        resetsAt: 1900000000,
        rateLimitType,
        overageStatus: 'rejected',
        isUsingOverage: false,
      },
      session_id: SESSION,
    });
    let reported = [
      limit('allowed', 'seven_day'),
      limit('allowed', 'seven_day'),
      limit('allowed_warning', 'seven_day'),
      limit('allowed_warning', 'five_hour'),
      limit('allowed_warning', 'five_hour'),
    ].flatMap(event => normalizer.normalize(event));
    assert.deepEqual(reported.map(event => [event.type, event.status, event.rateLimitType, event.resetsAt]), [
      ['rate_limit', 'allowed', 'seven_day', 1900000000],
      ['rate_limit', 'allowed_warning', 'seven_day', 1900000000],
      ['rate_limit', 'allowed_warning', 'five_hour', 1900000000],
    ]);
  });

  it('extracts tool calls and results of the real user-event shape', () => {
    let events = fixtureStream();
    assert.deepEqual(extractToolCalls(events).map(call => call.id), ['toolu_fx_A', 'toolu_fx_B', 'toolu_fx_C']);
    assert.deepEqual(extractToolResults(events), [
      { id: 'toolu_fx_A', name: 'Bash', status: 'success', output: 'file-one.txt\nfile-two.txt' },
      { id: 'toolu_fx_B', name: 'Bash', status: 'error', output: 'Refused by the run guard hook.' },
    ]);
  });
});

describe('claude runner task events', () => {
  let oldPath;
  let oldEvents;
  let tmpDir;

  beforeEach(() => {
    oldPath = process.env.PATH;
    oldEvents = process.env.CLAUDE_RUNNER_EVENTS;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-stream-events-'));
    let binPath = path.join(tmpDir, 'claude');
    fs.writeFileSync(binPath, `#!/usr/bin/env node
for (const event of JSON.parse(process.env.CLAUDE_RUNNER_EVENTS)) console.log(JSON.stringify(event));
`);
    fs.chmodSync(binPath, 0o755);
    process.env.PATH = `${tmpDir}${path.delimiter}${oldPath}`;
  });

  afterEach(() => {
    process.env.PATH = oldPath;
    if (oldEvents === undefined) delete process.env.CLAUDE_RUNNER_EVENTS;
    else process.env.CLAUDE_RUNNER_EVENTS = oldEvents;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  async function runFixture(stream, taskId) {
    process.env.CLAUDE_RUNNER_EVENTS = JSON.stringify(stream);
    let results = await import('../src/tools/results.js');
    let { runClaudeStreaming } = await import('../src/runner/claude-runner.js');
    let pushed = [];
    results.setNotifyCallback((id, type, data) => {
      if (id === taskId && type === 'event') pushed.push(data);
    });
    results.createTask(taskId, 'fixture', null, 'yolo', tmpDir, 'developer');
    try {
      let result = await runClaudeStreaming({
        prompt: 'fixture',
        cwd: tmpDir,
        timeout: 5,
        taskId,
        model: 'claude-haiku-5-5',
        teamInstructions: 'FIXTURE TEAM INSTRUCTIONS',
        route: { model: 'claude-haiku-5-5', provider: 'claude', tier: 'economy' },
      });
      return { result, pushed };
    } finally {
      results.setNotifyCallback(null);
      results.removeTask?.(taskId);
    }
  }

  it('sends sequenced events and the instruction source, never the instruction text', async () => {
    let { result, pushed } = await runFixture(fixtureStream(), '3b0c8a52-1c3d-4e5f-9a7b-0c1d2e3f4a51');
    assert.equal(result.toolResults.length, 2);
    assert.deepEqual(pushed.map(event => event.seq), pushed.map((_, index) => index + 1));
    assert.ok(pushed.every(event => Number.isFinite(event.ts)));
    let instructions = pushed.find(event => event.type === 'run_instructions');
    assert.equal(instructions.source, 'team-memory');
    assert.equal(instructions.chars.teamInstructions, 'FIXTURE TEAM INSTRUCTIONS'.length);
    assert.equal(JSON.stringify(pushed).includes('FIXTURE TEAM INSTRUCTIONS'), false);
    assert.equal(pushed.filter(event => event.type === 'tool_result').length, 2);
  });

  it('reports a stopped route and keeps the unauthorized answer and sub-agent text out of the response', async () => {
    let { result, pushed } = await runFixture(fixtureStream({ switchModel: true }), '3b0c8a52-1c3d-4e5f-9a7b-0c1d2e3f4a52');
    assert.equal(result.routeViolation?.reason, 'model_unauthorized');
    let violation = pushed.find(event => event.type === 'route_violation');
    assert.equal(violation.stopped, true);
    assert.equal(violation.requested, 'claude-haiku-5-5');
    assert.deepEqual(violation.actual, ['claude-sonnet-5']);
    assert.equal(pushed.some(event => event.type === 'message' && /after a model change/.test(event.content)), false);
    assert.equal(/after a model change/.test(result.response), false);
    assert.equal(/Reviewer/.test(result.response), false);
    assert.equal(result.response, 'Listing the project files.');
  });
});

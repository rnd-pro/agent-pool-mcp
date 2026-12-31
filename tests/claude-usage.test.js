import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { extractClaudeResponseText, extractClaudeStats } from '../src/runner/claude-usage.js';
import { ANSWER_TURN_SEPARATOR, lastTurnMatching } from '../src/runner/run-answer.js';

// Event shapes as Claude Code 2.1 prints them in stream-json (trimmed): the agent starts a background
// sub-agent, ends its first query with an interim line, and answers in a second query.
function backgroundSubagentRun() {
  return [
    { type: 'system', subtype: 'init', session_id: 's-1' },
    { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Agent', input: {} }] } },
    { type: 'system', subtype: 'task_started', task_id: 'agent-1', tool_use_id: 'toolu_1' },
    { type: 'assistant', parent_tool_use_id: 'toolu_1', message: { id: 'm2', content: [{ type: 'text', text: 'PONG' }] } },
    { type: 'system', subtype: 'task_notification', task_id: 'agent-1', tool_use_id: 'toolu_1', status: 'completed', usage: { total_tokens: 30708, tool_uses: 0, duration_ms: 845 } },
    {
      type: 'result',
      subtype: 'success',
      result: 'WAITING',
      num_turns: 2,
      total_cost_usd: 0.0085,
      usage: { input_tokens: 4, output_tokens: 176, cache_read_input_tokens: 65893, cache_creation_input_tokens: 16292 },
      modelUsage: { 'claude-haiku-5-5': { inputTokens: 1288, outputTokens: 206, cacheReadInputTokens: 107278, cacheCreationInputTokens: 47497, costUSD: 0.0085 } },
    },
    {
      type: 'result',
      subtype: 'success',
      result: 'DONE PONG',
      num_turns: 1,
      total_cost_usd: 0.0085,
      usage: { input_tokens: 4, output_tokens: 8, cache_read_input_tokens: 41385, cache_creation_input_tokens: 504 },
      modelUsage: { 'claude-haiku-5-5': { inputTokens: 1288, outputTokens: 206, cacheReadInputTokens: 107278, cacheCreationInputTokens: 47497, costUSD: 0.0085 } },
    },
  ];
}

describe('claude usage', () => {
  it('reports the context window of the main model, for a resumed session too', () => {
    let window = (contextWindow, maxOutputTokens) => ({ inputTokens: 1, outputTokens: 1, costUSD: 0, contextWindow, maxOutputTokens });
    let events = [
      { type: 'system', subtype: 'init', model: 'claude-sonnet-5-5[1m]' },
      { type: 'assistant', message: { model: 'claude-sonnet-5-5', usage: { input_tokens: 1, output_tokens: 1 } } },
      { type: 'assistant', parent_tool_use_id: 'toolu_1', message: { model: 'claude-haiku-5-5', usage: { input_tokens: 1, output_tokens: 1 } } },
      {
        type: 'result',
        usage: { input_tokens: 1, output_tokens: 1 },
        modelUsage: { 'claude-haiku-5-5': window(200_000, 32_000), 'claude-sonnet-5-5[1m]': window(1_000_000, 64_000) },
      },
    ];
    let expected = {
      provider: 'claude',
      models: ['sonnet', 'claude-sonnet-5-5[1m]'],
      tokens: 1_000_000,
      maxOutputTokens: 64_000,
    };
    assert.deepEqual(extractClaudeStats(events, { requestedModel: 'sonnet' }).contextWindow, expected);
    assert.deepEqual(extractClaudeStats(events, { requestedModel: 'sonnet', resumed: true }).contextWindow, expected);
    // A run without an init event is matched by the model that answered.
    assert.equal(extractClaudeStats(events.slice(1)).contextWindow.tokens, 1_000_000);
    // The init event names the exact variant: the window of another one is not its window.
    let other = window(200_000, 32_000);
    let named = events.with(-1, { ...events.at(-1), modelUsage: { 'claude-sonnet-5-5': other } });
    assert.equal(extractClaudeStats(named).contextWindow, null);
    // The answering model does not tell its variant: two of them are ambiguous.
    let both = events.with(-1, { ...events.at(-1), modelUsage: { 'claude-sonnet-5-5': other, ...events.at(-1).modelUsage } });
    assert.equal(extractClaudeStats(both.slice(1)).contextWindow, null);
    assert.equal(extractClaudeStats(both).contextWindow.tokens, 1_000_000);
    // Only another model reported a window: unknown, not guessed.
    events.at(-1).modelUsage = { 'claude-haiku-5-5': window(200_000, 32_000) };
    assert.equal(extractClaudeStats(events).contextWindow, null);
  });

  it('answers with every turn in order when a background sub-agent continued the run', () => {
    assert.equal(extractClaudeResponseText(backgroundSubagentRun()), `WAITING\n\n${ANSWER_TURN_SEPARATOR}\n\nDONE PONG`);
  });

  it('keeps the report when a finished background shell task gives the run another turn', () => {
    let report = '## Rework report\n\nThe lamp fixture is repaired.\n\nWORKFLOW_RESULT: completed';
    let remark = 'The background task has finished. Nothing new needs action.';
    let events = [
      { type: 'system', subtype: 'init', session_id: 's-3' },
      { type: 'assistant', message: { id: 'm1', content: [{ type: 'tool_use', id: 'toolu_1', name: 'Bash', input: { run_in_background: true } }] } },
      { type: 'system', subtype: 'task_started', task_id: 'shell-1', tool_use_id: 'toolu_1' },
      { type: 'assistant', message: { id: 'm2', content: [{ type: 'text', text: report }] } },
      { type: 'result', subtype: 'success', result: report, num_turns: 2 },
      { type: 'system', subtype: 'task_notification', task_id: 'shell-1', tool_use_id: 'toolu_1', status: 'completed' },
      { type: 'system', subtype: 'init', session_id: 's-3' },
      { type: 'assistant', message: { id: 'm3', content: [{ type: 'text', text: remark }] } },
      { type: 'result', subtype: 'success', result: remark, num_turns: 1 },
    ];
    let answer = extractClaudeResponseText(events);
    assert.equal(answer, `${report}\n\n${ANSWER_TURN_SEPARATOR}\n\n${remark}`);
    assert.equal(lastTurnMatching(answer, /^WORKFLOW_RESULT:/m).trim(), report);
  });

  it('returns a single result unchanged and skips a turn without text', () => {
    let events = [
      { type: 'result', result: '  only answer\n' },
      { type: 'result', result: '' },
      { type: 'result' },
    ];
    assert.equal(extractClaudeResponseText(events), '  only answer\n');
  });

  it('falls back to the assistant text when no result carries text', () => {
    let events = [{ type: 'assistant', message: { content: [{ type: 'text', text: 'partial' }] } }];
    assert.equal(extractClaudeResponseText(events), 'partial');
  });

  it('counts a new session from the per-model session totals, sub-agents included', () => {
    let stats = extractClaudeStats(backgroundSubagentRun());
    assert.deepEqual(stats.tokens, { input: 1288, output: 206, cacheRead: 107278, cacheWrite: 47497, total: 156269 });
    assert.deepEqual(stats.main, { input: 8, output: 184, cacheRead: 107278, cacheWrite: 16796, total: 124266 });
    assert.deepEqual(stats.subagents, { count: 1, tokens: 30708 });
    assert.deepEqual(stats.subagentItems, [{ id: 'agent-1', type: null, description: null, tokens: 30708 }]);
    assert.equal(stats.models['claude-haiku-5-5'].total, 156269);
    assert.equal(stats.cost, 0.0085);
    assert.equal(stats.turns, 3);
    assert.equal(stats.results, 2);
    assert.equal(stats.scope, 'new_session');
  });

  it('counts a resumed session from its own queries and sub-agent reports, not the earlier runs', () => {
    let events = backgroundSubagentRun();
    // A foreground sub-agent reports its total in the Agent tool result.
    events.splice(1, 0, {
      type: 'user',
      message: { content: [{ type: 'tool_result', tool_use_id: 'toolu_0' }] },
      tool_use_result: { status: 'completed', agentId: 'agent-0', totalTokens: 1000, usage: {} },
    });
    let stats = extractClaudeStats(events, { resumed: true });
    assert.equal(stats.subagents.count, 2);
    assert.equal(stats.subagents.tokens, 30708 + 1000);
    assert.equal(stats.tokens.total, 124266 + 31708);
    assert.equal(stats.tokens.output, 184);
    assert.equal(stats.models, null);
    assert.equal(stats.cost, null);
    assert.equal(stats.scope, 'resumed_session');
  });

  it('counts a continued sub-agent once, with its latest report', () => {
    let events = backgroundSubagentRun();
    events.splice(5, 0, { type: 'system', subtype: 'task_notification', task_id: 'agent-1', usage: { total_tokens: 40000 } });
    events[1].message.content[0].input = { subagent_type: 'Explore', description: 'Find the routes' };
    let stats = extractClaudeStats(events, { resumed: true });
    assert.deepEqual(stats.subagents, { count: 1, tokens: 40000 });
    assert.deepEqual(stats.subagentItems, [{ id: 'agent-1', type: 'Explore', description: 'Find the routes', tokens: 40000 }], 'a sub-agent is a node with the type and task of its Agent call');
  });

  it('books helper-model usage as its own share, not as sub-agents (no sub-agent report)', () => {
    // Pilot run 2 shape: the main thread on the routed model, Claude Code's helper calls on the small-fast
    // model, no Agent call. The helper usage is in modelUsage only.
    let events = [
      { type: 'system', subtype: 'init', session_id: 's-2', model: 'claude-sonnet-5-5' },
      {
        type: 'result',
        result: 'done',
        num_turns: 3,
        total_cost_usd: 0.2953,
        usage: { input_tokens: 6, output_tokens: 1593, cache_read_input_tokens: 90000, cache_creation_input_tokens: 30000 },
        modelUsage: {
          'claude-sonnet-5-5': { inputTokens: 6, outputTokens: 1593, cacheReadInputTokens: 90000, cacheCreationInputTokens: 30000, costUSD: 0.2750 },
          'claude-haiku-5-5': { inputTokens: 20452, outputTokens: 27, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, costUSD: 0.0203 },
        },
      },
    ];
    let stats = extractClaudeStats(events);
    assert.deepEqual(stats.subagents, { count: 0, tokens: 0 });
    assert.deepEqual(stats.helper, { tokens: 20479 });
    assert.equal(stats.tokens.total, 121599 + 20479);
    assert.equal(stats.cost, 0.2953);
  });

  it('splits reported sub-agents from the helper remainder in a new session', () => {
    let stats = extractClaudeStats(backgroundSubagentRun());
    assert.deepEqual(stats.subagents, { count: 1, tokens: 30708 });
    assert.deepEqual(stats.helper, { tokens: 156269 - 124266 - 30708 });
  });

  it('takes a resumed turn as the difference of the session totals: per-model usage and cost', () => {
    // Claude Code 2.1.341, claude-haiku-5-5 (probe R6-2): the second run resumed the first one's session.
    let first = [
      {
        type: 'result',
        result: 'OK',
        num_turns: 1,
        total_cost_usd: 0.0030096600000000004,
        usage: { input_tokens: 2, output_tokens: 4, cache_read_input_tokens: 12126, cache_creation_input_tokens: 14431 },
        modelUsage: { 'claude-haiku-5-5': { inputTokens: 2, outputTokens: 4, cacheReadInputTokens: 12126, cacheCreationInputTokens: 14431, costUSD: 0.0030096600000000004 } },
      },
    ];
    let resumed = [
      {
        type: 'result',
        result: 'AGAIN',
        num_turns: 1,
        total_cost_usd: 0.0053931100000000004,
        usage: { input_tokens: 2, output_tokens: 7, cache_read_input_tokens: 15475, cache_creation_input_tokens: 11125 },
        modelUsage: { 'claude-haiku-5-5': { inputTokens: 4, outputTokens: 11, cacheReadInputTokens: 27601, cacheCreationInputTokens: 25556, costUSD: 0.0053931100000000004 } },
      },
    ];
    let previousSession = extractClaudeStats(first).sessionTotals;
    let stats = extractClaudeStats(resumed, { resumed: true, previousSession });
    assert.deepEqual(stats.tokens, { input: 2, output: 7, cacheRead: 15475, cacheWrite: 11125, total: 26609 });
    assert.equal(stats.models['claude-haiku-5-5'].total, 26609);
    assert.equal(Number(stats.cost.toFixed(8)), 0.00238345);
    assert.deepEqual(stats.helper, { tokens: 0 });
    assert.equal(stats.scope, 'resumed_session');
    assert.equal(stats.sessionTotals.models['claude-haiku-5-5'].total, 53172);
  });

  it('keeps a resumed turn without an earlier session snapshot unknown: no per-model split, cost null', () => {
    let stats = extractClaudeStats(backgroundSubagentRun(), { resumed: true });
    assert.equal(stats.models, null);
    assert.equal(stats.cost, null);
    assert.equal(stats.helper.tokens, null);
  });

  it('measures the session context by the last main-thread call, not by a sub-agent or an empty message', () => {
    let call = (input, extra = {}) => ({
      type: 'assistant',
      message: {
        content: [],
        usage: {
          input_tokens: 2,
          cache_read_input_tokens: input,
          cache_creation_input_tokens: 100,
          output_tokens: 10,
        },
      },
      ...extra,
    });
    let result = {
      type: 'result',
      result: 'done',
      usage: {
        input_tokens: 4,
        cache_read_input_tokens: 700_000,
      },
    };
    let events = [
      call(390_000),
      call(310_000),
      call(5_000, { parent_tool_use_id: 'toolu_1' }),
      {
        type: 'assistant',
        message: {
          content: [],
          usage: {
            input_tokens: 0,
            output_tokens: 0,
          },
        },
      },
      result,
    ];
    assert.equal(extractClaudeStats(events, { resumed: true }).contextTokens, 310_112);
    assert.equal(extractClaudeStats(events, { resumed: true }).contextStartTokens, null);
    assert.equal(extractClaudeStats(events).contextStartTokens, 390_112);
    assert.equal(extractClaudeStats([result]).contextTokens, null);
  });

  it('reports unknown usage (null), not zero, when the run printed no result', () => {
    assert.equal(extractClaudeStats([{ type: 'system', subtype: 'init' }]), null);
  });
});

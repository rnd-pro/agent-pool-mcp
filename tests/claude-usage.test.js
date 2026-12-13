import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { extractClaudeResponseText, extractClaudeStats } from '../src/runner/claude-usage.js';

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
  it('takes the last result as the answer, not the interim first one', () => {
    assert.equal(extractClaudeResponseText(backgroundSubagentRun()), 'DONE PONG');
  });

  it('falls back to the assistant text when no result carries text', () => {
    let events = [{ type: 'assistant', message: { content: [{ type: 'text', text: 'partial' }] } }];
    assert.equal(extractClaudeResponseText(events), 'partial');
  });

  it('counts a new session from the per-model session totals, sub-agents included', () => {
    let stats = extractClaudeStats(backgroundSubagentRun());
    assert.deepEqual(stats.tokens, { input: 1288, output: 206, cacheRead: 107278, cacheWrite: 47497, total: 156269 });
    assert.deepEqual(stats.main, { input: 8, output: 184, cacheRead: 107278, cacheWrite: 16796, total: 124266 });
    assert.deepEqual(stats.subagents, { count: 1, tokens: 156269 - 124266 });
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
    let stats = extractClaudeStats(events, { resumed: true });
    assert.deepEqual(stats.subagents, { count: 1, tokens: 40000 });
  });

  it('reports unknown usage (null), not zero, when the run printed no result', () => {
    assert.equal(extractClaudeStats([{ type: 'system', subtype: 'init' }]), null);
  });
});

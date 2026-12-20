import assert from 'node:assert/strict';
import { it } from 'node:test';

import { codexBilling, responseTokens, resumePrompt } from '../src/runner/codex-turn.js';
import { withTeamInstructions } from '../src/runner/team-instructions.js';

it('counts each response of the current turn once, including requests across compaction', () => {
  let start = (id, time) => ({
    type: 'event_msg',
    timestamp: new Date(time).toISOString(),
    payload: { type: 'task_started', turn_id: id },
  });
  let response = (turn, id) => ({
    type: 'token_usage_record',
    payload: {
      turn_id: turn,
      response_id: id,
      usage: { input_tokens: 12, cached_input_tokens: 8, output_tokens: 3, reasoning_output_tokens: 1 },
      thread_token_usage: { input_tokens: 9999 },
    },
  });
  let records = [start('old', 5), response('old', 'a'), start('new', 10)];
  assert.equal(responseTokens(records, 10), null);
  records.push(response('new', 'b'), { type: 'compacted' }, response('new', 'b'), response('new', 'c'));
  assert.deepEqual(responseTokens(records, 10), { input: 24, cachedInput: 16, output: 6, reasoning: 2, total: 30 });
  assert.equal(responseTokens(records, 5), null);
});

it('attributes only the current invocation and does not guess a missing or mixed plan', () => {
  let event = (time, payload) => ({
    type: 'event_msg', timestamp: new Date(time).toISOString(), payload,
  });
  let start = time => event(time, { type: 'task_started' });
  let count = (time, plan) => event(time, {
    type: 'token_count', rate_limits: { plan_type: plan },
  });
  let prior = [start(1), count(2, 'prolite'), start(4)];
  assert.equal(codexBilling(prior, 4), 'unknown');
  assert.equal(codexBilling([...prior, count(5, 'api_key')], 4), 'api');
  assert.equal(codexBilling([...prior, count(5, 'prolite')], 4), 'subscription');
  assert.equal(codexBilling([...prior, count(5, 'unknown')], 4), 'unknown');
  assert.equal(codexBilling([...prior, count(5, 'pro'), count(6, 'api')], 4), 'unknown');
});

it('reuses only identical instructions still present and never rewrites task text', () => {
  let block = '[TEAM MEMORY project rev 4]\npolicy\n[/TEAM MEMORY]';
  let prompt = withTeamInstructions(block, { runContext: block, teamInstructions: 'rules' });
  let records = [{ type: 'response_item', payload: { role: 'user', content: [{ text: prompt }] } }];
  let resumed = resumePrompt(prompt, records);
  assert.match(resumed, /\[REUSE project rev 4\]/);
  assert.equal(resumed.split('\n\nTask:\n')[1], block);
  let changed = prompt.replace('policy', 'new rules');
  assert.equal(resumePrompt(changed, records), changed);
  assert.equal(resumePrompt(prompt, [...records, { type: 'compacted' }]), prompt);
});

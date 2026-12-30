import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { claudeRunGuard, hookResponse } from '../src/runner/claude-run-guard.js';
import { builtInModelRouting } from '../src/runner/model-routing.js';
import { validGitMergeCall } from '../src/runner/read-only-calls.js';

const cardId = 'delivery-card';
const gitMerge = { number: 7, head: 'a'.repeat(40), base: 'b'.repeat(40), auditCardId: 'review-card' };
const request = { action: 'commit_card', cardId, runId: 'run-7', gitMerge };
const policy = builtInModelRouting();

function guard(options = {}) {
  return claudeRunGuard({
    stage: 'orchestrate',
    workItemId: cardId,
    operations: null,
    access: { enforced: false, deniedIds: [] },
    ...options,
  }, policy);
}

function call(input, run, { server = 'agent-portal', hub = false, extra = {} } = {}) {
  let event = {
    tool_name: `mcp__${server}__${hub ? 'call_tool' : 'workflow_board'}`,
    tool_input: hub ? { name: 'workflow_board', arguments: input, ...extra } : input,
  };
  return hookResponse(JSON.stringify(event), JSON.stringify(run))?.hookSpecificOutput?.permissionDecision ?? null;
}

describe('Git merge request on a workflow card', () => {
  it('admits a merge on the orchestrator’s card independently of an ordinary commit decision', () => {
    assert.equal(validGitMergeCall(request), true);
    for (let [provider, server] of [['claude', 'agent-portal'], ['codex', 'agent_portal_chat']]) {
      for (let hub of [false, true]) {
        let route = { server, hub };
        let run = guard({ provider });
        let pending = guard({ provider, commitDecisionCardId: cardId });
        let ordinary = { action: 'commit_card', cardId };
        assert.equal(call(request, run, route), null);
        assert.equal(call(request, pending, route), null);
        assert.equal(call(ordinary, run, route), 'deny');
        assert.equal(call(ordinary, pending, route), null);
      }
    }
  });

  it('rejects another card, another server, a missing binding and non-deciding roles', () => {
    for (let hub of [false, true]) {
      for (let options of [
        { workItemId: 'other' }, { workItemId: null }, { readOnly: true },
        { stage: 'scope' }, { stage: 'execute' }, { stage: 'audit' }, { stage: null },
      ]) {
        assert.equal(call(request, guard({ commitDecisionCardId: cardId, ...options }), { hub }), 'deny');
      }
      assert.equal(call(request, guard({ commitDecisionCardId: cardId }), { server: 'other', hub }), 'deny');
    }
    assert.equal(call(request, guard(), { hub: true, extra: { force: true } }), 'deny');
  });

  it('requires exact fields, valid identifiers, a positive PR number and two different full revisions', () => {
    let pending = guard({ commitDecisionCardId: cardId });
    let invalid = [
      { action: 'get_board' }, { action: 'commit_review' }, { decision: 'finish' }, { preview: {} },
      { runId: ' ' }, { cardId: '../other' }, { runId: 7 }, { gitMerge: null }, { gitMerge: [] },
    ];
    for (let changes of [
      { head: 'a'.repeat(39) }, { base: 'B'.repeat(40) }, { base: gitMerge.head }, { head: [gitMerge.head] },
      { number: 0 }, { number: -1 }, { number: 1.5 }, { number: '7' }, { number: Number.MAX_SAFE_INTEGER + 1 },
      { auditCardId: 'constructor' }, { auditCardId: '' }, { auditCardId: null }, { force: false }, { repo: 'other' },
    ]) invalid.push({ gitMerge: { ...gitMerge, ...changes } });
    for (let key of Object.keys(gitMerge)) invalid.push({ gitMerge: { ...gitMerge, [key]: undefined } });
    for (let key of ['cardId', 'runId', 'action']) invalid.push({ [key]: undefined });
    for (let changes of invalid) {
      let args = { ...request, ...changes };
      assert.equal(validGitMergeCall(args), false);
      for (let hub of [false, true]) assert.equal(call(args, pending, { hub }), 'deny', JSON.stringify(changes));
    }
    assert.equal(validGitMergeCall({ action: 'commit_card', cardId, runId: 'run-7' }), false);
  });

  it('keeps both the hub and the target tool subject to the role’s tool record', () => {
    for (let name of ['workflow_board', 'call_tool']) {
      let tools = { groups: [{ provider: 'claude', names: [name], callable: false, layer: 'role_list' }] };
      let run = guard({ scope: { working: true, tools } });
      assert.equal(call(request, run, { hub: true }), 'deny');
      assert.equal(call(request, run), name === 'workflow_board' ? 'deny' : null);
    }
  });
});

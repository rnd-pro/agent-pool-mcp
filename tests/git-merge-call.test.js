import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { claudeRunGuard, hookResponse } from '../src/runner/claude-run-guard.js';
import { builtInModelRouting } from '../src/runner/model-routing.js';
import { isCommitDecisionCall, validGitMergeCall, validGitPrepareCall } from '../src/runner/read-only-calls.js';

const cardId = 'delivery-card';
const gitPrepare = { number: 7, head: 'a'.repeat(40), base: 'b'.repeat(40) };
const gitMerge = { ...gitPrepare, auditCardId: 'review-card' };
const request = { action: 'commit_card', cardId, runId: 'run-7', gitMerge };
const preparation = { action: 'commit_card', cardId, runId: 'run-7', gitPrepare };
const signature = 'A'.repeat(86);
const receipt = `-_8.${signature}`;
const requests = [request, preparation, { ...preparation, gitPrepare: { ...gitPrepare, receipt } }];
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
  it('admits preparation and merge on the orchestrator’s card independently of an ordinary commit decision', () => {
    assert.equal(validGitMergeCall(request), true);
    assert.equal(validGitPrepareCall(preparation), true);
    for (let [provider, server] of [['claude', 'agent-portal'], ['codex', 'agent_portal_chat']]) {
      for (let hub of [false, true]) {
        let route = { server, hub };
        let run = guard({ provider });
        let pending = guard({ provider, commitDecisionCardId: cardId });
        let ordinary = { action: 'commit_card', cardId };
        for (let args of requests) {
          assert.equal(call(args, run, route), null);
          assert.equal(call(args, pending, route), null);
          assert.equal(isCommitDecisionCall('mcp__agent-portal__workflow_board', args, cardId), false);
        }
        assert.equal(call(ordinary, run, route), 'deny');
        assert.equal(call(ordinary, pending, route), null);
      }
    }
  });

  it('rejects another card, another server, a missing binding and non-deciding roles', () => {
    for (let args of requests) {
      for (let hub of [false, true]) {
        for (let options of [
          { workItemId: 'other' }, { workItemId: null }, { readOnly: true },
          { stage: 'scope' }, { stage: 'execute' }, { stage: 'audit' }, { stage: null },
        ]) {
          assert.equal(call(args, guard({ commitDecisionCardId: cardId, ...options }), { hub }), 'deny');
        }
        assert.equal(call(args, guard({ commitDecisionCardId: cardId }), { server: 'other', hub }), 'deny');
      }
      assert.equal(call(args, guard(), { hub: true, extra: { force: true } }), 'deny');
    }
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

  it('rejects mixed or malformed preparation even when an ordinary commit decision is pending', () => {
    let pending = guard({ commitDecisionCardId: cardId });
    let invalid = [
      { ...request, gitPrepare }, { ...preparation, gitPrepare: gitMerge }, { ...preparation, receipt },
      { ...preparation, action: 'complete_card' }, { ...preparation, gitPrepare: null },
      { ...preparation, runId: undefined }, { ...preparation, cardId: ' ' },
    ];
    for (let changes of [
      { number: 0 }, { number: '1' }, { base: gitPrepare.head }, { head: 'B'.repeat(40) }, { force: false },
    ]) invalid.push({ ...preparation, gitPrepare: { ...gitPrepare, ...changes } });
    for (let key of Object.keys(gitPrepare)) invalid.push({ ...preparation, gitPrepare: { ...gitPrepare, [key]: undefined } });
    for (let value of [
      null, '', [receipt], `.${signature}`, `+A.${signature}`, `e30=.${signature}`, `${receipt}=`,
      `${receipt}a`, receipt.slice(0, -1), `e30.${signature.slice(1)}/`, `e30.${receipt}`, `${'A'.repeat(8106)}.${signature}`,
    ]) invalid.push({ ...preparation, gitPrepare: { ...gitPrepare, receipt: value } });
    for (let args of invalid) {
      assert.equal(validGitPrepareCall(args), false);
      assert.equal(validGitMergeCall(args), false);
      for (let hub of [false, true]) assert.equal(call(args, pending, { hub }), 'deny');
    }
  });

  it('keeps both the hub and the target tool subject to the role’s tool record', () => {
    for (let name of ['workflow_board', 'call_tool']) {
      let tools = { groups: [{ provider: 'claude', names: [name], callable: false, layer: 'role_list' }] };
      let run = guard({ scope: { working: true, tools } });
      for (let args of requests) {
        assert.equal(call(args, run, { hub: true }), 'deny');
        assert.equal(call(args, run), name === 'workflow_board' ? 'deny' : null);
      }
    }
  });
});

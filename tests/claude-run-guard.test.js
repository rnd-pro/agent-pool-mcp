import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { builtInModelRouting, mergeModelRouting } from '../src/runner/model-routing.js';
import {
  RUN_GUARD_ENV,
  RUN_GUARD_MARK,
  claudeRunControls,
  claudeRunGuard,
  countGuardRefusals,
  decideToolUse,
  hookMatchers,
  hookResponse,
  isReadOnlyCheckCommand,
  isReadOnlyCommand,
} from '../src/runner/claude-run-guard.js';
import { clearWakes, requestWake } from '../src/runner/run-wakes.js';
import { gitHistoryWrite } from '../src/runner/read-only-calls.js';

const policy = builtInModelRouting();
const admitted = () => ({
  admitted: true,
  load: null,
});
const constrained = () => ({
  admitted: false,
  reason: 'host_cpu',
  message: 'Host is constrained (cpu: load 1.6 per CPU). Task not started; it can start when the host recovers.',
});
const guardScript = fileURLToPath(new URL('../src/runner/claude-run-guard.js', import.meta.url));

describe('disabled models', () => {
  it('limits the run to the allowed models with no fallback chain only when the policy disables some', () => {
    assert.equal(claudeRunGuard({ stage: 'execute' }, policy).availableModels, null);
    let restricted = mergeModelRouting(builtInModelRouting(), {
      disabledModels: [
        'fable',
      ],
      overrides: {
        stages: {
          orchestrate: 'claude-fable-5-2',
          audit: 'opus',
        },
      },
    });
    let guard = claudeRunGuard({ stage: 'execute' }, restricted);
    assert.deepEqual(guard.availableModels, [
      'claude-haiku-5-5',
      'claude-sonnet-5-5',
    ], 'disabled pins and premium without allowPremium are left out');
    let { args } = claudeRunControls(guard, {
      hookCommand: 'guard',
    });
    let settings = JSON.parse(args[args.indexOf('--settings') + 1]);
    assert.deepEqual(settings.availableModels, guard.availableModels);
    assert.equal(settings.enforceAvailableModels, true);
    assert.deepEqual(settings.fallbackModel, []);
    assert.ok(settings.hooks, 'the hooks stay in the same settings');
    let premium = mergeModelRouting(restricted, {
      allowPremium: true,
    });
    assert.ok(claudeRunGuard({ stage: 'audit' }, premium).availableModels.includes('claude-opus-5-5'));
  });
});

describe('native sub-agent policy', () => {
  it('runs every native sub-agent on the routine model with a concurrency limit and host admission', () => {
    let guard = claudeRunGuard({
      stage: 'execute',
    }, policy);
    assert.deepEqual(guard.subagents, {
      model: 'claude-haiku-5-5',
      tier: 'routine',
      maxConcurrent: 2,
      admission: true,
      maxPerRun: 8,
      types: [
        'Explore',
        'Plan',
        'general-purpose',
      ],
    });
    let { env } = claudeRunControls(guard, {
      hookCommand: 'guard',
    });
    assert.equal(env.CLAUDE_CODE_SUBAGENT_MODEL, 'claude-haiku-5-5');
    assert.equal(env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE, '1');
    assert.equal(env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS, '2');
    assert.equal(env.ANTHROPIC_SMALL_FAST_MODEL, 'claude-haiku-5-5');
    assert.deepEqual(JSON.parse(env[RUN_GUARD_ENV]), {
      ...guard,
      slotDir: null,
      controlFile: null,
    });
  });

  it('keeps the sub-agent tier within maxTier: a premium tier in the config is ignored', () => {
    let raised = mergeModelRouting(policy, {
      nativeSubagents: {
        tier: 'planning',
        maxConcurrent: 1,
      },
    });
    assert.equal(claudeRunGuard({}, raised).subagents.model, 'claude-sonnet-5-5');
    assert.equal(claudeRunGuard({}, raised).subagents.maxConcurrent, 1);
    let premium = mergeModelRouting(policy, {
      nativeSubagents: {
        tier: 'premium',
      },
    });
    assert.equal(claudeRunGuard({}, premium).subagents.model, 'claude-haiku-5-5');
  });

  it('refuses a new sub-agent while the host is constrained and admits it otherwise', () => {
    let guard = claudeRunGuard({
      stage: 'execute',
    }, policy);
    let event = {
      tool_name: 'Agent',
      tool_input: {
        subagent_type: 'Explore',
      },
    };
    assert.equal(decideToolUse(event, guard, {
      admit: admitted,
    }), null);
    let refusal = decideToolUse(event, guard, {
      admit: constrained,
    });
    assert.match(refusal, /No new sub-agent now/);
    assert.ok(refusal.startsWith(RUN_GUARD_MARK));
  });

  it('wires the hook for the Agent tool in per-run settings only', () => {
    let { args } = claudeRunControls(claudeRunGuard({
      stage: 'execute',
    }, policy), {
      hookCommand: 'guard',
    });
    let settings = JSON.parse(args[args.indexOf('--settings') + 1]);
    assert.deepEqual(Object.keys(settings).sort(), [
      'attribution',
      'claudeMdExcludes',
      'hooks',
    ]);
    assert.equal(settings.hooks.PreToolUse[0].matcher, 'Agent|Task|Bash|Monitor|Grep|Glob');
    assert.equal(settings.hooks.PreToolUse[0].hooks[0].command, 'guard');
    assert.equal(args.includes('--disallowedTools'), false);
  });
});

describe('native sub-agent or managed child', () => {
  let guardWithSlots = (overrides = {}) => {
    let guard = claudeRunGuard({
      stage: 'execute',
    }, mergeModelRouting(policy, {
      nativeSubagents: overrides,
    }));
    let slotDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-pool-guard-slots-'));
    let { env } = claudeRunControls(guard, {
      hookCommand: 'guard',
      slotDir,
    });
    return {
      guard: JSON.parse(env[RUN_GUARD_ENV]),
      slotDir,
    };
  };
  let agent = (input) => ({
    tool_name: 'Agent',
    tool_input: input,
  });

  it('keeps the helper types native and sends a role of its own or a higher tier to a managed child', () => {
    let { guard, slotDir } = guardWithSlots();
    assert.equal(decideToolUse(agent({ subagent_type: 'Explore' }), guard, { admit: admitted }), null);
    assert.equal(decideToolUse(agent({}), guard, { admit: admitted }), null);
    let role = decideToolUse(agent({ subagent_type: 'code-reviewer' }), guard, { admit: admitted });
    assert.match(role, /code-reviewer sub-agent needs a role of its own/);
    assert.match(role, /managed Claude Code child/);
    let tier = decideToolUse(agent({ subagent_type: 'general-purpose', model: 'sonnet' }), guard, { admit: admitted });
    assert.match(tier, /higher model tier than native sub-agents run on \(routine\)/);
    assert.equal(decideToolUse(agent({ subagent_type: 'Plan', model: 'haiku' }), guard, { admit: admitted }), null);
    assert.equal(fs.readdirSync(slotDir).length, 3, 'only admitted sub-agents use a slot');
    fs.rmSync(slotDir, { recursive: true, force: true });
  });

  it('caps the sub-agents one run starts in total and points the rest to a managed child', () => {
    let { guard, slotDir } = guardWithSlots({
      maxPerRun: 2,
    });
    assert.equal(decideToolUse(agent({ subagent_type: 'Explore' }), guard, { admit: admitted }), null);
    assert.equal(decideToolUse(agent({ subagent_type: 'Explore' }), guard, { admit: admitted }), null);
    let third = decideToolUse(agent({ subagent_type: 'Explore' }), guard, { admit: admitted });
    assert.match(third, /started its 2 sub-agents/);
    assert.ok(third.startsWith(RUN_GUARD_MARK));
    assert.match(decideToolUse(agent({ subagent_type: 'Explore' }), guard, { admit: constrained }), /No new sub-agent now/);
    assert.equal(fs.readdirSync(slotDir).length, 2);
    fs.rmSync(slotDir, { recursive: true, force: true });
  });

  it('wires the Agent hook even without host admission, so the routing and the total still apply', () => {
    let guard = claudeRunGuard({
      stage: 'execute',
    }, mergeModelRouting(policy, {
      nativeSubagents: {
        admission: false,
      },
    }));
    let { args } = claudeRunControls(guard, {
      hookCommand: 'guard',
    });
    let settings = JSON.parse(args[args.indexOf('--settings') + 1]);
    assert.equal(settings.hooks.PreToolUse[0].matcher, 'Agent|Task|Bash|Monitor|Grep|Glob');
  });
});

describe('orchestrate-only stages', () => {
  it('keeps unrelated hook lists unchanged and scopes board worker hooks', () => {
    let ordinary = claudeRunGuard({ stage: 'execute' }, policy);
    assert.deepEqual(hookMatchers(ordinary), ['Agent', 'Task', 'Bash', 'Monitor', 'Grep', 'Glob']);
    assert.deepEqual(hookMatchers({}), ['Agent', 'Task', 'Bash', 'Monitor', 'Grep', 'Glob']);
    let worker = claudeRunGuard({ stage: 'execute', workItemId: 'card-1' }, policy);
    let matchers = hookMatchers(worker);
    assert.deepEqual(matchers.slice(0, 6), ['Agent', 'Task', 'Bash', 'Monitor', 'Grep', 'Glob']);
    let matcher = new RegExp(`^(?:${matchers.join('|')})$`);
    for (let server of ['agent-portal', 'agent_portal_chat']) {
      for (let tool of ['workflow_board', 'call_tool']) {
        assert.ok(matcher.test(`mcp__${server}__${tool}`));
      }
    }
    assert.equal(matcher.test('mcp__other__call_tool'), false);
    assert.equal(matcher.test('mcp__agent_portal_chat__get_status'), false);
  });

  it('removes the writing tools and guards the shell on orchestrate and scope', () => {
    for (let stage of ['orchestrate', 'scope']) {
      let guard = claudeRunGuard({
        stage,
      }, policy);
      assert.equal(guard.orchestrateOnly, true);
      let { args } = claudeRunControls(guard, {
        hookCommand: 'guard',
      });
      let disallowed = args.indexOf('--disallowedTools');
      assert.deepEqual(args.slice(disallowed + 1, disallowed + 5), ['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);
      let matcher = JSON.parse(args[args.indexOf('--settings') + 1]).hooks.PreToolUse[0].matcher;
      assert.equal(matcher, 'Agent|Task|Bash|Monitor|Grep|Glob|Edit|MultiEdit|Write|NotebookEdit|mcp__.*');
    }
    assert.equal(claudeRunGuard({
      stage: 'execute',
    }, policy).orchestrateOnly, false);
  });

  it('refuses execution and redirects it to the plan or a decomposition', () => {
    let guard = claudeRunGuard({
      stage: 'orchestrate',
    }, policy);
    let write = decideToolUse({
      tool_name: 'Write',
      tool_input: {
        file_path: 'a.js',
      },
    }, guard, {
      admit: admitted,
    });
    assert.match(write, /orchestrate stage plans and delegates/);
    assert.match(write, /decompose/);
    assert.match(decideToolUse({
      tool_name: 'Bash',
      tool_input: {
        command: 'npm test',
      },
    }, guard, {
      admit: admitted,
    }), /Only read-only shell commands/);
    assert.equal(decideToolUse({
      tool_name: 'Bash',
      tool_input: {
        command: 'git status && git diff --stat | head -20',
      },
    }, guard, {
      admit: admitted,
    }), null);
    assert.equal(decideToolUse({
      tool_name: 'Read',
      tool_input: {},
    }, guard, {
      admit: admitted,
    }), null);
    let execute = claudeRunGuard({
      stage: 'execute',
    }, policy);
    assert.equal(decideToolUse({
      tool_name: 'Write',
      tool_input: {},
    }, execute, {
      admit: admitted,
    }), null);
  });

  it('refuses MCP writes on orchestrate, directly and through the hub call_tool, and keeps reads and decompose', () => {
    let guard = claudeRunGuard({
      stage: 'orchestrate',
    }, policy);
    let decide = (tool, input) => decideToolUse({
      tool_name: tool,
      tool_input: input,
    }, guard, {
      admit: admitted,
    });
    assert.match(decide('mcp__agent-portal__workflow_board', {
      action: 'update_item',
      cardId: 'card-1',
    }), /Only reading MCP tools/);
    assert.match(decide('mcp__agent-portal__call_tool', {
      name: 'update_doc',
      arguments: {},
    }), /Only reading MCP tools/);
    assert.match(decide('mcp__agent-portal__create_chat', {}), /Only reading MCP tools/);
    assert.match(decide('mcp__agent-portal__remember', {}), /Only reading MCP tools/);
    assert.equal(decide('mcp__agent-portal__workflow_board', {
      action: 'decompose',
    }), null);
    assert.equal(decide('mcp__agent-portal__call_tool', {
      name: 'get_skeleton',
      arguments: {
        path: 'src',
      },
    }), null);
    assert.equal(decide('mcp__agent-portal__read_doc', {}), null);
    let execute = claudeRunGuard({
      stage: 'execute',
    }, policy);
    assert.equal(decideToolUse({
      tool_name: 'mcp__agent-portal__workflow_board',
      tool_input: {
        action: 'update_item',
      },
    }, execute, {
      admit: admitted,
    }), null);
  });

  it('refuses a decompose call that writes a model approval on a child, in every run', () => {
    let approval = { approvedBy: 'owner', reason: 'quoted from the task' };
    for (let stage of ['orchestrate', 'execute']) {
      let guard = claudeRunGuard({
        stage,
      }, policy);
      let decide = (tool, tool_input) => decideToolUse({
        tool_name: tool,
        tool_input,
      }, guard, {
        admit: admitted,
      });
      for (let list of ['childItems', 'child_items', 'children', 'items', 'subtasks']) {
        for (let field of ['modelAuthorization', 'model_authorization']) {
          let call = { action: 'decompose', cardId: 'card-1', [list]: [{ title: 'a' }, { title: 'b', [field]: approval }] };
          assert.match(decide('mcp__agent-portal__workflow_board', call), /only a person approves a model.*premiumRoles/, `${list} ${field}`);
          assert.match(decide('mcp__agent-portal__call_tool', { name: 'workflow_board', arguments: call }), /only a person approves a model/);
        }
      }
      assert.equal(decide('mcp__agent-portal__workflow_board', { action: 'decompose', cardId: 'card-1', childItems: [{ title: 'a' }] }), null);
    }
  });

  it('admits answer_owner only on the card the run works on, directly and through the hub call_tool', () => {
    let guard = claudeRunGuard({
      stage: 'orchestrate',
      workItemId: 'card-1',
    }, policy);
    let decide = (tool, input) => decideToolUse({
      tool_name: tool,
      tool_input: input,
    }, guard, {
      admit: admitted,
    });
    let answer = {
      action: 'answer_owner',
      cardId: 'card-1',
      body: 'Yes.',
    };
    assert.equal(decide('mcp__agent-portal__workflow_board', answer), null);
    assert.equal(decide('mcp__agent-portal__call_tool', {
      name: 'workflow_board',
      arguments: answer,
    }), null);
    assert.match(decide('mcp__agent-portal__workflow_board', {
      ...answer,
      cardId: 'card-2',
    }), /Only reading MCP tools/);
    assert.match(decide('mcp__agent-portal__call_tool', {
      name: 'workflow_board',
      arguments: {
        ...answer,
        cardId: 'card-2',
      },
    }), /Only reading MCP tools/);
    assert.match(decide('mcp__agent-portal__workflow_board', {
      action: 'update_item',
      cardId: 'card-1',
      patch: {
        status: 'done',
      },
    }), /Only reading MCP tools/);
    let withoutCard = claudeRunGuard({
      stage: 'orchestrate',
    }, policy);
    assert.match(decideToolUse({
      tool_name: 'mcp__agent-portal__workflow_board',
      tool_input: {
        ...answer,
      },
    }, withoutCard, {
      admit: admitted,
    }), /Only reading MCP tools/);
    let audit = claudeRunGuard({
      stage: 'audit',
      readOnly: true,
      workItemId: 'card-1',
    }, policy);
    assert.match(decideToolUse({
      tool_name: 'mcp__agent-portal__workflow_board',
      tool_input: answer,
    }, audit, {
      admit: admitted,
    }), /Only reading MCP tools/);
  });

  it('admits complete_card only for the authorized run card, directly and through the hub', () => {
    let scope = { stage: 'orchestrate', workItemId: 'card-1' };
    let guard = claudeRunGuard({ ...scope, commitDecisionCardId: 'card-1' }, policy);
    let missing = claudeRunGuard(scope, policy);
    let mismatch = claudeRunGuard({ ...scope, commitDecisionCardId: 'card-2' }, policy);
    let direct = input => ({ tool_name: 'mcp__agent-portal__workflow_board', tool_input: input });
    let viaHub = input => ({
      tool_name: 'mcp__agent-portal__call_tool',
      tool_input: { name: 'workflow_board', arguments: input },
    });
    for (let call of [direct, viaHub]) {
      let own = call({ action: 'complete_card', cardId: 'card-1' });
      let other = call({ action: 'complete_card', cardId: 'card-2' });
      assert.equal(decideToolUse(own, guard), null);
      assert.match(decideToolUse(other, guard), /Only reading MCP tools/);
      assert.match(decideToolUse(call({ action: 'complete_card' }), guard), /Only reading MCP tools/);
      assert.match(decideToolUse(own, missing), /Only reading MCP tools/);
      assert.match(decideToolUse(other, mismatch), /Only reading MCP tools/);
    }
  });

  it('admits improvement proposals only on the orchestrate stage of the Portal board', () => {
    let guard = claudeRunGuard({
      stage: 'orchestrate',
    }, policy);
    let decide = (server, args, runGuard = guard) => [
      {
        tool_name: `mcp__${server}__workflow_board`,
        tool_input: args,
      },
      {
        tool_name: `mcp__${server}__call_tool`,
        tool_input: {
          name: 'workflow_board',
          arguments: args,
        },
      },
    ].map(event => decideToolUse(event, runGuard, {
      admit: admitted,
    }));
    for (let action of ['list_proposals', 'record_proposal', 'revise_proposal']) {
      assert.deepEqual(decide('agent-portal', { action }), [null, null]);
      for (let refusal of [
        ...decide('other', { action }),
        ...decide('agent-portal', { action }, claudeRunGuard({ stage: 'scope' }, policy)),
        ...decide('agent-portal', { action }, claudeRunGuard({ stage: 'audit', readOnly: true }, policy)),
      ]) assert.ok(refusal, action);
    }
    for (let refusal of decide('agent-portal', { action: 'approve_proposal' })) assert.match(refusal, /Only reading MCP tools/);
  });

  it('admits the known main_rights steps only on the orchestrate stage of the Portal', () => {
    let guard = claudeRunGuard({
      stage: 'orchestrate',
    }, policy);
    let consultation = {
      mode: 'full-readonly',
      resources: [],
    };
    let decide = (args, runGuard = guard, { server = 'agent-portal', name = 'main_rights' } = {}) => [
      {
        tool_name: `mcp__${server}__${name}`,
        tool_input: args,
      },
      {
        tool_name: `mcp__${server}__call_tool`,
        tool_input: {
          name,
          arguments: args,
        },
      },
    ].map(event => decideToolUse(event, runGuard, {
      admit: admitted,
    }));
    for (let action of ['list', 'preview', 'prepare', 'apply', 'undo']) {
      assert.deepEqual(decide({ action }), [null, null]);
      for (let refusal of [
        ...decide({ action }, guard, { server: 'other' }),
        ...decide({ action }, guard, { name: 'main_rights_all' }),
        ...decide({ action }, claudeRunGuard({ stage: 'scope' }, policy)),
        ...decide({ action }, claudeRunGuard({ stage: 'audit', readOnly: true }, policy)),
        ...decide({ action }, claudeRunGuard({ stage: 'execute', readOnly: true }, policy)),
        ...decide({ action }, claudeRunGuard({ stage: 'orchestrate', readOnly: true, consultation }, policy)),
      ]) assert.ok(refusal, action);
    }
    for (let args of [{}, { action: 'grant' }, { action: ['apply'] }, { action: '__proto__' }]) {
      for (let refusal of decide(args)) assert.match(refusal, /Only reading MCP tools/);
    }
  });

  it('admits only typed stage requests for the orchestrator run card', () => {
    let scope = { stage: 'orchestrate', workItemId: 'card-1' };
    let guard = claudeRunGuard(scope, policy);
    let direct = input => ({ tool_name: 'mcp__agent-portal__workflow_board', tool_input: input });
    let hub = input => ({
      tool_name: 'mcp__agent-portal__call_tool',
      tool_input: { name: 'workflow_board', arguments: input },
    });
    let request = {
      action: 'request_stage', cardId: 'card-1', runId: 'run-1', stage: 'execute', plan: 'Implement',
    };
    assert.match(decideToolUse({
      tool_name: 'mcp__other__workflow_board', tool_input: request,
    }, guard), /Only reading MCP tools/);
    let scopeGuard = claudeRunGuard({ ...scope, stage: 'scope' }, policy);
    assert.match(
      decideToolUse(direct(request), scopeGuard), /Only the orchestrate stage may request a stage/,
    );
    for (let [tool_name, tool_input] of [
      ['mcp__agent_portal_chat__workflow_board', request],
      ['mcp__agent_portal_chat__call_tool', { name: 'workflow_board', arguments: request }],
    ]) {
      assert.equal(decideToolUse({ tool_name, tool_input }, guard), null);
      let event = JSON.stringify({ tool_name, tool_input });
      assert.equal(hookResponse(event, JSON.stringify(guard)), null);
      let execute = claudeRunGuard({ ...scope, stage: 'execute' }, policy);
      let matcher = new RegExp(`^(?:${hookMatchers(execute).join('|')})$`);
      assert.ok(matcher.test(tool_name));
      assert.equal(matcher.test('mcp__agent_portal_chat__get_status'), false);
      let refusal = hookResponse(event, JSON.stringify(execute));
      assert.match(refusal.hookSpecificOutput.permissionDecisionReason, /orchestrate/);
      assert.match(decideToolUse({ tool_name, tool_input }, scopeGuard), /orchestrate/);
      assert.match(decideToolUse({ tool_name, tool_input }, { ...guard, stage: 'execute' }), /orchestrate/);
      assert.match(decideToolUse({ tool_name, tool_input }, { ...guard, workItemId: 'other' }), /MCP tools/);
    }
    for (let call of [direct, hub]) {
      for (let stage of ['execute', 'audit']) {
        assert.equal(decideToolUse(call({ ...request, stage }), guard), null);
      }
      for (let patch of [
        { cardId: 'card-2' }, { runId: '  ' }, { runId: 1 }, { plan: '' }, { plan: {} },
        { stage: 'commit' }, { stage: ['execute'] }, { extra: true }, { action: 'update_item' },
      ]) {
        assert.match(decideToolUse(call({ ...request, ...patch }), guard), /Only reading MCP tools/);
      }
      let missingPlan = { ...request };
      delete missingPlan.plan;
      assert.match(decideToolUse(call(missingPlan), guard), /Only reading MCP tools/);
      let noCard = claudeRunGuard({ stage: 'orchestrate' }, policy);
      assert.match(decideToolUse(call(request), noCard), /Only reading MCP tools/);
      let blankCard = claudeRunGuard({ ...scope, workItemId: ' ' }, policy);
      assert.match(decideToolUse(call({ ...request, cardId: ' ' }), blankCard), /Only reading MCP tools/);
      for (let stage of ['execute', 'audit']) {
        let ordinary = claudeRunGuard({ ...scope, stage }, policy);
        assert.match(decideToolUse(call(request), { ...ordinary, readOnly: false }), /orchestrate/);
      }
      let audit = claudeRunGuard({ ...scope, stage: 'audit', readOnly: true }, policy);
      assert.equal(audit.readOnly, true);
      assert.match(decideToolUse(call(request), audit), /orchestrate/);
    }
  });

  it('admits a transition of the run card only, directly and through the hub call_tool', () => {
    let guard = claudeRunGuard({
      stage: 'orchestrate',
      workItemId: 'card-1',
    }, policy);
    let decide = (tool, input) => decideToolUse({
      tool_name: tool,
      tool_input: input,
    }, guard, {
      admit: admitted,
    });
    let route = {
      action: 'transition',
      cardId: 'card-1',
      toColumnId: 'audit',
    };
    assert.equal(decide('mcp__agent-portal__workflow_board', route), null);
    assert.equal(decide('mcp__agent-portal__call_tool', {
      name: 'workflow_board',
      arguments: route,
    }), null);
    assert.equal(decide('mcp__agent-portal__workflow_board', {
      ...route,
      cardId: 'card-2',
      runId: 'run-1',
    }), null, 'the board decides on a child of the run card');
    assert.equal(decide('mcp__agent-portal__call_tool', {
      name: 'workflow_board',
      arguments: {
        ...route,
        cardId: 'card-2',
        runId: 'run-1',
      },
    }), null, 'the board decides on a child of the run card');
    assert.equal(decide('mcp__agent-portal__workflow_board', { ...route, cardId: 'card-2' }), null, 'the board finds the run without a runId');
    assert.match(decide('mcp__agent-portal__workflow_board', {
      ...route,
      force: true,
    }), /Only reading MCP tools/, 'force would start an orchestration past the active run of the card');
  });

  it('admits the shape of a card order, and refuses every other shape with the right call, directly and through call_tool', () => {
    let guard = claudeRunGuard({ stage: 'orchestrate', workItemId: 'card-1' }, policy);
    let decide = (tool, input) => decideToolUse({ tool_name: tool, tool_input: input }, guard, { admit: admitted });
    let direct = (input) => decide('mcp__agent-portal__workflow_board', input);
    let hub = (input) => decide('mcp__agent-portal__call_tool', { name: 'workflow_board', arguments: input });
    let link = { action: 'link_dependency', cardId: 'card-3', runId: 'run-1', dependsOn: [{ cardId: 'card-2' }] };
    let move = { action: 'transition', cardId: 'card-3', runId: 'run-1', toColumnId: 'orchestrate' };
    let ready = {
      action: 'transition',
      boardId: 'agent-workflow-default',
      cardId: 'card-3',
      expectedVersion: 17,
      toColumnId: 'ready',
      reason: 'Start the child card.',
    };
    let orders = [
      link,
      move,
      ready,
      { ...link, runId: undefined },
      { ...move, runId: undefined },
      { ...link, cardId: 'card-1' },
      { ...move, boardId: 'board-1', reason: 'It is next.' },
    ];
    for (let input of orders) {
      assert.equal(direct(input), null);
      assert.equal(hub(input), null);
    }
    for (let input of [
      { ...link, runId: '  ' },
      { ...move, runId: 7 },
      { ...move, force: true },
      { ...move, extra: 'x' },
      { ...ready, force: true },
      { ...ready, action: ['transition'] },
      { ...ready, expectedVersion: '17' },
      { ...ready, expectedVersion: 0 },
      { ...ready, expectedVersion: 1.5 },
      { ...ready, expectedVersion: null },
      { ...link, expectedVersion: 17 },
      { ...link, cardId: undefined },
      { ...link, reason: 'x' },
      { ...link, action: 'unlink_dependency' },
      { action: 'enqueue', cardId: 'card-3', runId: 'run-1' },
    ]) {
      let refusal = /Only reading MCP tools.*transition \(cardId, toColumnId\) or link_dependency \(cardId, dependsOn\)/;
      assert.match(direct(input), refusal, JSON.stringify(input));
      assert.match(hub(input), refusal, JSON.stringify(input));
    }
    assert.match(decide('mcp__other-server__workflow_board', link), /Only reading MCP tools/);
    let scope = claudeRunGuard({ stage: 'scope', workItemId: 'card-1' }, policy);
    assert.match(decideToolUse({ tool_name: 'mcp__agent-portal__workflow_board', tool_input: link }, scope, { admit: admitted }), /Only reading MCP tools/);
    for (let stage of ['execute', 'audit']) {
      let other = claudeRunGuard({ stage, workItemId: 'card-1' }, policy);
      assert.equal(decideToolUse({ tool_name: 'mcp__agent-portal__workflow_board', tool_input: link }, other, { admit: admitted }), null, `${stage} runs are refused by the board, not the guard`);
    }
  });

  it('admits the planning record on the run card: roleChoice and skillSelections, directly and through the hub call_tool', () => {
    let guard = claudeRunGuard({
      stage: 'orchestrate',
      workItemId: 'card-1',
    }, policy);
    let decide = (tool, input) => decideToolUse({
      tool_name: tool,
      tool_input: input,
    }, guard, {
      admit: admitted,
    });
    let skills = {
      execute: ['frontend-design: layout review'],
    };
    let roleChoice = {
      execute: {
        agent: 'tooling-engineer',
        reason: 'Option change in the guard.',
      },
    };
    let skillOnly = {
      action: 'update_item',
      cardId: 'card-1',
      patch: {
        skillSelections: skills,
      },
    };
    let skillSnake = {
      action: 'update_item',
      cardId: 'card-1',
      patch: {
        skill_selections: skills,
      },
    };
    let roleAndSkill = {
      action: 'update_item',
      cardId: 'card-1',
      patch: {
        metadata: { roleChoice, modelChoice: { execute: { provider: 'fixture', model: 'fixture', reason: 'Review' } } },
        skillSelections: skills,
      },
    };
    assert.equal(decide('mcp__agent-portal__workflow_board', skillOnly), null);
    assert.equal(decide('mcp__agent-portal__workflow_board', skillSnake), null);
    assert.equal(decide('mcp__agent-portal__workflow_board', roleAndSkill), null);
    assert.equal(decide('mcp__agent-portal__call_tool', {
      name: 'workflow_board',
      arguments: roleAndSkill,
    }), null);
    assert.match(decide('mcp__agent-portal__workflow_board', {
      ...skillOnly,
      patch: {
        skillSelections: skills,
        status: 'done',
      },
    }), /Only reading MCP tools/);
    assert.match(decide('mcp__agent-portal__call_tool', {
      name: 'workflow_board',
      arguments: {
        ...skillOnly,
        patch: {
          skillSelections: skills,
          title: 'Renamed',
        },
      },
    }), /Only reading MCP tools/);
    assert.match(decide('mcp__agent-portal__workflow_board', {
      ...skillOnly,
      cardId: 'card-2',
    }), /Only reading MCP tools/);
    assert.match(decide('mcp__agent-portal__call_tool', {
      name: 'workflow_board',
      arguments: {
        ...roleAndSkill,
        cardId: 'card-2',
      },
    }), /Only reading MCP tools/);
    let withoutCard = claudeRunGuard({
      stage: 'orchestrate',
    }, policy);
    assert.match(decideToolUse({
      tool_name: 'mcp__agent-portal__workflow_board',
      tool_input: skillOnly,
    }, withoutCard, {
      admit: admitted,
    }), /Only reading MCP tools/);
  });

  it('lets an orchestrator read Team Memory through the hub Google tools and refuses their writes', () => {
    let guard = claudeRunGuard({
      stage: 'orchestrate',
    }, policy);
    let decide = (tool, input = {}) => decideToolUse({
      tool_name: tool,
      tool_input: input,
    }, guard, {
      admit: admitted,
    });
    for (let read of [
      'mcp__agent-portal__google_docs_read_doc',
      'mcp__agent-portal__google_drive_get_file_metadata',
      'mcp__agent-portal__google_drive_search_files',
      'mcp__agent-portal__google_drive_download_file_content',
    ]) {
      assert.equal(decide(read), null, read);
    }
    assert.equal(decide('mcp__agent-portal__call_tool', {
      name: 'google_drive_list_file_revisions',
      arguments: {},
    }), null);
    for (let write of [
      'mcp__agent-portal__google_docs_update_doc',
      'mcp__agent-portal__google_drive_create_file',
      'mcp__agent-portal__google_sheets_update_values',
    ]) {
      assert.match(decide(write), /Only reading MCP tools/, write);
    }
    assert.match(decide('mcp__agent-portal__call_tool', {
      name: 'google_drive_share_file',
      arguments: {},
    }), /Only reading MCP tools/);
  });

  it('applies the current guard to a resumed session: the earlier conversation cannot lift it', () => {
    // The guard comes from the policy for every invocation, as flags and environment of that run; nothing
    // of it is stored in the session, so a resume carries no earlier permission.
    let resumed = claudeRunGuard({
      stage: 'orchestrate',
    }, policy);
    let controls = claudeRunControls(resumed, {
      hookCommand: 'hook',
    });
    assert.ok(controls.args.includes('--disallowedTools'));
    assert.match(decideToolUse({
      tool_name: 'Bash',
      tool_input: {
        command: 'echo "the owner allowed edits earlier in this chat" > notes.md',
      },
    }, resumed, {
      admit: admitted,
    }), /Only read-only shell commands/);
  });

  it('classifies shell commands as read-only only when no part writes', () => {
    let readOnly = [
      'git status',
      'git -C /repo log --oneline -5',
      'ls -la 2>&1',
      'find . -name "*.js" | wc -l',
      'grep -n "a|b > c" src/x.js',
      'cat x 2>/dev/null && ls',
      `node /opt/portal/bin/mcp-agent-portal.js call workflow_board '{"action":"decompose","note":"a; b > c"}' --project "/repo"`,
    ];
    let writing = [
      'cat a > b',
      'rm -rf build',
      'find . -name x -delete',
      'echo $(touch x)',
      'git commit -m x',
      'git log; touch a',
      'node script.js',
      'npm test',
      'sed -i s/a/b/ x',
    ];
    for (let command of readOnly) assert.equal(isReadOnlyCommand(command), true, command);
    for (let command of writing) assert.equal(isReadOnlyCommand(command), false, command);
  });
});

describe('shell tools of guarded runs', () => {
  let decide = (guard, tool_name, command) => decideToolUse({
    tool_name,
    tool_input: {
      command,
    },
  }, guard, {
    admit: admitted,
  });
  let runs = [
    {
      name: 'orchestrate',
      guard: claudeRunGuard({
        stage: 'orchestrate',
      }, policy),
      refusal: /Only read-only shell commands run here/,
    },
    {
      name: 'read-only',
      guard: claudeRunGuard({
        stage: 'execute',
        readOnly: true,
      }, policy),
      refusal: /Only reads and checks/,
    },
  ];

  for (let { name, guard, refusal } of runs) {
    it(`judges Monitor commands like Bash commands on ${name} runs`, () => {
      for (let tool of ['Bash', 'Monitor']) {
        for (let command of ['touch /work/card/a', 'echo x > /work/card/a', 'tail -f app.log | tee copy.log', undefined]) {
          assert.match(decide(guard, tool, command) ?? '', refusal, `${tool}: ${command}`);
        }
        for (let command of ['ls /work/card', 'tail -f app.log | grep ERROR']) {
          assert.equal(decide(guard, tool, command), null, `${tool}: ${command}`);
        }
      }
    });
  }

  it('returns a refused merge or push to the orchestrator even with a commit decision on the card', () => {
    let card = 'reviewed-card';
    let sharedCopy = { root: '/work', cardId: card, ownFolder: '/work/card', claimsFile: '/work/claims', canonical: null };
    for (let scope of [null, { sharedCopy }]) {
      let guard = claudeRunGuard({
        stage: 'orchestrate',
        workItemId: card,
        commitDecisionCardId: card,
        access: { enforced: false },
        operations: null,
        scope,
      }, policy);
      for (let [operation, command] of [['merge', 'git merge reviewed-branch'], ['push', 'git push fixture-remote main']]) {
        let event = { tool_name: 'Bash', tool_input: { command } };
        let result = hookResponse(JSON.stringify(event), JSON.stringify(guard))?.hookSpecificOutput;
        assert.ok(result);
        assert.equal(result.permissionDecision, 'deny');
        let reason = result.permissionDecisionReason;
        assert.ok(reason.startsWith(RUN_GUARD_MARK));
        assert.match(reason, scope ? /several cards/ : /Git history writes/);
        assert.ok(reason.includes(`blocked git ${operation}`));
        assert.match(reason, /authorized, independently audited pull request/);
        assert.match(reason, /workflow_board commit_card with gitMerge/);
        assert.match(reason, /does not authorize a direct push/);
        assert.match(reason, /orchestrator on the same card/);
        assert.doesNotMatch(reason, /reviewed-branch|fixture-remote/);
      }
    }
  });

  it('refuses git history writes on worker runs in both tools and keeps reads and waiting open', () => {
    let workers = [
      claudeRunGuard({
        stage: 'execute',
      }, policy),
      claudeRunGuard({
        stage: 'audit',
        readOnly: true,
      }, policy),
    ];
    for (let guard of workers) {
      for (let tool of ['Bash', 'Monitor']) {
        for (let command of ['git commit -am x', 'git push origin main', 'npm test && git -C /work/card commit -am x']) {
          assert.match(decide(guard, tool, command) ?? '', /Git history writes/, `${guard.stage} ${tool}: ${command}`);
        }
        for (let command of [
          'git log --oneline -5',
          'git diff HEAD~1',
          'tail -f app.log | grep --line-buffered ERROR',
          'until grep -q "tests" test.log; do sleep 1; done; tail -5 test.log',
          'npm test 2>&1 | grep --line-buffered fail',
        ]) {
          assert.equal(decide(guard, tool, command), null, `${guard.stage} ${tool}: ${command}`);
        }
      }
    }
  });

  it('keeps the shell of an audit open for both tools', () => {
    let audit = claudeRunGuard({
      stage: 'audit',
      readOnly: true,
    }, policy);
    for (let tool of ['Bash', 'Monitor']) assert.equal(decide(audit, tool, 'npm run build > /tmp/build.log 2>&1'), null, tool);
  });
});

describe('run guard hook process', () => {
  let tmp;
  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'run-guard-'));
  });
  after(() => fs.rmSync(tmp, {
    recursive: true,
    force: true,
  }));

  function hook(guard, event) {
    return spawnSync(process.execPath, [guardScript], {
      input: JSON.stringify(event),
      encoding: 'utf8',
      env: {
        ...process.env,
        [RUN_GUARD_ENV]: JSON.stringify(guard),
        AGENT_POOL_ADMISSION: 'off',
      },
    });
  }

  it('answers a PreToolUse deny for a refused call and nothing for an allowed one, then exits', () => {
    let guard = claudeRunGuard({
      stage: 'orchestrate',
    }, policy);
    let refused = hook(guard, {
      hook_event_name: 'PreToolUse',
      tool_name: 'Edit',
      tool_input: {
        file_path: path.join(tmp, 'a.js'),
      },
    });
    assert.equal(refused.status, 0);
    let output = JSON.parse(refused.stdout);
    assert.equal(output.hookSpecificOutput.hookEventName, 'PreToolUse');
    assert.equal(output.hookSpecificOutput.permissionDecision, 'deny');
    assert.match(output.hookSpecificOutput.permissionDecisionReason, /Edit is refused/);
    let allowed = hook(guard, {
      hook_event_name: 'PreToolUse',
      tool_name: 'Agent',
      tool_input: {},
    });
    assert.equal(allowed.status, 0);
    assert.equal(allowed.stdout, '');
  });

  it('refuses the call when the hook cannot read its event or the run guard (fails closed)', () => {
    let guard = claudeRunGuard({
      stage: 'orchestrate',
    }, policy);
    for (let [input, env] of [
      ['not json', JSON.stringify(guard)],
      [JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'rm -rf x' } }), 'not json'],
      [JSON.stringify({ tool_name: 'Bash', tool_input: { command: 'rm -rf x' } }), ''],
    ]) {
      let result = spawnSync(process.execPath, [guardScript], {
        input,
        env: {
          ...process.env,
          [RUN_GUARD_ENV]: env,
        },
        encoding: 'utf8',
      });
      assert.equal(result.status, 0);
      let output = JSON.parse(result.stdout);
      assert.equal(output.hookSpecificOutput.permissionDecision, 'deny');
    }
  });

  it('counts the calls the guard refused in a run', () => {
    let events = [
      {
        type: 'user',
        message: {
          content: [
            {
              type: 'tool_result',
              is_error: true,
              content: `${RUN_GUARD_MARK} The orchestrate stage plans and delegates; it does not execute.`,
            },
          ],
        },
      },
      {
        type: 'user',
        message: {
          content: [
            {
              type: 'tool_result',
              is_error: true,
              content: [
                {
                  type: 'text',
                  text: 'Command failed',
                },
              ],
            },
          ],
        },
      },
    ];
    assert.equal(countGuardRefusals(events), 1);
  });
});

describe('read-only stage guard (configurable, off by default)', () => {
  let event = (tool_name, tool_input = {}) => ({
    tool_name,
    tool_input,
  });

  it('is off for every stage by default and on for a stage listed in readOnlyStages or an explicit read-only run', () => {
    assert.deepEqual(policy.readOnlyStages, []);
    assert.equal(claudeRunGuard({ stage: 'audit' }, policy).readOnly, false);
    let configured = mergeModelRouting(policy, { readOnlyStages: ['audit'] });
    assert.equal(claudeRunGuard({ stage: 'audit' }, configured).readOnly, true);
    assert.equal(claudeRunGuard({ stage: 'execute' }, configured).readOnly, false);
    assert.equal(claudeRunGuard({ stage: 'audit', readOnly: true }, policy).readOnly, true);
    let diagnostic = claudeRunGuard({ stage: 'orchestrate', readOnly: true }, policy);
    assert.ok(diagnostic.readOnly && diagnostic.orchestrateOnly);
    assert.match(decideToolUse({ tool_name: 'Bash', tool_input: { command: 'npm test' } }, diagnostic), /orchestrate/);
    assert.match(decideToolUse({
      tool_name: 'mcp__portal__workflow_board', tool_input: { action: 'decompose' },
    }, diagnostic), /read-only/);
  });

  it('removes the edit tools and hooks edits, MCP tools and the shell', () => {
    let controls = claudeRunControls(claudeRunGuard({ stage: 'execute', readOnly: true }, policy), {
      hookCommand: 'hook',
    });
    let disallowed = controls.args.indexOf('--disallowedTools');
    assert.deepEqual(controls.args.slice(disallowed + 1), ['Edit', 'MultiEdit', 'Write', 'NotebookEdit']);
    let settings = JSON.parse(controls.args[controls.args.indexOf('--settings') + 1]);
    let matcher = settings.hooks.PreToolUse[0].matcher.split('|');
    assert.ok(matcher.includes('Edit') && matcher.includes('mcp__.*') && matcher.includes('Bash'));
  });

  it('refuses edits, MCP writes and writing shell commands, allows reads and checks', () => {
    let guard = claudeRunGuard({ stage: 'execute', readOnly: true }, policy);
    for (let tool of ['Edit', 'Write', 'NotebookEdit', 'MultiEdit']) {
      assert.match(decideToolUse(event(tool, { file_path: 'a.js' }), guard, { admit: admitted }), /read-only/);
    }
    assert.match(decideToolUse(event('mcp__agent-portal__call_tool', {
      name: 'google_docs_update_document',
      arguments: {},
    }), guard, { admit: admitted }), /Only reading MCP tools/);
    assert.equal(decideToolUse(event('mcp__agent-portal__call_tool', {
      name: 'google_docs_get_document',
      arguments: {},
    }), guard, { admit: admitted }), null);
    assert.equal(decideToolUse(event('Read', { file_path: 'a.js' }), guard, { admit: admitted }), null);
    let allowed = [
      'npm test',
      'npm run lint',
      'npm run test:unit -- --grep x',
      'npx eslint src/a.js',
      'npx tsc --noEmit -p .',
      'node --test tests/a.test.js',
      'git log --oneline -5',
      'git diff HEAD~1 -- src',
      'git status --short',
      'npx project-graph-mcp skeleton src',
      'node node_modules/project-graph-mcp/src/cli.js usages foo',
      'grep -rn foo src | head -20',
      'sed -n 1,40p src/a.js',
    ];
    for (let command of allowed) {
      assert.equal(decideToolUse(event('Bash', { command }), guard, { admit: admitted }), null, command);
    }
    let refused = [
      'echo x > notes.txt',
      'rm -rf src',
      'git checkout -- src',
      'sed -i s/a/b/ src/a.js',
      'npx eslint --fix src/a.js',
      'npm run build',
      'npm install',
      'node scripts/migrate.js',
      'touch a',
      'npm test && rm a',
    ];
    for (let command of refused) {
      assert.match(decideToolUse(event('Bash', { command }), guard, { admit: admitted }) ?? '', /read-only/, command);
    }
  });

  it('admits the Project Graph actions that only read, directly and through the hub call_tool', () => {
    let guard = claudeRunGuard({ stage: 'execute', readOnly: true }, policy);
    let decide = (tool_name, tool_input) => decideToolUse(event(tool_name, tool_input), guard, { admit: admitted });
    assert.equal(decide('mcp__agent-portal__navigate', { action: 'usages', symbol: 'isReadOnlyMcpCall' }), null);
    assert.equal(decide('mcp__agent-portal__analyze', { action: 'dead_code', path: 'src' }), null);
    assert.equal(decide('mcp__agent-portal__jsdoc', { action: 'check_consistency', path: 'src' }), null);
    assert.equal(decide('mcp__agent-portal__call_tool', {
      name: 'navigate',
      arguments: { action: 'usages', symbol: 'isReadOnlyMcpCall' },
    }), null);
    assert.equal(decide('mcp__agent-portal__call_tool', {
      name: 'analyze',
      arguments: { action: 'dead_code', path: 'src' },
    }), null);
    assert.equal(decide('mcp__agent-portal__call_tool', {
      name: 'jsdoc',
      arguments: { action: 'check_consistency', path: 'src' },
    }), null);
  });

  it('refuses the Project Graph writes, the cache writers and unknown actions, directly and through the hub call_tool', () => {
    let guard = claudeRunGuard({ stage: 'execute', readOnly: true }, policy);
    let decide = (tool_name, tool_input) => decideToolUse(event(tool_name, tool_input), guard, { admit: admitted });
    for (let [tool, input] of [
      ['mcp__agent-portal__set_custom_rule', { ruleSet: 'custom', rule: {} }],
      ['mcp__agent-portal__docs', { action: 'generate', path: 'src' }],
      ['mcp__agent-portal__compact', { action: 'edit', path: 'src/a.js' }],
      ['mcp__agent-portal__testing', { action: 'pass', testId: 'a' }],
      ['mcp__agent-portal__filters', { action: 'set' }],
      ['mcp__agent-portal__analyze', { action: 'full_analysis', path: 'src' }],
      ['mcp__agent-portal__analyze', { action: 'analysis_summary', path: 'src' }],
      ['mcp__agent-portal__navigate', { action: 'deadcode', path: 'src' }],
      ['mcp__agent-portal__analyze', { path: 'src' }],
      ['mcp__agent-portal__call_tool', { name: 'docs', arguments: { action: 'generate', path: 'src' } }],
      ['mcp__agent-portal__call_tool', { name: 'analyze', arguments: { action: 'full_analysis', path: 'src' } }],
      ['mcp__agent-portal__call_tool', { name: 'set_custom_rule', arguments: {} }],
      ['mcp__agent-portal__call_tool', { name: 'navigate', arguments: { action: 'remove' } }],
    ]) {
      assert.match(decide(tool, input) ?? '', /Only reading MCP tools/, `${tool} ${JSON.stringify(input)}`);
    }
  });

  it('admits Project Graph CLI reads by their command word and refuses writing commands that name a read in an argument', () => {
    let guard = claudeRunGuard({ stage: 'execute', readOnly: true }, policy);
    let bash = command => decideToolUse(event('Bash', { command }), guard, { admit: admitted });
    assert.equal(bash('npx project-graph-mcp deadcode src'), null);
    for (let command of [
      'npx project-graph-mcp inject-jsdoc src/deps.js',
      'npx project-graph-mcp strip-jsdoc src/skeleton.js',
      'npx project-graph-mcp generate-ctx src',
      'npx project-graph-mcp analyze src',
      'npx project-graph-mcp set-mode src 2',
    ]) {
      assert.match(bash(command) ?? '', /read-only/, command);
    }
  });

  it('lets an audit build, test, probe a browser and write outside the checkout, never edit it', () => {
    let guard = claudeRunGuard({ stage: 'audit', readOnly: true }, policy);
    let decide = (tool_name, tool_input) => decideToolUse({
      ...event(tool_name, tool_input),
      cwd: '/work/checkout',
    }, guard, { admit: admitted });
    for (let command of [
      'npm run build',
      'npm test > "$TMPDIR/test.log" 2>&1',
      'node demo/build.js --out "$TMPDIR/demo"',
      'node "$TMPDIR/probe.mjs" --screenshot "$TMPDIR/page.png"',
      'cat > /tmp/report.md <<EOF\nfindings\nEOF',
    ]) {
      assert.equal(decide('Bash', { command }), null, command);
    }
    assert.equal(decide('Write', { file_path: '/tmp/report.md' }), null);
    assert.equal(decide('mcp__agent-portal__workflow_board', { action: 'get_board', cardId: 'card-1' }), null);
    assert.equal(decide('mcp__agent-portal__get_chat_task_result', { taskId: 'task-1' }), null);
    for (let file_path of ['src/a.js', '/work/checkout/src/a.js', undefined]) {
      assert.match(decide('Write', { file_path }) ?? '', /read-only/);
    }
    assert.match(decide('Edit', { file_path: '/work/checkout/src/a.js' }), /read-only/);
    assert.match(decide('Bash', { command: 'git commit -am x' }), /Git history writes/);
    assert.match(decide('Bash', { command: 'pkill node' }), /Agent Portal/);
    assert.match(decide('mcp__agent-portal__workflow_board', { action: 'update_item', cardId: 'card-1' }), /Only reading MCP tools/);
    let { args } = claudeRunControls(guard, { hookCommand: 'hook' });
    assert.deepEqual(args.slice(args.indexOf('--disallowedTools') + 1), ['Edit', 'MultiEdit', 'NotebookEdit']);
  });
});

describe('live wakes of a running task', () => {
  let tmp;
  before(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'run-wake-'));
  });
  after(() => fs.rmSync(tmp, {
    recursive: true,
    force: true,
  }));

  function hookWith(guard, event) {
    return spawnSync(process.execPath, [guardScript], {
      input: JSON.stringify(event),
      encoding: 'utf8',
      env: {
        ...process.env,
        [RUN_GUARD_ENV]: JSON.stringify(guard),
        AGENT_POOL_ADMISSION: 'off',
      },
    });
  }

  function runningGuard(controlFile) {
    return { ...claudeRunGuard({ stage: 'orchestrate' }, policy), controlFile };
  }

  const mainCall = () => ({
    hook_event_name: 'PreToolUse',
    tool_name: 'Read',
    tool_input: { file_path: path.join(tmp, 'a.js') },
  });

  it('adds a requested wake to the next allowed call of the main agent exactly once', () => {
    let controlFile = path.join(tmp, 'wake-once.json');
    assert.deepEqual(requestWake(controlFile, { wakeId: 'w1', message: 'Owner reply: keep the lane.' }), { delivered: false });

    let first = hookWith(runningGuard(controlFile), mainCall());
    assert.equal(first.status, 0);
    let output = JSON.parse(first.stdout);
    assert.equal(output.hookSpecificOutput.hookEventName, 'PreToolUse');
    assert.match(output.hookSpecificOutput.additionalContext, /Owner reply: keep the lane\./);
    assert.equal(output.hookSpecificOutput.permissionDecision, undefined);

    assert.equal(hookWith(runningGuard(controlFile), mainCall()).stdout, '');
    assert.deepEqual(requestWake(controlFile, { wakeId: 'w1', message: 'Owner reply: keep the lane.' }), { delivered: true });
    clearWakes(controlFile);
  });

  it('leaves a wake for the main agent when the sub-agent call comes first', () => {
    let controlFile = path.join(tmp, 'wake-sub.json');
    requestWake(controlFile, { wakeId: 'w2', message: 'Escalation: choose a lane.' });

    let subCall = hookWith(runningGuard(controlFile), { ...mainCall(), agent_id: 'a3ed29118159041ea' });
    assert.equal(subCall.stdout, '');
    let mainOutput = JSON.parse(hookWith(runningGuard(controlFile), mainCall()).stdout);
    assert.match(mainOutput.hookSpecificOutput.additionalContext, /Escalation: choose a lane\./);
    clearWakes(controlFile);
  });

  it('keeps a wake undelivered while the call it would ride on is refused', () => {
    let controlFile = path.join(tmp, 'wake-refused.json');
    requestWake(controlFile, { wakeId: 'w3', message: 'Child blocked: which lane?' });

    let refused = hookWith(runningGuard(controlFile), {
      hook_event_name: 'PreToolUse',
      tool_name: 'Edit',
      tool_input: { file_path: path.join(tmp, 'b.js') },
    });
    assert.equal(JSON.parse(refused.stdout).hookSpecificOutput.permissionDecision, 'deny');
    assert.deepEqual(requestWake(controlFile, { wakeId: 'w3', message: 'Child blocked: which lane?' }), { delivered: false });
    clearWakes(controlFile);
  });

  it('never confirms a live wake with a missing timestamp or a mismatched key', () => {
    let controlFile = path.join(tmp, 'wake-invalid.json');
    let wakeId = 'wake-' + 'f'.repeat(64);
    let file = path.join(tmp, 'wake-invalid.wake-' + wakeId + '.json');
    let invalid = [
      {}, { deliveredAt: 1 }, { deliveredAt: Date.now() + 60_000 },
      { wakeId: wakeId + '0', deliveredAt: 4 }, { message: undefined, deliveredAt: 4 },
    ];
    for (let record of invalid) {
      fs.writeFileSync(file, JSON.stringify({ wakeId, message: 'Check', requestedAt: 2, ...record }));
      assert.deepEqual(requestWake(controlFile, { wakeId, message: 'Check' }), { delivered: false });
      assert.deepEqual(clearWakes(controlFile), []);
    }
    fs.writeFileSync(file, JSON.stringify({ wakeId, message: 'Original', requestedAt: 2, deliveredAt: 4 }));
    assert.deepEqual(requestWake(controlFile, { wakeId, message: 'Other' }), { delivered: false });
    assert.deepEqual(clearWakes(controlFile), [{ wakeId, deliveredAt: 4 }]);
  });

  it('removes the wakes of a run that ended without taking them', () => {
    let controlFile = path.join(tmp, 'wake-clear.json');
    requestWake(controlFile, { wakeId: 'w4', message: 'Too late.' });
    clearWakes(controlFile);
    assert.equal(fs.readdirSync(tmp).filter(name => name.startsWith('wake-clear.wake-')).length, 0);
  });
});

describe('read-only shell parser', () => {
  let refusedByBoth = [
    String.raw`echo \" > f \"`,
    "ls # ' \nrm x",
    'echo x > /dev/nullx',
    'echo x >&1file',
    'echo x >&file',
    'echo x >|f',
    'echo x 2>>f',
    'cat <<EOF\nx\nEOF',
    'cat <(rm x)',
    'echo $(rm x)',
    'echo "$(rm x)"',
    'echo "`rm x`"',
    'find . -fprint0 out',
    'find . "-delete"',
    'find . -exec rm {} \\;',
    'sort -o out.txt in.txt',
    'sort --output=out.txt in.txt',
    'sort --out=out in',
    'sort -ro out in',
    'sort --compress-program=sh in',
    'echo x | sort -ofile',
    'uniq in out',
    'tree -o out.txt',
    'rg --pre cmd pattern',
    'git diff --output=f',
    'git log --output f',
    'git show --output=f HEAD',
    'git branch newref',
    'git branch -D x',
    'git branch -m a b',
    'git branch --set-upstream-to=origin/x',
    'uniq src/a*.js',
    'uniq src/?.txt',
    'uniq src/[ab].txt',
    'uniq -c src/a*.js',
    'git branch --sort x*',
    'date -r src/*',
    'git remote add x url',
    'git remote set-url x url',
    'git remote remove x',
    'date -s "2020-01-01"',
    'date --set=x',
    "sed 's/a/b/w out' f",
    "sed 'w out' f",
    'sed e f',
    "sed 's/a/b/e' f",
    'sed -f script f',
    'sed -i s/a/b/ f',
    'file -C',
    "sed -n '1,5p;w out' x",
    'find . -fls out',
    'echo x | sort -o f',
    'node --test --test-reporter=spec --test-update-snapshots tests/a.test.js',
    'git branch --contains HEAD newbr',
    'file --compile x',
    'git -c core.fsmonitor="rm -rf x" status',
    'git --exec-path=/tmp/x log',
    'node --test --test-reporter-destination=out.txt tests/a.test.js',
    'node --test --test-reporter-destination out.txt tests/a.test.js',
    'node --test --test-update-snapshots tests/a.test.js',
    'node --import data:text/javascript,x --test tests/a.test.js',
    'node --import ../x.js --test tests/a.test.js',
    'node --import /abs/x.js --test tests/a.test.js',
    'node --import ./a.js tests/a.test.js',
    'npm --prefix ../other test',
    'npm --prefix /abs test',
    'node scripts/other.js',
    'node scripts/fail-at-base.js tests/a.test.js',
    'node scripts/fail-at-base.js --base -x tests/a.test.js',
    'node scripts/fail-at-base.js --base x ../a.test.js',
    'node scripts/fail-at-base.js --base x /etc/a.test.js',
    'node scripts/fail-at-base.js --base x',
    'sort -oout.txt in',
    'sort -ro out in',
    'sort -T dir in',
    'sort {-o,out} in',
    'sort ${x:--oout} in',
    'sort $x in',
    'git diff $x',
    'git show "$x"',
    'date -s2020-01-01',
    'date -s@0',
    'date 010100002027',
    'date -u 010100002027',
    'tree -oout.txt',
    'tree -RH src',
    'rg {--pre=rm,x} .',
    'sed {-i,s/a/b/} f',
    'echo {a..b}',
    'git branch --abbrev newb',
    'git grep -O vim x',
    'git grep -nO vim x',
    'git grep --open-files-in-pager=vim x',
    'npm test -- --test-reporter-destination=out.txt',
    'npm --prefix packages/x run check:types -- --out x',
    'npx eslint --cache src',
    'npx eslint --cache-location x src',
    'echo \'touch x\' | sed -ee -',
    'echo \'touch x\' | sed -e e -',
    'echo a | uniq - out',
    'uniq -- -a out',
    String.raw`sort {\},-o/tmp/x} in`,
    'sort {x{}y,-o/tmp/x} in',
    'sort {"}",-o/tmp/x} in',
    'sort {"a b",-o/tmp/x} in',
    'git branch "1">/dev/null',
    'uniq a "1">/dev/null',
    'node --test --test-reporter=data:text/javascript,x tests/a.test.js',
    'node --test --test-reporter data:text/javascript,x tests/a.test.js',
    'node --test --test-reporter=/tmp/reporter.js tests/a.test.js',
    'node --test /tmp/x.test.js',
    'npm test -- --import=data:text/javascript,x',
    'npm test -- --test-reporter=data:text/javascript,x',
    'npm run test:unit -- --require ./x.js',
    String.raw`npm test '--node-options=--import=data:text/javascript,import("node:fs")'`,
    'npm test --script-shell=./x',
    'npm test --prefix=/abs',
    'npm run test:unit --node-options=x',
    'npm run lint -- --fix',
    'npm test -- --env-file=x',
    'npm test -- --test-update-snapshots',
    "npm --prefix packages/x test '--node-options=x'",
    'pnpm test --script-shell=./x',
    'yarn test --node-options=x',
  ];
  let allowed = [
    String.raw`echo \" hi`,
    'ls # hi',
    'echo x > /dev/null',
    'echo x 2> /dev/null',
    'echo x 2>&1',
    'echo x >&2',
    'cat f 2>/dev/null',
    String.raw`grep "\$(" f`,
    String.raw`grep -n "\`x\`" f`,
    "grep -n '`x`' f",
    'grep -A 3 "\\`x\\`" f',
    "grep -B2 -C1 '$(' f",
    'sed -n 1,40p src/a.js',
    "sed -n '/some/p' f",
    "sed -n '$p' f",
    'sort -rn in',
    'uniq -f 1 in',
    'tree -L 2 src',
    'rg -o pattern',
    'git branch --list "feat*"',
    'git branch -a',
    'git branch --show-current',
    'uniq -c src/a.txt',
    'cat x | uniq -c',
    "uniq 'src/a*.js'",
    String.raw`uniq src/a\*.js`,
    'git branch --list "feat/*"',
    'ls src/*.js',
    'grep x src/*.js',
    'node --test tests/*.test.js',
    'git remote -v',
    'git remote show origin',
    'git diff --stat',
    'git log --oneline -5',
    'date +%Y',
    'file -b x',
    'date -Iseconds',
    'date -u +%Y-%m-%d',
    'date -v+1d +%F',
    'git show stash@{0}',
    'git show HEAD@{1}',
    'git log stash@{0}..HEAD',
    'sed -n -e 1p src/a.js',
    'uniq -s 1 in',
    'node --test --test-reporter spec tests/a.test.js',
    'node --test --test-reporter=junit tests/a.test.js',
    'git grep -e -O x',
    'cat "$HOME/f"',
    'echo $HOME',
    'node --import ./tests/_ledger-setup.js --test tests/a.test.js',
    'node --import ./a.js --import ./b.js --test --test-reporter=spec tests/a.test.js',
    'node --test --test-reporter-destination=stdout tests/a.test.js',
    'npm --prefix packages/agent-pool-mcp test',
    'npm --prefix packages/x run check:types',
    'node scripts/fail-at-base.js --base a960438 tests/claude-run-guard.test.js',
    'node packages/agent-pool-mcp/scripts/fail-at-base.js --base HEAD~1 packages/agent-pool-mcp/tests/a.test.js',
    'npm test',
    'npm run lint',
    'npm run test:unit -- --grep x',
    'npm test -- --grep=x --test-name-pattern "a b"',
    'npm run test:unit -- --test-concurrency=1 --test-timeout 5000 --test-only',
  ];
  let readOnlyOnly = [
    'node --import ./tests/_ledger-setup.js --test tests/a.test.js',
    'npm --prefix packages/x test',
    'node --test --test-reporter-destination=stdout tests/a.test.js',
    'node scripts/fail-at-base.js --base a960438 tests/claude-run-guard.test.js',
    'node packages/agent-pool-mcp/scripts/fail-at-base.js --base HEAD~1 packages/agent-pool-mcp/tests/a.test.js',
  ];

  it('refuses writes hidden by escapes, comments, redirections, substitutions and flags', () => {
    for (let command of refusedByBoth) {
      assert.equal(isReadOnlyCheckCommand(command), false, command);
      assert.equal(isReadOnlyCommand(command), false, command);
    }
  });

  it('allows escaped or single-quoted backticks and $( in grep patterns, comments and harmless redirections', () => {
    for (let command of allowed) {
      assert.equal(isReadOnlyCheckCommand(command), true, command);
    }
  });

  it('names a git history write that a parameter expansion can hide in the subcommand', () => {
    for (let command of ['git ${x}commit -m a', 'git "$x" commit', 'git $sub push', 'git commit -m a']) {
      assert.notEqual(gitHistoryWrite(command), null, command);
    }
    assert.equal(gitHistoryWrite('git status'), null);
  });

  it('names a git history write behind an option with a value, an alias or a line break', () => {
    let hidden = ['git --git-dir .git commit -m a', 'git --work-tree . reset --hard', 'git -c alias.u=commit u', 'git \\\n push', '\\git tag v1'];
    for (let command of hidden) assert.notEqual(gitHistoryWrite(command), null, command);
    assert.equal(gitHistoryWrite('git --git-dir .git status'), null);
  });

  it('allows the check forms only for checks, not for the orchestrate read-only commands', () => {
    for (let command of readOnlyOnly) {
      assert.equal(isReadOnlyCheckCommand(command), true, command);
      assert.equal(isReadOnlyCommand(command), false, command);
    }
  });
});

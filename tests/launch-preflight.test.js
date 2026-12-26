// Launch preflight, login and quota checks and the observed-model check on the delegate tool surface,
// with a stub Claude Code CLI that replays stream-json events shaped like a real run's (system/init
// apiKeySource, rate_limit_event, assistant message.model, result.modelUsage).
import { describe, it, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { builtInModelRouting, mergeModelRouting } from '../src/runner/model-routing.js';
import { createModelWatch } from '../src/runner/model-watch.js';
import { isRateLimitDiagnostic, recordRateLimitFromResult } from '../src/runner/process-manager.js';
import {
  availabilityRefusal,
  claudeRunObservation,
  observedRouteCheck,
  readProviderAvailability,
  recordProviderObservation,
} from '../src/runner/provider-availability.js';

const TEST_CWD = fs.mkdtempSync(path.join(os.tmpdir(), 'launch-preflight-test-'));
const PORTAL_HOME = path.join(TEST_CWD, 'portal-home');
const STUB_BIN = path.join(TEST_CWD, 'bin');
const PROJECT = path.join(TEST_CWD, 'project');
const LAUNCHES = path.join(TEST_CWD, 'launches.log');
const SCRIPT = path.join(TEST_CWD, 'script.json');
const AVAILABILITY = path.join(TEST_CWD, 'availability.json');
const HAIKU = 'claude-haiku-5-5';
const SONNET = 'claude-sonnet-5-5';

function init(apiKeySource = 'none', model = HAIKU) {
  return { type: 'system', subtype: 'init', apiKeySource, model, session_id: 'stub-session', permissionMode: 'bypassPermissions' };
}

function rateLimit(info = {}) {
  return {
    type: 'rate_limit_event',
    rate_limit_info: {
      status: 'allowed',
      resetsAt: 1797195600,
      rateLimitType: 'seven_day',
      overageStatus: 'rejected',
      overageDisabledReason: 'org_level_disabled',
      isUsingOverage: false,
      unifiedWindows: { seven_day: { utilization: 0.44, resetsAt: 1797195600, status: 'allowed' } },
      ...info,
    },
  };
}

it('keeps session and weekly measurements separate and never attributes a reset to a task', () => {
  let env = { AGENT_POOL_AVAILABILITY_FILE: path.join(TEST_CWD, 'windows.json') };
  let report = (now, accountId, utilization, resetsAt = 1000) => {
    let observation = claudeRunObservation([rateLimit({
      accountId,
      rateLimitType: 'session',
      resetsAt,
      unifiedWindows: {
        session: { utilization, resetsAt },
        seven_day: { utilization: 0.9, resetsAt: 3000 },
      },
    })]);
    recordProviderObservation('claude', observation, { env, now });
    return readProviderAvailability('claude', env).rateLimit;
  };
  assert.equal(report(100, 'fixture', 0.25).utilization, 0.25);
  let measured = report(101, 'fixture', 0.5);
  assert.equal(JSON.stringify(measured).includes('fixture'), false);
  assert.deepEqual(measured.windows.map(item => item.units), [25, 0]);
  assert.equal(report(102, 'fixture', 0.7, 2000).windows[0].units, null);
  assert.equal(report(103, 'other', 0.8, 2000).windows[0].units, null);
  assert.equal(report(104, null, 0.85, 2000).windows[0].units, null);
});

function assistant(model, parent = null) {
  return { type: 'assistant', parent_tool_use_id: parent, message: { id: 'm', model, content: [{ type: 'text', text: 'ok' }] } };
}

function result(models) {
  return {
    type: 'result',
    subtype: 'success',
    result: 'done',
    num_turns: 1,
    usage: { input_tokens: 1, output_tokens: 1 },
    modelUsage: Object.fromEntries(models.map(model => [model, { inputTokens: 1, outputTokens: 1, costUSD: 0.001 }])),
    total_cost_usd: 0.001,
  };
}

function script(events, { holdMs = 0, toolCallMs = 0 } = {}) {
  fs.writeFileSync(SCRIPT, JSON.stringify({ events, holdMs, toolCallMs }));
}

function writePolicy(modelRouting) {
  fs.mkdirSync(PORTAL_HOME, { recursive: true });
  fs.writeFileSync(path.join(PORTAL_HOME, 'agent-portal.json'), JSON.stringify({
    agentPortal: {
      modelRouting,
    },
  }));
}

function portalRoute(overrides = {}) {
  return {
    deterministic: false,
    provider: 'claude',
    model: HAIKU,
    tier: 'routine',
    stage: 'execute',
    projectId: 'shop',
    source: 'policy',
    reason: 'project shop stage execute: routine',
    ceiling: { maxTier: 'architecture', approvalMode: 'yolo' },
    limits: { softSeconds: 600, hardSeconds: 1200 },
    sources: { provider: 'global', model: 'project', tier: 'project' },
    resolvedBy: 'portal',
    ...overrides,
  };
}

describe('launch preflight, login and quota, and observed models', () => {
  let callTool;
  let results;
  let admission;
  let previous = {};

  function launches() {
    if (!fs.existsSync(LAUNCHES)) return [];
    return fs.readFileSync(LAUNCHES, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
  }

  async function settle(response) {
    let taskId = response.structuredContent?.taskId;
    for (let i = 0; taskId && i < 250 && ['running', 'queued'].includes(results.getTask(taskId)?.status); i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    return taskId;
  }

  before(async () => {
    fs.mkdirSync(STUB_BIN, { recursive: true });
    fs.mkdirSync(PROJECT, { recursive: true });
    fs.writeFileSync(path.join(STUB_BIN, 'claude'), [
      '#!/usr/bin/env node',
      `const fs = require('node:fs');`,
      `fs.appendFileSync(${JSON.stringify(LAUNCHES)}, JSON.stringify({ pid: process.pid, argv: process.argv.slice(2) }) + '\\n');`,
      `const { events, holdMs, toolCallMs } = JSON.parse(fs.readFileSync(${JSON.stringify(SCRIPT)}, 'utf8'));`,
      `const [first, ...rest] = events;`,
      `process.stdout.write(JSON.stringify(first) + '\\n');`,
      `setTimeout(() => { for (const event of rest) process.stdout.write(JSON.stringify(event) + '\\n'); }, holdMs);`,
      // A tool call before the rest of the run goes through the run guard hook, as Claude Code does.
      `const settings = process.argv.indexOf('--settings');`,
      `if (toolCallMs && settings > 0) setTimeout(() => {`,
      `  const hook = JSON.parse(process.argv[settings + 1]).hooks.PreToolUse[0].hooks[0].command;`,
      `  const out = require('node:child_process').execSync(hook, { input: JSON.stringify({ tool_name: 'Read', tool_input: { file_path: 'a.js' } }) }).toString();`,
      `  if (out && JSON.parse(out).continue === false) {`,
      `    process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: JSON.parse(out).stopReason, session_id: 'stub-session', num_turns: 1, usage: { input_tokens: 1, output_tokens: 1 } }) + '\\n');`,
      `    process.exit(0);`,
      `  }`,
      `}, toolCallMs);`,
    ].join('\n'), { mode: 0o755 });
    for (let key of ['AGENT_PORTAL_CONFIG_DIR', 'PORTAL_CONFIG_DIR', 'AGENT_POOL_DEPTH', 'PATH', 'AGENT_POOL_ADMISSION', 'AGENT_POOL_PROVIDERS', 'AGENT_POOL_MODEL_ROUTING', 'PORTAL_MCP_URL', 'PORTAL_MODE', 'AGENT_POOL_AVAILABILITY_FILE']) {
      previous[key] = process.env[key];
    }
    process.env.AGENT_PORTAL_CONFIG_DIR = PORTAL_HOME;
    process.env.PORTAL_CONFIG_DIR = PORTAL_HOME;
    process.env.AGENT_POOL_DEPTH = '0';
    process.env.AGENT_POOL_ADMISSION = 'off';
    process.env.AGENT_POOL_AVAILABILITY_FILE = AVAILABILITY;
    process.env.PATH = `${STUB_BIN}${path.delimiter}${process.env.PATH}`;
    for (let key of ['AGENT_POOL_PROVIDERS', 'AGENT_POOL_MODEL_ROUTING', 'PORTAL_MCP_URL', 'PORTAL_MODE']) delete process.env[key];
    writePolicy({});
    let serverMod = await import('../src/server.js');
    results = await import('../src/tools/results.js');
    admission = await import('../src/runner/host-admission.js');
    results.setNotifyCallback(null);
    let handler = serverMod.createServer()._requestHandlers.get('tools/call');
    results.setNotifyCallback(null);
    callTool = (name, args) => handler({ method: 'tools/call', params: { name, arguments: args } }, {});
    let { createGroup } = await import('../src/tools/groups.js');
    createGroup(PROJECT, {
      name: 'two-claude',
      profiles: [
        { provider: 'claude', model: HAIKU },
        { provider: 'claude', model: SONNET },
      ],
    });
    createGroup(PROJECT, {
      name: 'claude-then-mock',
      profiles: [
        { provider: 'claude', model: HAIKU },
        { provider: 'mock' },
      ],
    });
    createGroup(PROJECT, {
      name: 'no-rotation',
      rotation_mode: 'round_robin',
      profiles: [
        { provider: 'claude', model: HAIKU },
        { provider: 'mock' },
      ],
    });
  });

  after(() => {
    for (let [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(TEST_CWD, { recursive: true, force: true });
  });

  it('reads login, quota and models from a run, main thread apart from sub-agents', () => {
    let observation = claudeRunObservation([init(), rateLimit(), assistant(SONNET), assistant(HAIKU, 'toolu_1'), result([SONNET, HAIKU])]);
    assert.equal(observation.apiKeySource, 'none');
    assert.deepEqual(observation.mainModels, [SONNET]);
    assert.deepEqual(observation.models, [SONNET, HAIKU]);
    assert.equal(observation.rateLimit.utilization, 0.44);
    assert.equal(observation.rateLimit.isUsingOverage, false);
    let check = observedRouteCheck({ model: SONNET }, observation, { model: HAIKU });
    assert.equal(check.mismatch, false, 'sub-agents on their policy model are expected');
    let mismatch = observedRouteCheck({ model: HAIKU }, observation, { model: HAIKU });
    assert.equal(mismatch.mismatch, true);
    assert.deepEqual(mismatch.unexpected, [SONNET]);
  });

  it('refuses an API key login until cleared, paid credits until the window resets, and waits out a used-up quota', () => {
    let env = { AGENT_POOL_AVAILABILITY_FILE: path.join(TEST_CWD, 'unit-availability.json') };
    let now = Date.UTC(2026, 11, 13, 4, 30);
    let policy = builtInModelRouting();
    assert.equal(availabilityRefusal('claude', { policy, env, now }), null, 'no report yet');
    recordProviderObservation('claude', claudeRunObservation([init('ANTHROPIC_API_KEY')]), { env, now });
    assert.equal(availabilityRefusal('claude', { policy, env, now }).reason, 'auth_mode');
    assert.equal(availabilityRefusal('claude', { policy, env, now }).terminal, true);
    let anyLogin = mergeModelRouting(builtInModelRouting(), { auth: { claude: { mode: 'any' } } });
    assert.equal(availabilityRefusal('claude', { policy: anyLogin, env, now }), null);

    recordProviderObservation('claude', claudeRunObservation([init(), rateLimit({ isUsingOverage: true, overageStatus: 'allowed' })]), { env, now });
    let extra = availabilityRefusal('claude', { policy, env, now });
    assert.equal(extra.reason, 'paid_credits');
    assert.match(extra.message, /reported extra usage; charge not confirmed/);
    assert.equal(isRateLimitDiagnostic(extra.message), false, 'not an ordinary limit, which would wait and retry');
    let overage = mergeModelRouting(builtInModelRouting(), { auth: { claude: { allowOverage: true } } });
    assert.equal(availabilityRefusal('claude', { policy: overage, env, now }), null);
    assert.equal(availabilityRefusal('claude', { policy, env, now: 1797195600 * 1000 + 1 }), null, 'paid overage ends with its window');

    let resetsAt = Math.floor(now / 1000) + 3600;
    recordProviderObservation('claude', claudeRunObservation([rateLimit({ status: 'rejected', resetsAt })]), { env, now });
    let quota = availabilityRefusal('claude', { policy, env, now });
    assert.equal(quota.reason, 'quota');
    assert.equal(quota.terminal, false);
    assert.equal(quota.until, resetsAt * 1000);
    assert.equal(availabilityRefusal('claude', { policy, env, now: resetsAt * 1000 + 1 }), null, 'the window has reset');
  });

  it('waits longer with each limit that names no reset, up to an hour, and starts over after an allowed report', () => {
    let env = { AGENT_POOL_AVAILABILITY_FILE: path.join(TEST_CWD, 'unknown-reset.json') };
    let now = Date.UTC(2026, 11, 13, 4, 30);
    let policy = builtInModelRouting();
    let reject = () => recordProviderObservation('claude', claudeRunObservation([rateLimit({ status: 'rejected', resetsAt: undefined })]), { env, now });
    let waits = [];
    for (let step = 0; step < 6; step++) {
      reject();
      reject();
      let refusal = availabilityRefusal('claude', { policy, env, now });
      assert.equal(refusal.reason, 'cooldown');
      assert.equal(refusal.terminal, false);
      waits.push((refusal.until - now) / 60_000);
      now = refusal.until;
      assert.equal(availabilityRefusal('claude', { policy, env, now }), null);
    }
    assert.deepEqual(waits, [5, 10, 20, 40, 60, 60]);
    recordProviderObservation('claude', claudeRunObservation([rateLimit()]), { env, now });
    reject();
    assert.equal(availabilityRefusal('claude', { policy, env, now }).until, now + 5 * 60_000);
  });

  it('keeps a known limit when another window reports allowed', () => {
    let env = { AGENT_POOL_AVAILABILITY_FILE: path.join(TEST_CWD, 'two-windows.json') };
    let now = Date.UTC(2026, 11, 13, 4, 30);
    let policy = builtInModelRouting();
    let resetsAt = now / 1000 + 3600;
    let record = info => recordProviderObservation('claude', claudeRunObservation([rateLimit(info)]), { env, now });
    record({ status: 'rejected', rateLimitType: 'seven_day', resetsAt });
    record({ rateLimitType: 'five_hour' });
    assert.equal(availabilityRefusal('claude', { policy, env, now }).until, resetsAt * 1000);
    record({ rateLimitType: 'seven_day' });
    assert.equal(availabilityRefusal('claude', { policy, env, now }), null);
  });

  it('makes the next launch wait after an overload, longer each time, and honours its Retry-After', async () => {
    fs.rmSync(AVAILABILITY, { force: true });
    let fail = text => recordRateLimitFromResult({ exitCode: 1, errors: [text] }, 'claude');
    assert.equal(fail('SyntaxError at src/example.js:529:5'), false);
    assert.equal(fail('API Error: 529 {"type":"error","error":{"type":"overloaded_error"}}'), true);
    let refusal = admission.evaluateHostAdmission({ provider: 'claude' });
    assert.equal(refusal.reason, 'cooldown');
    assert.ok(refusal.retryAfterMs > 50_000 && refusal.retryAfterMs <= 60_000);
    assert.equal(availabilityRefusal('codex'), null);
    let store = JSON.parse(fs.readFileSync(AVAILABILITY, 'utf8'));
    store.claude.limits[0].until = Date.now() - 1;
    fs.writeFileSync(AVAILABILITY, JSON.stringify(store));
    fail('API Error: 529 overloaded_error');
    assert.ok(admission.evaluateHostAdmission({ provider: 'claude' }).retryAfterMs > 110_000);
    fs.rmSync(AVAILABILITY, { force: true });
    fail('API Error: 529 overloaded_error, Retry-After: 600');
    assert.ok(admission.evaluateHostAdmission({ provider: 'claude' }).retryAfterMs > 590_000);
    fs.rmSync(AVAILABILITY, { force: true });
  });

  it('starts the next profile of the group when the first is used up, once per admission id', async () => {
    fs.rmSync(AVAILABILITY, { force: true });
    recordProviderObservation('claude', claudeRunObservation([rateLimit({ status: 'rejected', resetsAt: Math.floor(Date.now() / 1000) + 3600 })]));
    let before = launches().length;
    let args = { cwd: PROJECT, prompt: 'p', context_mode: 'off', route: portalRoute(), admission_id: 'limited-1', resource_group: 'claude-then-mock' };
    let [first, retry] = await Promise.all([callTool('delegate_task', args), callTool('delegate_task', args)]);
    assert.equal(first.structuredContent.taskId, retry.structuredContent.taskId);
    let task = results.getTask(await settle(first));
    assert.equal(task.status, 'done');
    assert.equal(task.liveEvents.filter(event => event.type === 'provider_fallback').length, 1);
    assert.equal(launches().length, before, 'the used-up provider was not asked');

    let refusal = async extra => (await callTool('delegate_task', { ...args, admission_id: 'limited-2', ...extra })).structuredContent.admission?.reason;
    assert.equal(await refusal({ resource_group: 'two-claude' }), 'quota', 'the group has no other provider');
    assert.equal(await refusal({ resource_group: 'no-rotation' }), 'quota');
    assert.equal(await refusal({ session_id: 'stub-session' }), 'quota', 'no brief replaces the history of the session');
    fs.rmSync(AVAILABILITY, { force: true });
  });

  it('moves on when a run ends with only the limit text, and stays after a tool call', async () => {
    let limit = [init(), rateLimit({ status: 'rejected', resetsAt: Math.floor(Date.now() / 1000) + 3600 })];
    let failed = { ...result([]), is_error: true, result: 'usage limit' };
    let toolCall = { ...assistant(HAIKU), message: { id: 't', model: HAIKU, content: [{ type: 'tool_use', id: 't1', name: 'Read', input: {} }] } };
    for (let [events, status] of [[[...limit, assistant('<synthetic>'), failed], 'done'], [[init(), toolCall, limit[1], failed], 'error']]) {
      fs.rmSync(AVAILABILITY, { force: true });
      script(events);
      let taskId = await settle(await callTool('delegate_task', { cwd: PROJECT, prompt: 'p', context_mode: 'off', resource_group: 'claude-then-mock' }));
      assert.equal(results.getTask(taskId).status, status);
    }
    fs.rmSync(AVAILABILITY, { force: true });
  });

  describe('a fallback runs under the rules of its own profile', () => {
    let agentRuns = path.join(TEST_CWD, 'agents.log');
    let limited = () => recordProviderObservation('claude', claudeRunObservation([rateLimit({
      status: 'rejected',
      resetsAt: Math.floor(Date.now() / 1000) + 3600,
    })]));
    let runs = () => fs.existsSync(agentRuns) ? fs.readFileSync(agentRuns, 'utf8').trim().split('\n') : [];
    let delegate = async (args, tool = 'delegate_task') => {
      let response = await callTool(tool, { cwd: PROJECT, prompt: 'p', context_mode: 'off', wait_for_capacity: false, ...args });
      await settle(response);
      return response;
    };

    before(async () => {
      let answer = {
        kimi: [{ role: 'assistant', content: 'ok' }],
        codex: [
          { type: 'thread.started', thread_id: 'stub' },
          { type: 'turn.failed', error: { message: "You've hit your usage limit. Try again in 3 days 4 hours." } },
        ],
      };
      for (let [name, events] of Object.entries(answer)) {
        fs.writeFileSync(path.join(STUB_BIN, name), [
          '#!/usr/bin/env node',
          `require('node:fs').appendFileSync(${JSON.stringify(agentRuns)}, '${name}\\n');`,
          `for (let event of ${JSON.stringify(events)}) console.log(JSON.stringify(event));`,
        ].join('\n'), { mode: 0o755 });
      }
      let { createGroup } = await import('../src/tools/groups.js');
      createGroup(PROJECT, { name: 'claude-then-kimi', profiles: [{ provider: 'claude', model: SONNET }, { provider: 'kimi', model: 'kimi-code/k3' }] });
      createGroup(PROJECT, { name: 'codex-then-claude', profiles: [{ provider: 'codex', model: 'gpt-6.2-sol' }, { provider: 'claude', model: SONNET }] });
    });
    beforeEach(() => {
      writePolicy({ disabledModels: ['claude-opus-5-5'] });
      process.env.AGENT_POOL_PROVIDERS = 'claude,codex,kimi';
      for (let file of [AVAILABILITY, agentRuns]) fs.rmSync(file, { force: true });
    });
    after(() => {
      delete process.env.AGENT_POOL_PROVIDERS;
      writePolicy({});
      fs.rmSync(AVAILABILITY, { force: true });
    });

    it('starts no run that may not write on a provider without a guard, first or as a fallback', async () => {
      let limitedRun = [init('none', SONNET), rateLimit({ status: 'rejected', resetsAt: Math.floor(Date.now() / 1000) + 3600 }), { ...result([]), is_error: true, result: 'usage limit' }];
      for (let [args, tool] of [
        [{ stage: 'audit', read_only: true }],
        [{ stage: 'orchestrate' }],
        [{}, 'delegate_task_readonly'],
      ]) {
        limited();
        let refused = await delegate({ ...args, resource_group: 'claude-then-kimi' }, tool);
        assert.equal(refused.structuredContent.admission.reason, 'quota', 'waits for the reset');
        fs.rmSync(AVAILABILITY, { force: true });
        script(limitedRun);
        let ended = await delegate({ ...args, resource_group: 'claude-then-kimi' }, tool);
        assert.equal(results.getTask(ended.structuredContent.taskId).status, 'error');
        let direct = await delegate({ ...args, provider: 'kimi', model: 'kimi-code/k3' }, tool);
        assert.equal(direct.structuredContent.routing.reason, 'unguarded_worker');
      }
      assert.deepEqual(runs(), []);
      limited();
      let execute = await delegate({ stage: 'execute', resource_group: 'claude-then-kimi' });
      assert.equal(results.getTask(execute.structuredContent.taskId).status, 'done');
      assert.deepEqual(runs(), ['kimi'], 'a run without a guard requirement still falls back');
      let { provider, model, fallback } = execute.structuredContent.routing;
      assert.deepEqual({ provider, model, fallback }, { provider: 'kimi', model: 'kimi-code/k3', fallback: true }, 'the answer names what started');
      assert.match(execute.content[0].text, /\*\*Model\*\*: kimi\/kimi-code\/k3/);
    });

    it('applies a standing role approval to a fallback profile, only for the role the board resolved', async () => {
      let opus = 'claude-opus-5-6';
      let { createGroup } = await import('../src/tools/groups.js');
      createGroup(PROJECT, { name: 'codex-then-opus', profiles: [{ provider: 'codex', model: 'gpt-6.2-sol' }, { provider: 'claude', model: opus }] });
      writePolicy({
        allowPremium: true,
        premiumRoles: {
          'ui-designer': { stages: ['execute'], models: [opus], approvedBy: 'owner', reason: 'design', decision: 'row 7' },
        },
      });
      let start = async approval => {
        fs.rmSync(AVAILABILITY, { force: true });
        script([init('none', opus), assistant(opus), result([opus])]);
        let response = await delegate({
          resource_group: 'codex-then-opus',
          route: portalRoute({ provider: 'codex', model: 'gpt-6.2-sol', tier: 'planning', role: 'ui-designer', ...approval }),
        });
        return results.getTask(response.structuredContent.taskId);
      };
      let approved = await start({ approvalRole: 'ui-designer' });
      assert.equal(approved.status, 'done');
      assert.equal(approved.model, opus);
      assert.equal(approved.routing.authorization.source, 'role:ui-designer');
      assert.notEqual((await start({})).model, opus);
    });

    it('takes an approval only from the route, never from a field of the call, in every stage', async () => {
      let opus = 'claude-opus-5-6';
      let approval = { approvedBy: 'owner', reason: 'approved for this card' };
      writePolicy({ allowPremium: true });
      script([init('none', opus), assistant(opus), result([opus])]);
      let before = launches().length;
      for (let stage of ['execute', 'audit', 'orchestrate', 'delegate']) {
        let route = portalRoute({
          model: opus,
          tier: 'premium',
          stage,
        });
        for (let run of [{ stage, provider: 'claude', model: opus }, { route }]) {
          let refused = await delegate({ ...run, model_authorization: approval });
          assert.equal(refused.structuredContent.routing.reason, 'tier_guard', stage);
        }
        assert.equal(launches().length, before, `${stage}: nothing started`);
      }
      let started = await delegate({
        route: portalRoute({
          model: opus,
          tier: 'premium',
          authorization: approval,
        }),
      });
      let task = results.getTask(started.structuredContent.taskId);
      assert.equal(task.status, 'done');
      assert.deepEqual(task.routing.authorization, { ...approval, source: 'card' });
    });

    it('builds the guard, models, billing and record from the profile that starts', async () => {
      script([init('none', SONNET), assistant(SONNET), result([SONNET])]);
      let before = launches().length;
      let direct = results.getTask((await delegate({ stage: 'execute', provider: 'claude', model: SONNET })).structuredContent.taskId);
      let fallback = results.getTask((await delegate({ stage: 'execute', resource_group: 'codex-then-claude' })).structuredContent.taskId);
      assert.deepEqual(runs(), ['codex']);
      let [chosen, fallen] = launches().slice(before).map(({ argv }) => JSON.parse(argv[argv.indexOf('--settings') + 1]));
      assert.ok(chosen.availableModels.length);
      assert.deepEqual(fallen.availableModels, chosen.availableModels);
      assert.equal(fallen.enforceAvailableModels, chosen.enforceAvailableModels);
      let recordOf = ({ provider, model, routing }) => ({
        provider, model, billingPolicy: routing.billingPolicy, subagentModel: routing.subagentModel, routed: routing.model,
      });
      assert.deepEqual(recordOf(fallback), recordOf(direct));
      let codex = availabilityRefusal('codex');
      assert.equal(codex.reason, 'quota', 'the limit Codex named itself is kept until its reset');
      assert.ok(codex.until > Date.now() + 75 * 3_600_000);
      let next = await delegate({ stage: 'execute', provider: 'codex', model: 'gpt-6.2-sol' });
      assert.equal(next.structuredContent.admission.reason, 'quota');
      assert.deepEqual(runs(), ['codex'], 'Codex was not asked again');
    });

    it('marks a failed run that ended on a limit its provider reported, not one that quotes a limit', async () => {
      let failedRun = events => async () => {
        script([init('none', SONNET), ...events]);
        return results.getTask((await delegate({ stage: 'execute', provider: 'claude', model: SONNET })).structuredContent.taskId).result.providerLimit;
      };
      let quoted = { ...result([]), is_error: true, result: 'AssertionError: rate limit exceeded should answer 429' };
      assert.equal(await failedRun([quoted])(), undefined);
      fs.rmSync(AVAILABILITY, { force: true });
      let resetsAt = Math.floor(Date.now() / 1000) + 3600;
      assert.deepEqual(await failedRun([rateLimit({ status: 'rejected', resetsAt }), { ...quoted, result: 'stopped' }])(), { until: resetsAt * 1000 });
    });
  });

  it('does not spend a second provider start on a one-shot recovery after a real quota report', async () => {
    fs.rmSync(AVAILABILITY, { force: true });
    let resetsAt = Math.floor(Date.now() / 1000) + 3600;
    script([init(), rateLimit({ status: 'rejected', rateLimitType: 'seven_day_haiku', resetsAt }),
      { ...result([]), is_error: true, result: '429 rate_limit_error' }]);
    let before = launches().length;
    let id = await settle(await callTool('delegate_task', {
      cwd: PROJECT, prompt: 'p', context_mode: 'off', resource_group: 'two-claude', recovery_attempt: true,
    }));
    assert.equal(launches().length - before, 1);
    assert.equal(results.getTask(id).status, 'error');
    assert.equal(results.getTask(id).result.providerLimit.until, resetsAt * 1000);
    fs.rmSync(AVAILABILITY, { force: true });
  });

  it('holds back only the model whose own window is used up', async () => {
    fs.rmSync(AVAILABILITY, { force: true });
    let resetsAt = Math.floor(Date.now() / 1000) + 3600;
    script([init(), rateLimit({ status: 'rejected', rateLimitType: 'seven_day_haiku', resetsAt }), { ...result([]), is_error: true, result: '429 rate_limit_error' }]);
    let before = launches().length;
    await settle(await callTool('delegate_task', { cwd: PROJECT, prompt: 'p', context_mode: 'off', resource_group: 'two-claude' }));
    let models = launches().slice(before).map(({ argv }) => argv[argv.indexOf('--model') + 1]);
    assert.deepEqual(models, [HAIKU, SONNET], 'the other model of the provider was tried');
    let refusal = model => availabilityRefusal('claude', { model })?.reason;
    // The other model answered 429 in words only: a wait of a minute, not of its window.
    assert.deepEqual([refusal(HAIKU), refusal(SONNET), refusal(undefined)], ['quota', 'cooldown', 'quota']);
    fs.rmSync(AVAILABILITY, { force: true });
  });

  it('runs an execute role on its own group binding, with its fallback, and keeps the tier guard', async () => {
    let { createGroup } = await import('../src/tools/groups.js');
    let bind = (...models) => ({ profiles: models.map(model => ({ provider: 'claude', model })) });
    createGroup(PROJECT, {
      name: 'role-bound',
      roles: { execute: bind(HAIKU), review: bind(HAIKU), 'ui-designer': bind(SONNET, HAIKU), 'lead-designer': bind('claude-opus-5-5') },
    });
    let delegate = (agent, extra = {}) => callTool('delegate_task', {
      cwd: PROJECT, prompt: 'p', context_mode: 'off', stage: 'execute', agent,
      resource_group: 'role-bound', resource_group_role: 'review', ...extra,
    });
    let modelsOf = async (agent, extra) => {
      let count = launches().length;
      let response = await delegate(agent, extra);
      assert.notEqual(response.isError, true, response.content[0].text);
      await settle(response);
      return launches().slice(count).map(({ argv }) => argv[argv.indexOf('--model') + 1]);
    };
    fs.rmSync(AVAILABILITY, { force: true });
    script([init('none', SONNET), result([SONNET])]);
    assert.deepEqual(await modelsOf('ui-designer'), [SONNET]);
    script([init(), result([HAIKU])]);
    assert.deepEqual(await modelsOf('qa-engineer'), [HAIKU]);
    let choice = { provider: 'claude', model: HAIKU, reasoningEffort: 'default', reason: 'small change' };
    assert.deepEqual(await modelsOf('ui-designer', { resource_group_choice: choice }), [HAIKU]);
    let outside = await delegate('qa-engineer', { resource_group_choice: { ...choice, model: SONNET } });
    assert.match(outside.content[0].text, /no longer matches/);
    let resetsAt = Math.floor(Date.now() / 1000) + 3600;
    script([init(), rateLimit({ status: 'rejected', rateLimitType: 'seven_day_sonnet', resetsAt }), { ...result([]), is_error: true, result: '429 rate_limit_error' }]);
    assert.deepEqual(await modelsOf('ui-designer'), [SONNET, HAIKU]);
    fs.rmSync(AVAILABILITY, { force: true });
    let count = launches().length;
    let premium = await delegate('lead-designer');
    assert.equal(premium.structuredContent.routing.reason, 'tier_guard');
    assert.equal(launches().length, count);
  });

  it('pins a recovery to the second live profile and refuses a removed binding before launch', async () => {
    fs.rmSync(AVAILABILITY, { force: true });
    script([init('none', SONNET), result([SONNET])]);
    let before = launches().length;
    let resume = model => callTool('delegate_task', {
      cwd: PROJECT, prompt: 'continue', context_mode: 'off', stage: 'execute', resource_group: 'two-claude',
      session_id: 'stub-session', recovery_attempt: true,
      resource_group_routes: [{ provider: 'claude', model, route: portalRoute({ model, tier: 'planning' }) }],
    });
    let response = await resume(SONNET);
    assert.equal(response.structuredContent.routing.model, SONNET);
    await settle(response);
    let refused = await resume('removed-model');
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /no matching/);
    assert.equal(launches().length - before, 1);
    assert.ok(launches().at(-1).argv.includes('stub-session'));
  });

  it('keeps a group choice bound to the selected model and stage during admission', async () => {
    let before = launches().length;
    let profile = { provider: 'claude', model: HAIKU };
    for (let route of [portalRoute({ model: SONNET, tier: 'planning' }), portalRoute({ stage: 'consult' })]) {
      let response = await callTool('delegate_task', {
        cwd: PROJECT, prompt: 'p', context_mode: 'off', stage: 'execute', resource_group: 'two-claude',
        resource_group_choice: { ...profile, reasoningEffort: 'default', reason: 'routine edit' },
        resource_group_routes: [{ ...profile, route }],
      });
      assert.equal(response.structuredContent.routing.reason, 'group_changed');
    }
    assert.equal(launches().length, before);
  });

  it('returns the live task on a board retry without launching twice or disclosing it to another project', async () => {
    script([init(), assistant(HAIKU), result([HAIKU])], { holdMs: 1500 }); // the slot is held only while the run lives
    let before = launches().length;
    let args = { cwd: PROJECT, prompt: 'p', context_mode: 'off', admission_id: 'same-slot', route: portalRoute() };
    let [first, retry] = await Promise.all([callTool('delegate_task', args), callTool('delegate_task', args)]);
    assert.ok(first.structuredContent.taskId);
    assert.equal(retry.structuredContent.taskId, first.structuredContent.taskId);
    let other = await callTool('delegate_task', { ...args, admission_project: 'unrelated' });
    assert.equal(other.structuredContent.admission.notStarted, true);
    assert.doesNotMatch(JSON.stringify(other), new RegExp(first.structuredContent.taskId));
    await settle(first);
    assert.equal(launches().length - before, 1);
  });

  it('checks a resolved route on launch and on resume, and refuses it once the policy no longer allows it', async () => {
    script([init(), rateLimit(), assistant(HAIKU), result([HAIKU])]);
    let before = launches().length;
    let response = await callTool('delegate_task', { cwd: PROJECT, prompt: 'p', context_mode: 'off', route: portalRoute() });
    assert.notEqual(response.isError, true, response.content[0].text);
    let taskId = await settle(response);
    assert.equal(results.getTask(taskId).status, 'done');
    assert.equal(response.structuredContent.routing.sources.model, 'project');
    let [launch] = launches().slice(before);
    assert.equal(launch.argv[launch.argv.indexOf('--model') + 1], HAIKU);

    let resumed = await callTool('delegate_task', { cwd: PROJECT, prompt: 'p', context_mode: 'off', session_id: 'stub-session', route: portalRoute() });
    assert.notEqual(resumed.isError, true, resumed.content[0].text);
    await settle(resumed);
    assert.ok(launches().at(-1).argv.includes('--resume'), 'a resume passes the same check');

    writePolicy({ consultations: { enabled: false }, toolCeilings: { stages: { execute: 'plan' } } });
    let launched = launches().length;
    let refused = await callTool('delegate_task', { cwd: PROJECT, prompt: 'p', context_mode: 'off', session_id: 'stub-session', route: portalRoute() });
    assert.equal(refused.isError, true);
    assert.equal(refused.structuredContent.routing.reason, 'ceiling_exceeded');
    let consult = await callTool('consult_peer', { cwd: PROJECT, context: 'c', proposal: 'p' });
    assert.equal(consult.structuredContent.routing.reason, 'consultations_disabled');
    assert.equal(launches().length, launched, 'nothing started');
    writePolicy({});
  });

  it('stops a run that reports an API key login, and refuses the retry and the next launch', async () => {
    fs.rmSync(AVAILABILITY, { force: true });
    script([init('ANTHROPIC_API_KEY'), assistant(HAIKU), result([HAIKU])], { holdMs: 3000 });
    let before = launches().length;
    let started = Date.now();
    let response = await callTool('delegate_task', { cwd: PROJECT, prompt: 'p', context_mode: 'off', resource_group: 'two-claude' });
    assert.notEqual(response.isError, true, response.content[0].text);
    let taskId = await settle(response);
    let task = results.getTask(taskId);
    assert.equal(task.status, 'error');
    assert.ok(Date.now() - started < 2500, 'the run was stopped at its init report, not finished');
    assert.equal(launches().length - before, 1, 'the fallback attempt was refused before it started');
    let events = JSON.stringify(task.liveEvents ?? []);
    assert.match(events, /route_violation/);
    assert.doesNotMatch(events, /provider_fallback/);
    assert.match(events, /auth_mode/);
    let next = admission.evaluateHostAdmission({ provider: 'claude' });
    assert.equal(next.reason, 'auth_mode');
    assert.equal(next.terminal, true);
    fs.rmSync(AVAILABILITY, { force: true });
  });

  it('takes a message the CLI wrote itself for no model, and still stops an unlisted one', async () => {
    fs.rmSync(AVAILABILITY, { force: true });
    let resetsAt = Math.floor(Date.now() / 1000) + 3600;
    let limitText = "You've hit your session limit";
    let failed = { ...result([]), is_error: true, result: limitText };
    script([init(), rateLimit({ status: 'rejected', resetsAt }), assistant('<synthetic>'), failed]);
    let taskId = await settle(await callTool('delegate_task', { cwd: PROJECT, prompt: 'p', context_mode: 'off', route: portalRoute() }));
    let task = results.getTask(taskId);
    assert.equal(task.status, 'error');
    assert.match(task.error, /session limit/);
    assert.deepEqual(task.result.stats.observed.models, []);
    assert.doesNotMatch(JSON.stringify(task.liveEvents), /route_violation|<synthetic>/);
    assert.equal(admission.evaluateHostAdmission({ provider: 'claude' }).reason, 'quota');
    fs.rmSync(AVAILABILITY, { force: true });

    for (let model of ['synthetic', '<synthetic>-2', 'unlisted-model']) {
      let stops = [];
      let watch = createModelWatch({ route: portalRoute(), onStop: stop => stops.push(stop), policy: builtInModelRouting(), record: false });
      watch.observe(assistant(model));
      assert.equal(stops[0]?.reason, 'model_unauthorized', model);
    }
  });

  it('stops a run on an unauthorized model at its first report, without a fallback, and records requested and actual', async () => {
    script([init('none', 'claude-opus-5-5'), assistant('claude-opus-5-5'), result(['claude-opus-5-5'])], { holdMs: 3000 });
    let before = launches().length;
    let started = Date.now();
    let response = await callTool('delegate_task', { cwd: PROJECT, prompt: 'p', context_mode: 'off', resource_group: 'two-claude' });
    let taskId = await settle(response);
    let task = results.getTask(taskId);
    assert.equal(task.status, 'error');
    assert.ok(Date.now() - started < 2500, 'the run was stopped at its init report, not finished');
    assert.equal(launches().length - before, 1, 'no fallback profile runs after an unauthorized model');
    assert.match(task.error, /not authorized/);
    let check = task.result.routeCheck;
    assert.equal(check.action, 'stop');
    assert.equal(check.requested, HAIKU);
    assert.deepEqual(check.unauthorized, ['claude-opus-5-5']);
    assert.ok(check.actual.includes('claude-opus-5-5'));
    let violation = (task.liveEvents ?? []).find(event => event.type === 'route_violation');
    assert.equal(violation.stopped, true);
    assert.equal(violation.requested, HAIKU);
  });

  it('records an allowed deviation with requested and actual, and fails it when the policy says so', async () => {
    let sonnetRoute = portalRoute({ model: SONNET, tier: 'planning' });
    script([init('none', HAIKU), assistant(HAIKU), result([HAIKU])]);
    let alert = await callTool('delegate_task', { cwd: PROJECT, prompt: 'p', context_mode: 'off', route: sonnetRoute });
    let alertTask = results.getTask(await settle(alert));
    assert.equal(alertTask.status, 'done', 'the default action records and alerts');
    let check = alertTask.result.stats.routeCheck;
    assert.equal(check.mismatch, true);
    assert.equal(check.action, 'alert');
    assert.equal(check.requested, SONNET);
    assert.deepEqual(check.actual, [HAIKU]);
    assert.deepEqual(check.deviations, [HAIKU]);
    assert.deepEqual(check.unauthorized, []);
    assert.match(JSON.stringify(alertTask.liveEvents), /route_violation/);

    writePolicy({ observedModel: { onMismatch: 'fail' } });
    let fail = await callTool('delegate_task', { cwd: PROJECT, prompt: 'p', context_mode: 'off', route: sonnetRoute });
    let failId = await settle(fail);
    assert.equal(results.getTask(failId).status, 'error');
    assert.match(results.getTask(failId).error, /Route mismatch/);

    writePolicy({ observedModel: { deviations: 'none' } });
    let strict = await callTool('delegate_task', { cwd: PROJECT, prompt: 'p', context_mode: 'off', route: sonnetRoute });
    let strictTask = results.getTask(await settle(strict));
    assert.equal(strictTask.status, 'error', 'without allowed deviations any other model is unauthorized');
    assert.equal(strictTask.result.routeCheck.action, 'stop');
    writePolicy({});
  });

  it('suspends a running task at its next tool call when the owner pauses it, and lets a released one finish', async () => {
    script([init(), assistant(HAIKU), result([HAIKU])], { holdMs: 2500, toolCallMs: 600 });
    let response = await callTool('delegate_task', { cwd: PROJECT, prompt: 'p', context_mode: 'off', route: portalRoute() });
    let taskId = response.structuredContent.taskId;
    for (let i = 0; i < 100 && results.getTask(taskId)?.status !== 'running'; i++) await new Promise(resolve => setTimeout(resolve, 20));
    let paused = JSON.parse((await callTool('suspend_task', { task_id: taskId, reason: 'owner pause' })).content[0].text);
    assert.equal(paused.requested, true);
    let started = Date.now();
    await settle(response);
    let task = results.getTask(taskId);
    assert.ok(Date.now() - started < 2000, 'the run stopped at its tool call, before the rest of its work');
    assert.equal(task.result.suspended.reason, 'owner pause');
    assert.equal(task.result.sessionId, 'stub-session', 'the session stays resumable');

    let resumed = await callTool('delegate_task', { cwd: PROJECT, prompt: 'p', context_mode: 'off', route: portalRoute() });
    let resumedId = resumed.structuredContent.taskId;
    for (let i = 0; i < 100 && results.getTask(resumedId)?.status !== 'running'; i++) await new Promise(resolve => setTimeout(resolve, 20));
    await callTool('suspend_task', { task_id: resumedId });
    let released = JSON.parse((await callTool('suspend_task', { task_id: resumedId, release: true })).content[0].text);
    assert.equal(released.released, true);
    await settle(resumed);
    assert.equal(results.getTask(resumedId).status, 'done');
    assert.equal(results.getTask(resumedId).result.suspended, undefined);

    let finished = JSON.parse((await callTool('suspend_task', { task_id: resumedId })).content[0].text);
    assert.equal(finished.requested, false, 'a finished task is left as it is');
  });
});

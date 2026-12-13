// Launch preflight, login and quota checks and the observed-model check on the delegate tool surface,
// with a stub Claude Code CLI that replays stream-json events shaped like a real run's (system/init
// apiKeySource, rate_limit_event, assistant message.model, result.modelUsage).
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { builtInModelRouting, mergeModelRouting } from '../src/runner/model-routing.js';
import {
  availabilityRefusal,
  claudeRunObservation,
  observedRouteCheck,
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

function script(events, { holdMs = 0 } = {}) {
  fs.writeFileSync(SCRIPT, JSON.stringify({ events, holdMs }));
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
      `const { events, holdMs } = JSON.parse(fs.readFileSync(${JSON.stringify(SCRIPT)}, 'utf8'));`,
      `const [first, ...rest] = events;`,
      `process.stdout.write(JSON.stringify(first) + '\\n');`,
      `setTimeout(() => { for (const event of rest) process.stdout.write(JSON.stringify(event) + '\\n'); }, holdMs);`,
    ].join('\n'), { mode: 0o755 });
    for (let key of ['AGENT_PORTAL_CONFIG_DIR', 'PORTAL_CONFIG_DIR', 'AGENT_POOL_DEPTH', 'PATH', 'AGENT_POOL_COOLDOWN_FILE', 'AGENT_POOL_ADMISSION', 'AGENT_POOL_PROVIDERS', 'AGENT_POOL_MODEL_ROUTING', 'PORTAL_MCP_URL', 'PORTAL_MODE', 'AGENT_POOL_AVAILABILITY_FILE']) {
      previous[key] = process.env[key];
    }
    process.env.AGENT_PORTAL_CONFIG_DIR = PORTAL_HOME;
    process.env.PORTAL_CONFIG_DIR = PORTAL_HOME;
    process.env.AGENT_POOL_DEPTH = '0';
    process.env.AGENT_POOL_COOLDOWN_FILE = path.join(TEST_CWD, 'cooldown.json');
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
    assert.equal(availabilityRefusal('claude', { policy, env, now }).reason, 'paid_credits');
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
    assert.match(events, /route_refused/);
    assert.match(events, /auth_mode/);
    let next = admission.evaluateHostAdmission({ provider: 'claude' });
    assert.equal(next.reason, 'auth_mode');
    assert.equal(next.terminal, true);
    fs.rmSync(AVAILABILITY, { force: true });
  });

  it('records a run on another model than its route, and fails it when the policy says so', async () => {
    script([init(), assistant('claude-opus-5-5'), result(['claude-opus-5-5'])]);
    let alert = await callTool('delegate_task', { cwd: PROJECT, prompt: 'p', context_mode: 'off', route: portalRoute() });
    let alertId = await settle(alert);
    let alertTask = results.getTask(alertId);
    assert.equal(alertTask.status, 'done', 'the default action records and alerts');
    assert.equal(alertTask.result.stats.routeCheck.mismatch, true);
    assert.equal(alertTask.result.stats.routeCheck.action, 'alert');
    assert.deepEqual(alertTask.result.stats.routeCheck.unexpected, ['claude-opus-5-5']);
    assert.match(JSON.stringify(alertTask.liveEvents), /route_violation/);

    writePolicy({ observedModel: { onMismatch: 'fail' } });
    let fail = await callTool('delegate_task', { cwd: PROJECT, prompt: 'p', context_mode: 'off', route: portalRoute() });
    let failId = await settle(fail);
    assert.equal(results.getTask(failId).status, 'error');
    assert.match(results.getTask(failId).error, /Route mismatch/);
    writePolicy({});
  });
});

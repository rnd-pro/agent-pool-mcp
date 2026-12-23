import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  defaultProvider,
  isProviderEnabled,
  readProviderSettings,
  resolveProvider,
} from '../src/runner/provider-policy.js';

const TEST_CWD = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-policy-test-'));
const PORTAL_HOME = path.join(TEST_CWD, 'portal-home');
const STUB_BIN = path.join(TEST_CWD, 'bin');
const PROJECT = path.join(TEST_CWD, 'project');
const LAUNCHES = path.join(TEST_CWD, 'launches.log');

function writePortalConfig(dir, agentPortal) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'agent-portal.json'), JSON.stringify({
    agentPortal,
  }));
}

describe('enabled-provider policy', () => {
  it('enables Claude Code only by default, and its default is enabled', () => {
    let dir = path.join(TEST_CWD, 'built-in');
    fs.mkdirSync(dir, { recursive: true });
    let settings = readProviderSettings({
      AGENT_PORTAL_CONFIG_DIR: dir,
    });
    assert.deepEqual(settings.enabled, ['claude']);
    assert.equal(settings.default, 'claude');
    assert.equal(settings.source, 'built-in');
    for (let provider of ['codex', 'antigravity', 'opencode', 'kimi', 'model-pool']) {
      assert.equal(isProviderEnabled(provider, settings), false, provider);
    }
    assert.equal(isProviderEnabled('mock', settings), true, 'mock runs no process and no model');
  });

  it('reads the Portal config and keeps the default an enabled provider', () => {
    let dir = path.join(TEST_CWD, 'configured');
    writePortalConfig(dir, {
      providers: {
        enabled: ['Claude', 'codex'],
        default: 'codex',
      },
    });
    let settings = readProviderSettings({
      AGENT_PORTAL_CONFIG_DIR: dir,
    });
    assert.deepEqual(settings.enabled, ['claude', 'codex']);
    assert.equal(defaultProvider(settings), 'codex');

    writePortalConfig(dir, {
      providers: {
        enabled: ['claude'],
        default: 'antigravity',
      },
    });
    assert.equal(defaultProvider(readProviderSettings({
      AGENT_PORTAL_CONFIG_DIR: dir,
    })), 'claude', 'a disabled default is replaced by the first enabled provider');

    writePortalConfig(dir, {
      providers: {
        enabled: [],
      },
    });
    let none = readProviderSettings({
      AGENT_PORTAL_CONFIG_DIR: dir,
    });
    assert.equal(defaultProvider(none), null);
    assert.equal(resolveProvider(null, {
      settings: none,
    }).reason, 'no_enabled_provider');

    let fromEnv = readProviderSettings({
      AGENT_PORTAL_CONFIG_DIR: dir,
      AGENT_POOL_PROVIDERS: 'codex, claude',
      AGENT_POOL_DEFAULT_PROVIDER: 'claude',
    });
    assert.equal(fromEnv.source, 'env');
    assert.equal(fromEnv.default, 'claude');
  });

  it('refuses a disabled provider instead of substituting another', () => {
    let settings = {
      enabled: ['claude'],
      default: 'claude',
      source: 'built-in',
    };
    let refused = resolveProvider('codex', {
      source: 'delegate_task',
      settings,
    });
    assert.equal(refused.ok, false);
    assert.equal(refused.reason, 'provider_disabled');
    assert.match(refused.message, /never used as a fallback/);
    assert.equal(resolveProvider('', {
      settings,
    }).provider, 'claude');
  });
});

describe('enabled-provider and model routing policies on every pool launch path', () => {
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
    for (let i = 0; taskId && i < 100 && results.getTask(taskId)?.status === 'running'; i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    return taskId;
  }

  before(async () => {
    fs.mkdirSync(STUB_BIN, { recursive: true });
    fs.mkdirSync(PROJECT, { recursive: true });
    fs.mkdirSync(PORTAL_HOME, { recursive: true });
    // Every provider CLI is installed (stubs), so only the policy can keep one from running.
    for (let cli of ['claude', 'codex', 'agy']) {
      fs.writeFileSync(path.join(STUB_BIN, cli), [
        '#!/usr/bin/env node',
        `require('node:fs').appendFileSync(${JSON.stringify(LAUNCHES)}, JSON.stringify({ cli: ${JSON.stringify(cli)}, argv: process.argv.slice(2) }) + '\\n');`,
        `process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', result: 'ok', num_turns: 1 }) + '\\n');`,
      ].join('\n'), { mode: 0o755 });
    }
    for (let key of ['AGENT_PORTAL_CONFIG_DIR', 'PORTAL_CONFIG_DIR', 'AGENT_POOL_DEPTH', 'PATH', 'AGENT_POOL_AVAILABILITY_FILE', 'AGENT_POOL_ADMISSION', 'AGENT_POOL_PROVIDERS', 'AGENT_POOL_MODEL_ROUTING', 'PORTAL_MCP_URL', 'PORTAL_MODE']) {
      previous[key] = process.env[key];
    }
    process.env.AGENT_PORTAL_CONFIG_DIR = PORTAL_HOME;
    process.env.PORTAL_CONFIG_DIR = PORTAL_HOME;
    process.env.AGENT_POOL_DEPTH = '0';
    process.env.AGENT_POOL_AVAILABILITY_FILE = path.join(TEST_CWD, 'availability.json');
    process.env.AGENT_POOL_ADMISSION = 'off';
    process.env.PATH = `${STUB_BIN}${path.delimiter}${process.env.PATH}`;
    for (let key of ['AGENT_POOL_PROVIDERS', 'AGENT_POOL_MODEL_ROUTING', 'PORTAL_MCP_URL', 'PORTAL_MODE']) delete process.env[key];
    let serverMod = await import('../src/server.js');
    results = await import('../src/tools/results.js');
    admission = await import('../src/runner/host-admission.js');
    results.setNotifyCallback(null);
    let handler = serverMod.createServer()._requestHandlers.get('tools/call');
    results.setNotifyCallback(null);
    callTool = (name, args) => handler({ method: 'tools/call', params: { name, arguments: args } }, {});
    let { createGroup } = await import('../src/tools/groups.js');
    createGroup(PROJECT, {
      name: 'mixed',
      profiles: [
        { provider: 'codex', model: 'gpt-6-luna' },
        { provider: 'claude', model: 'claude-haiku-5-5' },
      ],
    });
    createGroup(PROJECT, {
      name: 'disabled-only',
      profiles: [
        { provider: 'codex' },
        { provider: 'antigravity' },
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

  it('runs a delegate without provider or model on Claude Code with the routed model, recorded on the task', async () => {
    let before = launches().length;
    let response = await callTool('delegate_task', { cwd: PROJECT, prompt: 'p', context_mode: 'off', stage: 'audit', agent_slug: undefined });
    assert.notEqual(response.isError, true, response.content[0].text);
    let taskId = await settle(response);
    let routing = response.structuredContent.routing;
    assert.equal(routing.provider, 'claude');
    assert.equal(routing.model, 'claude-sonnet-5-5');
    assert.equal(routing.stage, 'audit');
    assert.equal(routing.source, 'policy');
    assert.equal(results.getTask(taskId).routing.model, 'claude-sonnet-5-5');
    let [launch] = launches().slice(before);
    assert.equal(launch.cli, 'claude');
    assert.equal(launch.argv[launch.argv.indexOf('--model') + 1], 'claude-sonnet-5-5');
  });

  it('refuses disabled providers on delegate, group, consult_peer, list_sessions, schedule_task and create_pipeline', async () => {
    let before = launches().length;
    let tasksBefore = results.listTaskState().length;
    let refusals = [
      await callTool('delegate_task', { cwd: PROJECT, provider: 'codex', prompt: 'p' }),
      await callTool('delegate_task_readonly', { cwd: PROJECT, provider: 'antigravity', prompt: 'p' }),
      await callTool('delegate_task', { cwd: PROJECT, resource_group: 'disabled-only', prompt: 'p' }),
      await callTool('delegate_to_group', { cwd: PROJECT, group: 'disabled-only', prompt: 'p' }),
      await callTool('consult_peer', { cwd: PROJECT, provider: 'antigravity', context: 'c', proposal: 'p' }),
      await callTool('list_sessions', { cwd: PROJECT }),
      await callTool('schedule_task', { cwd: PROJECT, prompt: 'p', cron: '0 * * * *', provider: 'codex' }),
      await callTool('create_pipeline', { cwd: PROJECT, name: 'p', steps: [{ name: 's', prompt: 'p', provider: 'antigravity' }] }),
    ];
    for (let response of refusals) {
      let text = response.content[0].text;
      assert.match(text, /is disabled on this installation/, text);
      if (!/0 of 1 agent/.test(text)) assert.equal(response.isError, true, text);
    }
    assert.equal(refusals[0].structuredContent.routing.kind, 'provider');
    assert.equal(refusals[0].structuredContent.routing.reason, 'provider_disabled');
    assert.equal(refusals[4].structuredContent.routing.reason, 'provider_disabled');
    assert.equal(launches().length, before, 'no CLI started');
    assert.equal(results.listTaskState().length, tasksBefore, 'no task created');
  });

  it('runs consult_peer on the default provider with the consult-stage model, and refuses Opus there', async () => {
    let before = launches().length;
    let response = await callTool('consult_peer', { cwd: PROJECT, context: 'c', proposal: 'p' });
    assert.notEqual(response.isError, true, response.content[0].text);
    await settle(response);
    assert.equal(response.structuredContent.routing.provider, 'claude');
    assert.equal(response.structuredContent.routing.stage, 'consult');
    let [launch] = launches().slice(before);
    assert.equal(launch.cli, 'claude');
    assert.equal(launch.argv[launch.argv.indexOf('--model') + 1], 'claude-sonnet-5-5');
    let opus = await callTool('consult_peer', { cwd: PROJECT, context: 'c', proposal: 'p', model: 'claude-opus-5-5' });
    assert.equal(opus.isError, true);
    assert.equal(opus.structuredContent.routing.reason, 'tier_guard');
  });

  it('refuses unapproved Opus on delegate and schedule_task before anything starts', async () => {
    let before = launches().length;
    let delegate = await callTool('delegate_task', { cwd: PROJECT, provider: 'claude', model: 'claude-opus-5-5', prompt: 'p' });
    assert.equal(delegate.isError, true);
    assert.equal(delegate.structuredContent.routing.reason, 'tier_guard');
    let schedule = await callTool('schedule_task', { cwd: PROJECT, prompt: 'p', cron: '0 * * * *', model: 'opus' });
    assert.equal(schedule.isError, true);
    assert.equal(schedule.structuredContent.routing.reason, 'tier_guard');
    assert.equal(launches().length, before);
  });

  it('never falls back to a disabled provider in a group chain', async () => {
    let before = launches().length;
    let response = await callTool('delegate_task', { cwd: PROJECT, resource_group: 'mixed', prompt: 'p', context_mode: 'off' });
    assert.notEqual(response.isError, true, response.content[0].text);
    await settle(response);
    assert.equal(response.structuredContent.routing.provider, 'claude');
    assert.equal(response.structuredContent.routing.model, 'claude-haiku-5-5');
    assert.equal(response.structuredContent.routing.skippedProfiles[0].reason, 'provider_disabled');
    assert.deepEqual(launches().slice(before).map(launch => launch.cli), ['claude']);
    let group = await callTool('delegate_to_group', { cwd: PROJECT, group: 'mixed', prompt: 'p', context_mode: 'off' });
    assert.match(group.content[0].text, /1 of 1 agent\(s\) accepted/);
    // The group answer names its tasks only in the text. A run left open would launch in the next test.
    let [, taskId] = group.content[0].text.match(/`([0-9a-f-]{36})`/);
    await settle({
      structuredContent: {
        taskId,
      },
    });
    assert.deepEqual(launches().slice(before).map(launch => launch.cli), [
      'claude',
      'claude',
    ]);
  });

  it('runs no agent for a deterministic operation', async () => {
    let before = launches().length;
    let response = await callTool('delegate_task', { cwd: PROJECT, prompt: 'p', stage: 'close' });
    assert.equal(response.isError, true);
    assert.equal(response.structuredContent.routing.reason, 'deterministic_operation');
    assert.equal(launches().length, before);
  });

  it('treats a disabled provider as a terminal admission refusal, not a wait', async () => {
    let decision = admission.evaluateHostAdmission({ provider: 'codex' });
    assert.equal(decision.admitted, false);
    assert.equal(decision.reason, 'provider_disabled');
    assert.equal(decision.terminal, true);
    let checks = 0;
    let waited = await admission.waitForHostAdmission(() => {
      checks += 1;
      return decision;
    }, {
      sleep: () => assert.fail('a terminal refusal must not wait'),
    });
    assert.equal(waited.admitted, false);
    assert.equal(waited.refusal.reason, 'provider_disabled');
    assert.equal(checks, 1);
    assert.equal(admission.evaluateHostAdmission({ provider: 'claude' }).admitted, true);
  });
});

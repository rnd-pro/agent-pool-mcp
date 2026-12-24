import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// These tests exercise providers that are disabled by default (src/runner/provider-policy.js).
process.env.AGENT_POOL_PROVIDERS = 'claude,codex,antigravity,opencode,kimi';

const TEST_CWD = path.join(os.tmpdir(), `agent-pool-guards-${process.pid}-${Date.now()}`);
const TEST_HOME = path.join(TEST_CWD, 'portal-home');
const STUB_BIN = path.join(TEST_CWD, 'bin');

describe('dispatch guards through the tool surface', () => {
  let callTool;
  let createGroup;
  let previous = {};

  before(async () => {
    fs.mkdirSync(STUB_BIN, { recursive: true });
    // An installed but idle Antigravity CLI must not make the host look busy.
    fs.writeFileSync(path.join(STUB_BIN, 'agy'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    // A stub codex only so the tool-level install check passes; the cooldown refuses before it would run.
    fs.writeFileSync(path.join(STUB_BIN, 'codex'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    for (const key of ['AGENT_PORTAL_CONFIG_DIR', 'AGENT_POOL_DEPTH', 'PATH', 'AGENT_POOL_AVAILABILITY_FILE']) previous[key] = process.env[key];
    process.env.AGENT_PORTAL_CONFIG_DIR = TEST_HOME;
    process.env.AGENT_POOL_DEPTH = '0';
    process.env.AGENT_POOL_AVAILABILITY_FILE = path.join(TEST_CWD, 'availability.json');
    process.env.PATH = `${STUB_BIN}${path.delimiter}${process.env.PATH}`;
    ({ createGroup } = await import('../src/tools/groups.js'));
    const serverMod = await import('../src/server.js');
    const resultsMod = await import('../src/tools/results.js');
    resultsMod.setNotifyCallback(null);
    const handler = serverMod.createServer()._requestHandlers.get('tools/call');
    callTool = (name, args) => handler({ method: 'tools/call', params: { name, arguments: args } }, {});
  });

  after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(TEST_CWD, { recursive: true, force: true });
  });

  it('returns slots and waiters if the board refuses registration', async t => {
    let { getProjectStatePath, ensureDirFor } = await import('../src/runtime/paths.js');
    let { admissionQueueSnapshot } = await import('../src/runner/admission-queue.js');
    let { countStartedTasks } = await import('../src/tools/results.js');
    let { recordRateLimitFromResult } = await import('../src/runner/process-manager.js');
    let admission = process.env.AGENT_POOL_ADMISSION;
    process.env.AGENT_POOL_ADMISSION = 'off';
    t.after(() => {
      if (admission === undefined) delete process.env.AGENT_POOL_ADMISSION;
      else process.env.AGENT_POOL_ADMISSION = admission;
    });
    let cwd = path.join(TEST_CWD, 'damaged');
    fs.mkdirSync(cwd);
    let file = getProjectStatePath(cwd, 'board-state.json');
    ensureDirFor(file);
    let original = '{"nodes":[';
    fs.writeFileSync(file, original);
    let before = await admissionQueueSnapshot();
    let active = countStartedTasks();
    let refusal = await callTool('delegate_task', {
      cwd,
      provider: 'mock',
      prompt: 'test',
      admission_id: 'board-registration',
    });
    assert.equal(refusal.isError, true);
    assert.match(refusal.content[0].text, /board-state.json.*does not parse/);
    assert.deepEqual(await admissionQueueSnapshot(), before);

    recordRateLimitFromResult({ exitCode: 1, errors: ['HTTP 429'] }, 'codex');
    t.after(() => fs.rmSync(process.env.AGENT_POOL_AVAILABILITY_FILE));
    let peer = await callTool('consult_peer', { cwd, provider: 'codex', context: 'c', proposal: 'p' });
    assert.equal(peer.isError, true);
    assert.match(peer.content[0].text, /board-state.json.*does not parse/);
    assert.deepEqual(await admissionQueueSnapshot(), before);
    assert.equal(countStartedTasks(), active);
    assert.equal(fs.readFileSync(file, 'utf8'), original);
  });

  it('rejects an unknown provider in a resource group profile before anything runs', async () => {
    createGroup(TEST_CWD, { name: 'bogus-profiles', provider: 'mock', profiles: [{ provider: 'bogus-provider', model: 'x' }] });
    const response = await callTool('delegate_task', { cwd: TEST_CWD, resource_group: 'bogus-profiles', prompt: 'probe' });
    assert.equal(response.isError, true);
    assert.match(response.content[0].text, /Unknown provider "bogus-provider" from resource_group\.profiles\[0\]\.provider/);
  });

  it('rejects an unknown provider in schedule_task and create_pipeline', async () => {
    const schedule = await callTool('schedule_task', { cwd: TEST_CWD, prompt: 'p', cron: '0 * * * *', provider: 'rm' });
    assert.equal(schedule.isError, true);
    assert.match(schedule.content[0].text, /Unknown provider "rm" from schedule_task/);
    const pipeline = await callTool('create_pipeline', { cwd: TEST_CWD, name: 'p', steps: [{ name: 's', prompt: 'p', provider: 'curl' }] });
    assert.equal(pipeline.isError, true);
    assert.match(pipeline.content[0].text, /Unknown provider "curl" from create_pipeline steps\[0\]/);
  });

  it('dispatches with an idle agy installed', async () => {
    const response = await callTool('delegate_task', { cwd: TEST_CWD, provider: 'mock', prompt: 'probe with agy on PATH' });
    assert.notEqual(response.isError, true, response.content[0].text);
    assert.match(response.content[0].text, /Task ID/);
  });

  it('keeps a task of a cooling provider waiting, refuses it to a queueing caller, and lets others run', async () => {
    const { recordRateLimitFromResult } = await import('../src/runner/process-manager.js');
    recordRateLimitFromResult({ exitCode: 1, errors: ['HTTP 429'] }, 'codex');
    try {
      const refused = await callTool('delegate_task', { cwd: TEST_CWD, provider: 'codex', prompt: 'p', wait_for_capacity: false });
      assert.equal(refused.isError, true);
      assert.match(refused.content[0].text, /"codex" cooldown active/);
      assert.equal(refused.structuredContent.admission.reason, 'cooldown');
      assert.equal(refused.structuredContent.admission.notStarted, true);
      assert.ok(refused.structuredContent.admission.retryAfterMs > 0);
      const boardRefused = await callTool('delegate_task', { cwd: TEST_CWD, provider: 'codex', prompt: 'p', admission_id: 'board-admission-1' });
      assert.equal(boardRefused.structuredContent.admission.reason, 'cooldown');

      const waiting = await callTool('delegate_task', { cwd: TEST_CWD, provider: 'codex', prompt: 'p' });
      assert.notEqual(waiting.isError, true, waiting.content[0].text);
      assert.match(waiting.content[0].text, /Waiting for capacity, starts automatically: .*"codex" cooldown active/);
      const taskId = waiting.content[0].text.match(/`([0-9a-f-]{36})`/)[1];
      const { getTask } = await import('../src/tools/results.js');
      assert.equal(getTask(taskId).status, 'running');
      assert.equal(getTask(taskId).waitingFor.reason, 'cooldown');
      await callTool('cancel_task', { task_id: taskId });
      await new Promise(resolve => setImmediate(resolve));
      assert.equal(getTask(taskId).status, 'cancelled');

      const other = await callTool('delegate_task', { cwd: TEST_CWD, provider: 'mock', prompt: 'p' });
      assert.notEqual(other.isError, true, other.content[0].text);
    } finally {
      fs.rmSync(process.env.AGENT_POOL_AVAILABILITY_FILE);
    }
  });

  it('numbers the events of a waiting task taken over from a stopped server after those it sent', async () => {
    const { recordRateLimitFromResult } = await import('../src/runner/process-manager.js');
    const { SlotLedger, getSlotLedger } = await import('../src/runner/slot-ledger.js');
    const { admitAgent, writeWaiterSpec } = await import('../src/runner/admission-queue.js');
    const { getTask } = await import('../src/tools/results.js');
    const { createServer } = await import('../src/server.js');
    recordRateLimitFromResult({ exitCode: 1, errors: ['HTTP 429'] }, 'codex');
    try {
      for (const tool of ['delegate_task', 'delegate_task_readonly']) {
        const taskId = `taken-over-${tool}`;
        const stopped = new SlotLedger({ dir: getSlotLedger().dir, selfPid: 2 ** 22 + 7 });
        await admitAgent({ admissionId: taskId, taskId, durable: true, provider: 'codex' }, {
          ledger: stopped,
          evaluate: () => ({ admitted: false, reason: 'cooldown', message: 'fixture' }),
        });
        writeWaiterSpec(taskId, { tool, args: { cwd: TEST_CWD, provider: 'codex', prompt: 'p' }, taskId });
        createServer();
        for (let turn = 0; turn < 200 && !getTask(taskId)?.liveEvents.length; turn += 1) await new Promise(resolve => setTimeout(resolve, 10));
        assert.ok(getTask(taskId).liveEvents[0].seq > 1000, tool);
        await callTool('cancel_task', { task_id: taskId });
      }
    } finally {
      fs.rmSync(process.env.AGENT_POOL_AVAILABILITY_FILE);
    }
  });

  it('keeps a peer consultation waiting for capacity instead of starting or failing it', async () => {
    const { recordRateLimitFromResult } = await import('../src/runner/process-manager.js');
    recordRateLimitFromResult({ exitCode: 1, errors: ['HTTP 429'] }, 'codex');
    try {
      let response = await callTool('consult_peer', { cwd: TEST_CWD, provider: 'codex', context: 'c', proposal: 'p' });
      assert.notEqual(response.isError, true, response.content[0].text);
      assert.match(response.content[0].text, /Peer consultation accepted[\s\S]*Waiting for capacity/);
      const taskId = response.content[0].text.match(/`([0-9a-f-]{36})`/)[1];
      const { getTask } = await import('../src/tools/results.js');
      assert.equal(getTask(taskId).waitingFor.reason, 'cooldown');
      await callTool('cancel_task', { task_id: taskId });
    } finally {
      fs.rmSync(process.env.AGENT_POOL_AVAILABILITY_FILE);
    }
  });
});

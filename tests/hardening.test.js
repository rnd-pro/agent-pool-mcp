import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { isValidProvider, VALID_PROVIDERS } from '../src/server.js';
import { getBoardStore } from '../src/tools/board-store.js';
import { getProjectStateDir } from '../src/runtime/paths.js';
import {
  calculateCapacity,
  countAgentProcesses,
  getRateLimitCooldown,
  parseRetryDelayMs,
  recordRateLimit,
  clearRateLimitCooldown,
  recordRateLimitFromResult,
} from '../src/runner/process-manager.js';
import { providerBinary } from '../src/runner/provider-registry.js';
import { getToolDefinitions, TRANSPORT_ONLY_TOOLS } from '../src/tool-definitions.js';
import { createToolRouter } from '../src/tools/toolRouter.js';

const TEST_CWD = path.join(os.tmpdir(), `agent-pool-hardening-${Date.now()}`);
process.env.AGENT_POOL_COOLDOWN_FILE = path.join(os.tmpdir(), `agent-pool-cooldown-${process.pid}-${Date.now()}.json`);

describe('pre-dispatch provider guard', () => {
  it('accepts the canonical providers and rejects arbitrary strings', () => {
    for (const provider of VALID_PROVIDERS) assert.equal(isValidProvider(provider), true);
    assert.equal(isValidProvider('not-a-provider'), false);
    assert.equal(isValidProvider(''), false);
  });

  it('maps providers to their binaries and never to an arbitrary command', () => {
    assert.equal(providerBinary('antigravity'), 'agy');
    assert.equal(providerBinary('claude'), 'claude');
    assert.throws(() => providerBinary('rm'), /Unknown provider "rm"/);
    assert.throws(() => providerBinary('mock'), /Unknown provider/);
  });
});

describe('rate-limit cooldown', () => {
  after(() => {
    clearRateLimitCooldown();
    fs.rmSync(process.env.AGENT_POOL_COOLDOWN_FILE, { force: true });
  });

  it('opens a cooldown and clears it', () => {
    clearRateLimitCooldown();
    recordRateLimit({ waitMs: 60_000 });
    assert.equal(getRateLimitCooldown().active, true);
    clearRateLimitCooldown();
    assert.equal(getRateLimitCooldown().active, false);
  });

  it('opens a cooldown for the provider of a failed 429 run only', () => {
    clearRateLimitCooldown();
    assert.equal(recordRateLimitFromResult({ exitCode: 1, errors: ['429 Too Many Requests'], response: '' }, 'codex'), true);
    assert.equal(getRateLimitCooldown('codex').active, true);
    assert.equal(getRateLimitCooldown('claude').active, false);
    clearRateLimitCooldown();
  });

  it('never opens one for a successful answer that mentions a rate limit', () => {
    clearRateLimitCooldown();
    for (const response of ['Done: refactored the rate limit middleware.', 'Updated line 429 of server.js']) {
      assert.equal(recordRateLimitFromResult({ exitCode: 0, errors: [], response }, 'codex'), false);
    }
    assert.equal(getRateLimitCooldown().active, false);
  });

  it('ignores a failure that is not a rate limit', () => {
    clearRateLimitCooldown();
    assert.equal(recordRateLimitFromResult({ exitCode: 1, errors: ['syntax error'], response: '' }), false);
    assert.equal(getRateLimitCooldown().active, false);
  });

  it('uses Retry-After and retry delays, and caps a far reset time', () => {
    const now = Date.now();
    assert.equal(parseRetryDelayMs('HTTP 429, Retry-After: 300'), 300_000);
    assert.equal(parseRetryDelayMs('RESOURCE_EXHAUSTED retryDelayMs: 600000'), 600_000);
    assert.equal(parseRetryDelayMs("retryDelay: '42s'"), 42_000);
    clearRateLimitCooldown();
    recordRateLimitFromResult({ exitCode: 1, errors: ['429 rate limit, resets_at 1999999999'] }, 'kimi');
    const { until } = getRateLimitCooldown('kimi');
    assert.ok(until - now <= 15 * 60_000 + 1000, `capped at 15 min, got ${until - now} ms`);
    clearRateLimitCooldown();
    recordRateLimitFromResult({ exitCode: 1, errors: ['HTTP 429 Retry-After: 120'] }, 'kimi');
    const wait = getRateLimitCooldown('kimi').until - now;
    assert.ok(wait >= 119_000 && wait <= 121_000, `Retry-After 120 s, got ${wait} ms`);
    clearRateLimitCooldown();
  });

  it('keeps cooldowns across a restart through its file', () => {
    clearRateLimitCooldown();
    recordRateLimit({ provider: 'opencode', waitMs: 90_000 });
    const stored = JSON.parse(fs.readFileSync(process.env.AGENT_POOL_COOLDOWN_FILE, 'utf-8'));
    assert.ok(stored.opencode > Date.now());
    clearRateLimitCooldown();
  });
});

describe('busy-host admission inputs', () => {
  it('does not count a shell wrapper or pgrep as a running agent', () => {
    const table = [
      '  12 /bin/sh -c pgrep -f "/usr/local/bin/agy"',
      '  13 pgrep -f /usr/local/bin/agy',
      '  14 /usr/local/bin/agy -p hello',
      '  15 node /usr/local/bin/agy --resume x',
      '  16 vim notes-about-agy.md',
    ].join('\n');
    assert.equal(countAgentProcesses(table, '/usr/local/bin/agy'), 2);
    assert.equal(countAgentProcesses(table, '/usr/local/bin/agy', { exclude: [14] }), 1);
  });

  it('marks the severe cases constrained and only the mild ones busy', () => {
    const base = { cpuCount: 8, availableMemoryBytes: 8 * 1024 ** 3, trackedChildren: 0, runningTaskCount: 0 };
    assert.equal(calculateCapacity({ ...base, loadRatio1m: 2, external: 0 }).state, 'constrained');
    assert.equal(calculateCapacity({ ...base, loadRatio1m: 0.2, external: 0, availableMemoryBytes: 100 }).state, 'constrained');
    assert.equal(calculateCapacity({ ...base, loadRatio1m: 0.2, external: 3 }).state, 'busy');
    assert.equal(calculateCapacity({ ...base, loadRatio1m: 0.2, external: 0 }).state, 'available');
  });
});

describe('stale running recovery', () => {
  after(() => {
    fs.rmSync(TEST_CWD, { recursive: true, force: true });
    fs.rmSync(getProjectStateDir(TEST_CWD), { recursive: true, force: true });
  });

  it('fails only nodes whose owner is gone, with the board failure status, and is idempotent', () => {
    const store = getBoardStore(TEST_CWD);
    const host = os.hostname();
    store.addNode({ id: 'legacy-1', status: 'running', owner: null });
    store.state.nodes.find((node) => node.id === 'legacy-1').owner = undefined;
    store.addNode({ id: 'dead-1', status: 'running', owner: { pid: 999_999_991, host } });
    store.addNode({ id: 'sibling-1', status: 'running', owner: { pid: 4242, host } });
    store.addNode({ id: 'mine-1', status: 'queued' });
    store.addNode({ id: 'done-1', status: 'completed' });
    store._saveSafe();

    const isAlive = (pid) => pid === 4242;
    assert.equal(store.sweepStaleRunning('restart', { isAlive }), 2);
    let byId = Object.fromEntries(store.getSnapshot().nodes.map((node) => [node.id, node]));
    assert.equal(byId['legacy-1'].status, 'error');
    assert.equal(byId['dead-1'].status, 'error');
    assert.equal(byId['sibling-1'].status, 'running', 'a live sibling process keeps its task');
    assert.equal(byId['mine-1'].status, 'queued', 'a startup sweep never fails this process\'s own task');
    assert.equal(byId['done-1'].status, 'completed');
    assert.equal(store.sweepStaleRunning('restart', { isAlive }), 0);
  });

  it('a shutdown sweep fails only this process\'s own nodes', () => {
    const store = getBoardStore(TEST_CWD);
    assert.equal(store.sweepStaleRunning('shutdown', { scope: 'self' }), 1);
    const byId = Object.fromEntries(store.getSnapshot().nodes.map((node) => [node.id, node]));
    assert.equal(byId['mine-1'].status, 'error');
    assert.equal(byId['sibling-1'].status, 'running');
  });
});

describe('transport-only surface', () => {
  after(() => {
    delete process.env.AGENT_POOL_TRANSPORT_ONLY;
  });

  it('filters the advertised tool list', () => {
    delete process.env.AGENT_POOL_TRANSPORT_ONLY;
    const full = getToolDefinitions();
    process.env.AGENT_POOL_TRANSPORT_ONLY = '1';
    const minimal = getToolDefinitions();
    assert.ok(full.length > minimal.length);
    for (const tool of minimal) assert.ok(TRANSPORT_ONLY_TOOLS.has(tool.name));
  });

  it('router rejects hidden tools while transport-only', async () => {
    process.env.AGENT_POOL_TRANSPORT_ONLY = '1';
    const router = createToolRouter({
      handlers: {
        handleDelegateTask: async () => ({ content: [{ type: 'text', text: 'ok' }] }),
        handleScheduleTask: async () => ({ content: [{ type: 'text', text: 'scheduled' }] }),
      },
      guardToolCall: () => null,
      getActiveTasks: () => '',
    });
    const hidden = await router({ params: { name: 'schedule_task', arguments: {} } });
    assert.equal(hidden.isError, true);
    const allowed = await router({ params: { name: 'delegate_task', arguments: {} } });
    assert.notEqual(allowed.isError, true);
  });
});

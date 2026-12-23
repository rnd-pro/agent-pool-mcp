import { describe, it, after, afterEach, beforeEach } from 'node:test';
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
  let dir;
  let previous;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-pool-cooldown-'));
    previous = process.env.AGENT_POOL_COOLDOWN_FILE;
    process.env.AGENT_POOL_COOLDOWN_FILE = path.join(dir, 'cooldown.json');
  });
  afterEach(() => {
    if (previous === undefined) delete process.env.AGENT_POOL_COOLDOWN_FILE;
    else process.env.AGENT_POOL_COOLDOWN_FILE = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('opens and clears a global cooldown', () => {
    recordRateLimit({ waitMs: 60_000 });
    assert.equal(getRateLimitCooldown('claude').provider, '*');
    clearRateLimitCooldown();
    assert.equal(getRateLimitCooldown().active, false);
  });

  it('scopes genuine quota failures to the source provider', () => {
    for (let error of [
      '429 Too Many Requests',
      'HTTP/2 429',
      '{"status":429}',
      'Rate limit exceeded',
      'RESOURCE_EXHAUSTED',
    ]) {
      let failed = { exitCode: 1, errors: [error] };
      assert.equal(recordRateLimitFromResult(failed, 'codex'), true, error);
      assert.equal(getRateLimitCooldown('codex').active, true);
      assert.equal(getRateLimitCooldown('claude').active, false);
      clearRateLimitCooldown('codex');
    }
  });

  it('ignores line numbers, incidental text, successful answers and unfinished work', () => {
    for (let result of [
      { exitCode: 1, stderr: 'SyntaxError at src/example.js:429:5' },
      { exitCode: 1, errors: ['An assertion failed in rate limit test'] },
      { exitCode: 1, errors: ['syntax error'] },
      { exitCode: 0, errors: [], response: 'HTTP 429 Too Many Requests', stderr: 'HTTP 429' },
      { exitCode: 1, softTimeout: true, errors: ['HTTP 429'] },
    ]) {
      assert.equal(recordRateLimitFromResult(result, 'codex'), false);
    }
    assert.equal(getRateLimitCooldown().active, false);
  });

  it('uses relative and absolute retry hints, honours a reset hours away and caps one past the longest window', () => {
    let date = 'Wed, 21 Oct 2015 07:28:00 GMT';
    assert.equal(parseRetryDelayMs('Retry-After: ' + date, Date.parse(date) - 12_000), 12_000);
    assert.equal(parseRetryDelayMs('HTTP 429, Retry-After: 300'), 300_000);
    assert.equal(parseRetryDelayMs('RESOURCE_EXHAUSTED retryDelayMs: 600000'), 600_000);
    assert.equal(parseRetryDelayMs("retryDelay: '42s'"), 42_000);
    let now = Date.now();
    let reset = { exitCode: 1, errors: ['429 rate limit, resets_at ' + (now + 8_000_000)] };
    assert.equal(recordRateLimitFromResult(reset, 'kimi'), true);
    assert.ok(Math.abs(getRateLimitCooldown('kimi').until - (now + 8_000_000)) < 1_000);
    let week = 7 * 24 * 60 * 60_000;
    recordRateLimitFromResult({ exitCode: 1, errors: ['429, resets_at ' + (now + 5 * week)] }, 'opencode');
    assert.ok(getRateLimitCooldown('opencode').until >= now + week);
    assert.ok(getRateLimitCooldown('opencode').until <= Date.now() + week);
    let retry = { exitCode: 1, stderr: 'HTTP 429 Retry-After: 120' };
    recordRateLimitFromResult(retry, 'claude');
    let until = getRateLimitCooldown('claude').until;
    assert.ok(until >= now + 120_000 && until <= Date.now() + 120_000);
  });

  it('retains windows across restart and merges another writer without shortening either', () => {
    let file = process.env.AGENT_POOL_COOLDOWN_FILE;
    let until = recordRateLimit({ provider: 'opencode', waitMs: 90_000 });
    let peer = Date.now() + 60_000;
    fs.writeFileSync(file, JSON.stringify({ opencode: until, kimi: peer }));
    assert.equal(getRateLimitCooldown('kimi').until, peer);
    assert.equal(recordRateLimit({ provider: 'opencode', waitMs: 500 }), until);
    clearRateLimitCooldown('opencode');
    assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), { kimi: peer });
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

  it('recovers only a dead local owner and preserves uncertain ownership', () => {
    let store = getBoardStore(TEST_CWD);
    let host = os.hostname();
    let dead = { pid: 999_999_991, host };
    let sibling = { pid: process.ppid, host };
    store.addNode({ id: 'dead', status: 'running', owner: dead });
    store.addNode({ id: 'sibling', owner: sibling });
    store.addNode({ id: 'remote', owner: { ...dead, host: host + '-remote' } });
    store.addNode({ id: 'mine' });
    store.addNode({ id: 'done', status: 'done', owner: dead });

    let isAlive = pid => pid === sibling.pid;
    assert.equal(store.sweepStaleRunning('restart', { isAlive }), 1);
    assert.equal(store.sweepStaleRunning('restart', { isAlive }), 0);
    assert.equal(store.sweepStaleRunning('shutdown', { scope: 'self' }), 1);
    let statuses = store.getSnapshot().nodes.map(node => [node.id, node.status, node.error]);
    assert.deepEqual(statuses, [
      ['dead', 'error', 'restart'],
      ['sibling', 'queued', undefined],
      ['remote', 'queued', undefined],
      ['mine', 'error', 'shutdown'],
      ['done', 'done', undefined],
    ]);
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

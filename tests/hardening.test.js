import { describe, it, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { isValidProvider, VALID_PROVIDERS } from '../src/server.js';
import { getBoardStore } from '../src/tools/board-store.js';
import { getProjectStateDir } from '../src/runtime/paths.js';
import {
  getRateLimitCooldown,
  recordRateLimit,
  clearRateLimitCooldown,
  recordRateLimitFromResult,
} from '../src/runner/process-manager.js';
import { getToolDefinitions, TRANSPORT_ONLY_TOOLS } from '../src/tool-definitions.js';
import { createToolRouter } from '../src/tools/toolRouter.js';

const TEST_CWD = path.join(os.tmpdir(), `agent-pool-hardening-${Date.now()}`);

describe('pre-dispatch provider guard', () => {
  it('accepts the canonical providers and rejects arbitrary strings', () => {
    for (const provider of VALID_PROVIDERS) assert.equal(isValidProvider(provider), true);
    assert.equal(isValidProvider('not-a-provider'), false);
    assert.equal(isValidProvider(''), false);
  });
});

describe('rate-limit cooldown', () => {
  after(() => clearRateLimitCooldown());

  it('opens a bounded cooldown and clears it', () => {
    clearRateLimitCooldown();
    recordRateLimit(Date.now() + 60_000);
    assert.equal(getRateLimitCooldown().active, true);
    clearRateLimitCooldown();
    assert.equal(getRateLimitCooldown().active, false);
  });

  it('detects a 429 result and opens cooldown', () => {
    clearRateLimitCooldown();
    assert.equal(recordRateLimitFromResult({ errors: ['429 Too Many Requests'], response: '' }), true);
    assert.equal(getRateLimitCooldown().active, true);
    clearRateLimitCooldown();
  });

  it('ignores a non-rate-limit result', () => {
    clearRateLimitCooldown();
    assert.equal(recordRateLimitFromResult({ errors: ['syntax error'], response: '' }), false);
    assert.equal(getRateLimitCooldown().active, false);
  });
});

describe('stale running recovery', () => {
  after(() => {
    fs.rmSync(TEST_CWD, { recursive: true, force: true });
    fs.rmSync(getProjectStateDir(TEST_CWD), { recursive: true, force: true });
  });

  it('marks running/queued nodes failed and is idempotent', () => {
    const store = getBoardStore(TEST_CWD);
    store.addNode({ id: 'running-1', status: 'running' });
    store.addNode({ id: 'done-1', status: 'completed' });
    store.addNode({ id: 'queued-1', status: 'queued' });

    assert.equal(store.sweepStaleRunning(), 2);
    const byId = Object.fromEntries(store.getSnapshot().nodes.map((node) => [node.id, node]));
    assert.equal(byId['running-1'].status, 'failed');
    assert.equal(byId['queued-1'].status, 'failed');
    assert.equal(byId['done-1'].status, 'completed');
    assert.equal(store.sweepStaleRunning(), 0);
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

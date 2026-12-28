import { describe, it, after, afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { isValidProvider, VALID_PROVIDERS } from '../src/server.js';
import { getBoardStore } from '../src/tools/board-store.js';
import { getProjectStateDir } from '../src/runtime/paths.js';
import { injectedSignals } from '../src/operations/host-signals.js';
import { readProgramCounts } from '../src/operations/process-identity.js';
import {
  calculateCapacity,
  getSystemLoad,
  ownError,
  parseRetryDelayMs,
  reportedLimit,
  recordRateLimitFromResult,
} from '../src/runner/process-manager.js';
import { availabilityRefusal, recordProviderObservation } from '../src/runner/provider-availability.js';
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

describe('provider waits of a failed run', () => {
  let dir;
  let previous;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-pool-waits-'));
    previous = process.env.AGENT_POOL_AVAILABILITY_FILE;
    process.env.AGENT_POOL_AVAILABILITY_FILE = path.join(dir, 'availability.json');
  });
  afterEach(() => {
    if (previous === undefined) delete process.env.AGENT_POOL_AVAILABILITY_FILE;
    else process.env.AGENT_POOL_AVAILABILITY_FILE = previous;
    fs.rmSync(dir, { recursive: true, force: true });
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
      assert.equal(availabilityRefusal('codex').reason, 'cooldown');
      assert.equal(availabilityRefusal('claude'), null);
      fs.rmSync(process.env.AGENT_POOL_AVAILABILITY_FILE);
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
    assert.equal(availabilityRefusal('codex'), null);
  });

  it('reads relative, clock and absolute retry hints', () => {
    let date = 'Wed, 21 Oct 2015 07:28:00 GMT';
    let noon = new Date(2026, 11, 17, 12, 30).getTime();
    for (let [text, expected, now] of [
      ['Retry-After: ' + date, 12_000, Date.parse(date) - 12_000],
      ['HTTP 429, Retry-After: 300', 300_000],
      ['RESOURCE_EXHAUSTED retryDelayMs: 600000', 600_000],
      ["retryDelay: '42s'", 42_000],
      ['Resets in 2h43m43s.', 9_823_000],
      ['Try again in 3 days 4 hours.', 76 * 3_600_000],
      ['try again at 2:44 PM.', 134 * 60_000 + 65_000, noon],
      ['try again at 9:05 AM', (20 * 60 + 35) * 60_000 + 65_000, noon],
      ['try again at Dec 19th, 2026 12:30 PM.', 48 * 3_600_000 + 65_000, noon],
      ['try again at Dec 17th, 2026 12:30 PM.', 60_000, noon + 5000],
      ['try again at 12:30 PM', 60_000, noon + 5000],
      ['try again at 12:30 PM', 60_000, noon + 40 * 60_000],
      ['try again at 11:58 PM', 60_000, new Date(2026, 11, 17, 0, 1).getTime()],
      ['try again at 12:05 AM', 15 * 60_000 + 65_000, new Date(2026, 11, 17, 23, 50).getTime()],
      ['try again in 500ms', null],
      ['no hint', null],
    ]) assert.equal(parseRetryDelayMs(text, now ?? noon), expected, text);
  });

  it('reads a clock hint across a clock change', t => {
    let zone = process.env.TZ;
    t.after(() => {
      if (zone === undefined) delete process.env.TZ;
      else process.env.TZ = zone;
    });
    process.env.TZ = 'Europe/Berlin';
    let wait = (text, now) => parseRetryDelayMs(`try again at ${text}`, Date.parse(now));
    assert.equal(wait('3:10 AM', '2026-03-29T00:50:00Z'), 20 * 60_000 + 65_000, 'an hour is skipped');
    assert.equal(wait('9:00 AM', '2026-03-28T20:00:00Z'), 11 * 3_600_000 + 65_000, 'a short night');
    assert.equal(wait('9:00 AM', '2026-10-24T19:00:00Z'), 13 * 3_600_000 + 65_000, 'a long night');
    assert.equal(wait('2:40 AM', '2026-10-25T01:20:00Z'), 60_000, 'the second 2:20 of the night');
  });

  it('holds a provider back for minutes only when free text names a long wait', () => {
    let now = Date.now();
    for (let text of [
      'HTTP 429 Retry-After: 604800',
      'Retry-After: 120000, status 429',
      'expected rate limit exceeded, retryDelay: 600000s',
      '429 rate limit, resets_at ' + (now + 8_000_000),
      "You've hit your usage limit. Try again in 3 days 4 hours.",
    ]) {
      assert.equal(recordRateLimitFromResult({ exitCode: 1, stderr: text }, 'kimi'), true, text);
      let refusal = availabilityRefusal('kimi');
      assert.ok(refusal.until <= Date.now() + 15 * 60_000, text);
      assert.ok(refusal.until > now + 14 * 60_000, text);
      assert.equal(refusal.reported, false);
    }
    recordRateLimitFromResult({ exitCode: 1, stderr: 'HTTP 429 Retry-After: 120' }, 'claude');
    let until = availabilityRefusal('claude').until;
    assert.ok(until >= now + 120_000 && until <= Date.now() + 120_000);
    recordRateLimitFromResult({ exitCode: 1, stderr: 'HTTP 429 Retry-After: 1' }, 'claude');
    assert.equal(availabilityRefusal('claude').until, until, 'a shorter hint keeps the longer wait');
  });

  it('ends a wait from text at the next allowed report, and every wait when a person removes the record', () => {
    recordRateLimitFromResult({ exitCode: 1, errors: ['HTTP 429 Retry-After: 600'] }, 'claude');
    recordProviderObservation('claude', { rateLimit: { status: 'allowed', rateLimitType: 'five_hour' } });
    assert.equal(availabilityRefusal('claude'), null);
    recordRateLimitFromResult({ exitCode: 1, errors: ['x'], providerLimit: { until: Date.now() + 5 * 3_600_000 } }, 'codex');
    recordProviderObservation('codex', { rateLimit: { status: 'allowed', rateLimitType: 'five_hour' } });
    assert.equal(availabilityRefusal('codex').reason, 'quota');
    let file = process.env.AGENT_POOL_AVAILABILITY_FILE;
    let { codex, ...others } = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify(others));
    assert.equal(availabilityRefusal('codex'), null);
  });

  it('waits for the reset a provider names in its own error event', () => {
    let hours = event => (reportedLimit([{ type: 'turn.started' }, event])?.until - Date.now()) / 3_600_000;
    assert.ok(Math.abs(hours({ type: 'turn.failed', error: { message: "You've hit your usage limit. Try again in 3 days 4 hours." } }) - 76) < 0.01);
    assert.ok(Math.abs(hours({ type: 'error', error: { data: { statusCode: 429, responseHeaders: { 'retry-after': '7200' } } } }) - 2) < 0.01);
    assert.deepEqual(reportedLimit([{ type: 'error', message: "You've hit your usage limit." }]), { until: null });
    assert.equal(reportedLimit([{ type: 'item.completed', item: { aggregated_output: 'HTTP 429 Retry-After: 7200' } }]), undefined);
    assert.equal(reportedLimit([{ type: 'error', message: 'stream disconnected' }]), undefined);
  });

  it('takes only the error of the CLI itself from a text, not one that quotes a command', () => {
    let named = text => Boolean(reportedLimit([], ownError(text)));
    for (let text of [
      'Error: HTTP 429 Too Many Requests\nnpm notice New version available',
      'Error: HTTP 429 Too Many Requests\n(node:12) Warning: deprecated\n(Use `node --trace-warnings ...` to show where the warning was created)',
      'APIError: 429 Too Many Requests',
      'LLM request failed: 429 Too Many Requests',
      'Error: 429 {"error":{"type":"rate_limit_error"}}',
      "You've hit your usage limit.",
      'Error: Rate limit exceeded, test the connection later',
      '5-hour limit reached',
    ]) assert.equal(named(text), true, text);
    for (let text of [
      'Error: Command failed: npm test: got HTTP 429 Too Many Requests',
      'Error: test "usage limit" failed',
      'Error: tool bash failed: expected 200, got status 429',
      'Error: connection lost\nHTTP 429 Too Many Requests (from test log)',
      'AssertionError: rate limit exceeded should answer 429',
    ]) assert.equal(named(text), false, text);
  });

  it('reads a time of day only where it is certain', () => {
    let at = Date.parse('2026-06-15T12:10:00Z');
    let minutes = text => {
      let wait = parseRetryDelayMs(text, at);
      return wait === null ? null : Math.floor(wait / 60_000);
    };
    assert.equal(minutes('resets 3pm (UTC)'), 171);
    assert.equal(minutes('resets 3:30pm (UTC)'), 201);
    assert.equal(minutes('Your limit will reset at 3pm (Europe/Berlin).'), 51);
    assert.equal(minutes('resets 1am (UTC)'), 771);
    for (let text of ['resets 12pm (UTC)', 'resets 13pm (UTC)', 'resets 3:75pm (UTC)', 'resets 3pm (PST)', 'resets 3pm (Mars/Base)',
      'resets 3pm EST', 'resets Jun 18 at 3pm', 'resets 3pm Monday', 'limit reached|1700000000']) assert.equal(minutes(text), null, text);
    // A clock change on the way: 2:30 does not exist on that night.
    assert.equal(parseRetryDelayMs('resets 2:30am (America/New_York)', Date.parse('2026-03-08T05:00:00Z')), null);
    let far = Math.floor(Date.now() / 1000) + 9 * 86_400;
    assert.deepEqual(reportedLimit([], ownError(`Claude AI usage limit reached|${far}`)), { until: null });
  });

  it('takes no reset from an error the run recovered from', () => {
    let recovered = { type: 'error', message: 'Reconnecting... 1/5 (HTTP 429 Too Many Requests, Retry-After: 300000)' };
    assert.equal(reportedLimit([recovered, { type: 'turn.failed', error: { message: 'context window exceeded' } }]), undefined);
    assert.equal(reportedLimit([recovered, { type: 'item.completed', item: { type: 'agent_message', text: 'ok' } }]), undefined);
    assert.ok(reportedLimit([recovered, { type: 'result' }]).until > Date.now());
  });

  it('replaces a record with damaged limits', () => {
    fs.writeFileSync(process.env.AGENT_POOL_AVAILABILITY_FILE, JSON.stringify({ codex: { limits: { until: 1 } }, claude: { limits: [null] } }));
    for (let provider of ['codex', 'claude']) {
      assert.equal(availabilityRefusal(provider), null);
      recordRateLimitFromResult({ exitCode: 1, errors: ['HTTP 429'] }, provider);
      assert.equal(availabilityRefusal(provider).reason, 'cooldown');
    }
  });

  it('takes an impossible reset for an unknown one', () => {
    for (let resetsAt of [Date.now(), 1e13, Number.MAX_VALUE, Date.now() / 1000 + 30 * 86_400]) {
      recordProviderObservation('claude', { rateLimit: { status: 'rejected', rateLimitType: 'five_hour', resetsAt } });
      let refusal = availabilityRefusal('claude');
      assert.equal(refusal.reason, 'cooldown');
      assert.ok(refusal.until <= Date.now() + 5 * 60_000);
      fs.rmSync(process.env.AGENT_POOL_AVAILABILITY_FILE);
    }
  });
});

describe('busy-host admission inputs', () => {
  it('counts executable names without reading arguments or guessing what a shell or interpreter runs', () => {
    let tracked = process.pid + 1;
    let counts = readProgramCounts('agy', new Set([tracked]), {
      run(command, args) {
        assert.deepEqual([command, ...args], ['ps', '-axo', 'pid=,comm=']);
        return [
          '  12 /bin/sh',
          '  13 pgrep',
          `  ${tracked} /Applications/CLI Tools/agy`,
          '  15 node',
          '  16 agy-helper',
          `  ${process.pid} agy`,
          `  ${tracked + 1} agy`,
        ].join('\n');
      },
    });
    assert.deepEqual(counts, { total: 2, external: 1 });
  });

  it('omits the optional external scan in isolation and keeps the host memory refusal', t => {
    let bin = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-load-'));
    let previous = process.env.PATH;
    t.after(() => {
      process.env.PATH = previous;
      fs.rmSync(bin, { recursive: true, force: true });
    });
    let marker = path.join(bin, 'scan');
    fs.writeFileSync(path.join(bin, 'agy'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
    fs.writeFileSync(path.join(bin, 'ps'), `#!/bin/sh\necho scan > "${marker}"\n`, { mode: 0o700 });
    process.env.PATH = bin + path.delimiter + previous;
    let load = getSystemLoad({
      agentAdmission: 'memory',
      signals: injectedSignals({ cpuCount: 8, load1m: 1, totalMb: 8192, availableMb: 32, pressureLevel: 2 }),
    });
    assert.equal(fs.existsSync(marker), false);
    assert.equal(load.warning, null);
    assert.equal(load.capacity.reason, 'memory');
    assert.equal(load.capacity.state, 'constrained');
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

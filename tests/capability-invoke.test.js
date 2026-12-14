// The capability invocation core end to end on fixtures (universal resources U3, U4; acceptance C2, C5 to
// C10): admission through operation leases with resource concurrency, idempotency and duplicate
// suppression, cancellation, artifact manifests and records, and a generic browser capture -> inspection
// -> vision workflow. Stub CLIs are this test's own; host metrics are injected; no real CLI, browser,
// Keychain or network endpoint is reached. Paid routes are in capability-paid.test.js.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { activeResourceLeases } from '../src/capabilities/admission.js';
import { clearAvailabilityCache } from '../src/capabilities/availability.js';
import { adapterDispatches, cancelInvocation, invokeCapability } from '../src/capabilities/invoke.js';
import { listRecords, readRecord, recordsDir } from '../src/capabilities/records.js';
import { capabilityFixture, deps, importPng, withPolicy } from './_capability-fixtures.js';

describe('capability invocation core', () => {
  let ctx;

  beforeEach(() => {
    ctx = capabilityFixture();
    adapterDispatches.clear();
    clearAvailabilityCache();
  });
  afterEach(() => {
    ctx.cleanup();
  });

  it('C5 admission: three calls on a resource of concurrency 2 run at most two at once; queue time is separate', async () => {
    withPolicy(ctx, (raw) => {
      raw.resources['mock-image-b'].options = {
        delayMs: 400,
      };
      raw.global['image.generate'] = {
        resource: 'mock-image-b',
      };
    });
    let peak = 0;
    let sampler = setInterval(() => {
      peak = Math.max(peak, activeResourceLeases(ctx.operations, 'mock-image-b').length);
    }, 10);
    let outcomes = await Promise.all([
      1,
      2,
      3,
    ].map(index => invokeCapability({
      capability: 'image.generate',
      input: {
        prompt: `plate ${index}`,
      },
      taskId: 'T-admission',
    }, deps(ctx))));
    clearInterval(sampler);
    assert.deepEqual(outcomes.map(outcome => outcome.state), [
      'succeeded',
      'succeeded',
      'succeeded',
    ]);
    assert.equal(peak, 2);
    let waited = outcomes.map(outcome => readRecord(recordsDir(ctx.operations.dir), outcome.invocation)).find(record => record.wait);
    assert.equal(waited.wait.reason, 'exclusive_held');
    assert.ok(waited.timing.queueMs >= 200, `queue ${waited.timing.queueMs}`);
    assert.ok(waited.timing.execMs < 1500, `exec ${waited.timing.execMs}`);
    let grants = outcomes.map(outcome => readRecord(recordsDir(ctx.operations.dir), outcome.invocation));
    let firstEnd = Math.min(...grants.filter(record => record !== waited).map(record => record.timing.endedAt));
    let waitedStart = waited.timing.requestedAt + waited.timing.queueMs;
    assert.ok(waitedStart - firstEnd < 1000, `granted ${waitedStart - firstEnd} ms after a release`);
  });

  it('C6 idempotency: concurrent and repeated requests dispatch once and return the same artifacts', async () => {
    let request = {
      capability: 'image.generate',
      input: {
        prompt: 'one plate',
      },
      taskId: 'T-dedupe',
      stepId: 's1',
    };
    let pair = await Promise.all([
      invokeCapability(request, deps(ctx)),
      invokeCapability(request, deps(ctx)),
    ]);
    let first = pair.find(outcome => outcome.state === 'succeeded');
    let second = pair.find(outcome => outcome !== first);
    let third = await invokeCapability(request, deps(ctx));
    assert.ok(first, 'one of the concurrent requests runs');
    assert.equal(second.state, 'deduplicated');
    assert.equal(third.state, 'deduplicated');
    assert.equal(second.duplicateOf, first.invocation);
    assert.deepEqual(third.artifacts, first.artifacts);
    assert.equal(adapterDispatches.get('codex-image-luna'), 1);
    let calls = listRecords(recordsDir(ctx.operations.dir), { taskId: 'T-dedupe' });
    assert.equal(calls.filter(record => record.dispatched > 0).length, 1);
    assert.equal(calls.filter(record => record.state === 'deduplicated').length, 2);
  });

  it('C7 cancellation: a waiting call never starts; a running CLI call stops its own process group; nothing is published', async () => {
    withPolicy(ctx, (raw) => {
      raw.resources['codex-image-luna'].limits.concurrency = 1;
    });
    process.env.STUB_DELAY_MS = '4000';
    process.env.STUB_CALLS_FILE = path.join(ctx.dir, 'calls.jsonl');
    try {
      let controller = new AbortController();
      let running = invokeCapability({
        capability: 'image.generate',
        input: {
          prompt: 'long plate',
        },
        taskId: 'T-cancel',
        signal: controller.signal,
      }, deps(ctx));
      let dir = recordsDir(ctx.operations.dir);
      let until = async (check) => {
        let deadline = Date.now() + 5000;
        while (Date.now() < deadline) {
          let found = check();
          if (found) return found;
          await new Promise(resolve => setTimeout(resolve, 50));
        }
        return null;
      };
      assert.ok(await until(() => fs.existsSync(process.env.STUB_CALLS_FILE)), 'the first call runs');
      let waitingDone = invokeCapability({
        capability: 'image.generate',
        input: {
          prompt: 'second plate',
        },
        taskId: 'T-cancel',
      }, deps(ctx));
      let waitingRecord = await until(() => listRecords(dir, { taskId: 'T-cancel' }).find(record => record.wait && record.dispatched === 0));
      assert.ok(waitingRecord, 'one call waits');
      let cancelWaiting = await cancelInvocation(waitingRecord.invocation, { operations: ctx.operations });
      assert.equal(cancelWaiting.requested, true);
      let waiting = await waitingDone;
      assert.equal(waiting.state, 'cancelled');
      assert.equal(readRecord(dir, waiting.invocation).dispatched, 0);

      let [call] = fs.readFileSync(process.env.STUB_CALLS_FILE, 'utf8').trim().split('\n').map(line => JSON.parse(line));
      controller.abort(new Error('owner cancel'));
      let stopped = await running;
      assert.equal(stopped.state, 'cancelled');
      assert.deepEqual(stopped.artifacts, []);
      assert.throws(() => process.kill(call.pid, 0), /ESRCH/);
      assert.equal(fs.existsSync(ctx.artifacts.dir) ? fs.readdirSync(ctx.artifacts.dir).length : 0, 0);
      assert.equal(fs.existsSync(path.join(dir, 'work', stopped.invocation)), false);
    } finally {
      delete process.env.STUB_DELAY_MS;
      delete process.env.STUB_CALLS_FILE;
    }
  });

  it('C8 unavailable capability and invalid input are refused and recorded with no dispatch', async () => {
    let video = await invokeCapability({
      capability: 'video.generate',
      input: {
        prompt: 'a short loop',
      },
      taskId: 'T-video',
    }, deps(ctx));
    assert.equal(video.state, 'refused');
    assert.equal(video.error.code, 'no_capable_resource');
    let invalid = await invokeCapability({
      capability: 'image.edit',
      input: {
        instruction: 'close the mouth',
        source: `art:sha256:${'0'.repeat(64)}`,
      },
    }, deps(ctx));
    assert.equal(invalid.error.code, 'invalid_input');
    assert.equal(adapterDispatches.size, 0);
    assert.equal(readRecord(recordsDir(ctx.operations.dir), video.invocation).dispatched, 0);
  });

  it('C2 and C9 on a Robla-like pinned edit: the manifest and record trace route, inputs and step; no secret leaks', async () => {
    let source = importPng(ctx, 'mouth-base.png');
    let outcome = await invokeCapability({
      capability: 'image.edit',
      input: {
        instruction: 'mouth frame A',
        source,
      },
      projectId: 'robla',
      workflowId: 'robla-avatar',
      stepId: 's5-mouth-frames',
      taskId: 'T-robla',
      runId: 'R-1',
    }, deps(ctx));
    assert.equal(outcome.state, 'succeeded');
    let manifest = ctx.artifacts.manifest(outcome.artifacts[0]);
    assert.equal(manifest.mime, 'image/png');
    let [producer] = manifest.producers;
    assert.equal(producer.invocation, outcome.invocation);
    assert.equal(producer.resource, 'codex-image-luna');
    assert.equal(producer.model, 'gpt-6-luna');
    assert.deepEqual(producer.inputs, [
      source,
    ]);
    assert.equal(producer.stepId, 's5-mouth-frames');
    let record = readRecord(recordsDir(ctx.operations.dir), outcome.invocation);
    assert.equal(record.route.pinned, true);
    assert.equal(record.route.sources.resource, 'step');
    assert.ok(record.lease);
    assert.ok(Number.isFinite(record.timing.queueMs) && Number.isFinite(record.timing.execMs));
    let stored = fs.readdirSync(recordsDir(ctx.operations.dir)).filter(name => name.endsWith('.json'))
      .map(name => fs.readFileSync(path.join(recordsDir(ctx.operations.dir), name), 'utf8')).join('\n');
    assert.equal(stored.includes('mouth frame A'), false, 'no prompt text in records');
  });

  it('C10 generality: browser capture -> image inspection (no model) -> agent-native vision, with no domain terms in the core', async () => {
    withPolicy(ctx, (raw) => {
      raw.workflows['ui-review'] = {
        steps: {
          capture: {
            'browser.capture': {
              resource: 'headless-browser',
            },
          },
          analyze: {
            'vision.analyze': {
              resource: 'claude-vision',
            },
          },
        },
      };
    });
    let common = {
      projectId: 'agent-portal',
      workflowId: 'ui-review',
      taskId: 'T-ui',
    };
    let capture = await invokeCapability({
      ...common,
      stepId: 'capture',
      capability: 'browser.capture',
      input: {
        url: 'http://127.0.0.1:48602/',
        viewport: {
          width: 1440,
          height: 900,
        },
      },
    }, deps(ctx));
    assert.equal(capture.state, 'succeeded');
    let captureRecord = readRecord(recordsDir(ctx.operations.dir), capture.invocation);
    assert.equal(captureRecord.route.resource, 'headless-browser');
    let inspect = await invokeCapability({
      ...common,
      stepId: 'inspect',
      capability: 'image.inspect',
      input: {
        image: capture.artifacts[0],
      },
    }, deps(ctx));
    assert.equal(inspect.state, 'succeeded');
    assert.equal(inspect.result.format, 'png');
    assert.equal(inspect.result.width, 32);
    assert.equal(inspect.route.kind, 'local');
    let vision = await invokeCapability({
      ...common,
      stepId: 'analyze',
      capability: 'vision.analyze',
      input: {
        image: capture.artifacts[0],
        question: 'Is the header aligned?',
      },
    }, deps(ctx));
    assert.equal(vision.state, 'succeeded');
    assert.equal(vision.result.mode, 'agent-native');
    assert.equal(vision.result.file, ctx.artifacts.pathOf(capture.artifacts[0]));
    let core = fs.readdirSync(path.join(import.meta.dirname, '..', 'src', 'capabilities'), { recursive: true })
      .filter(name => name.endsWith('.js'))
      .map(name => fs.readFileSync(path.join(import.meta.dirname, '..', 'src', 'capabilities', name), 'utf8'))
      .join('\n');
    assert.equal(/robla/i.test(core), false);
  });

  it('timeouts and transient retries are bounded per resource', async () => {
    withPolicy(ctx, (raw) => {
      raw.resources['mock-image-b'].options = {
        transientFailures: 1,
      };
      raw.resources['mock-tts'].options = {
        delayMs: 3000,
      };
      raw.resources['mock-tts'].limits = {
        timeoutS: 1,
      };
      raw.global['image.generate'] = {
        resource: 'mock-image-b',
      };
    });
    let retried = await invokeCapability({
      capability: 'image.generate',
      input: {
        prompt: 'flaky',
      },
    }, deps(ctx));
    assert.equal(retried.state, 'succeeded');
    assert.deepEqual(retried.attempts.map(attempt => attempt.status), [
      'failed',
      'success',
    ]);
    let slow = await invokeCapability({
      capability: 'speech.synthesize',
      input: {
        text: 'slow',
      },
      projectId: 'robla',
    }, deps(ctx));
    assert.equal(slow.state, 'failed');
    assert.equal(slow.error.code, 'timeout');
  });
});

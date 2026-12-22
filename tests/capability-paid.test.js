// Paid capability routes against this test's own loopback stub endpoint (universal resources D3, acceptance
// C3 and the paid half of C6): zero submissions without an authorization record, a USD reservation before
// each call with a cap refusal, no automatic retry, a remote endpoint refused as stub-only, and no blind
// replay of a paid request whose holder vanished. The credential is a fake value in a temporary secret file;
// the Keychain is never read.
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

import { clearAvailabilityCache } from '../src/capabilities/availability.js';
import { adapterDispatches, invokeCapability } from '../src/capabilities/invoke.js';
import { readRecord, recordsDir, writeRecord } from '../src/capabilities/records.js';
import { secretStoreFromEnv } from '../src/capabilities/secret-store.js';
import { AUTHORIZATION, FAKE_SECRET, capabilityFixture, deps, withPolicy } from './_capability-fixtures.js';

describe('paid capability routes', () => {
  let ctx;
  let stub;
  let stubRequests;
  let stubStatus;
  before(async () => {
    stub = http.createServer((req, res) => {
      let body = '';
      req.on('data', chunk => {
        body += chunk;
      });
      req.on('end', () => {
        stubRequests.push({
          url: req.url,
          authorized: req.headers.authorization === `Bearer ${FAKE_SECRET}`,
          bytes: body.length,
        });
        res.writeHead(stubStatus, { 'Content-Type': 'application/octet-stream' });
        res.end(req.url.endsWith('/audio/speech') ? Buffer.alloc(64) : JSON.stringify({ words: [] }));
      });
    });
    await new Promise(resolve => stub.listen(0, '127.0.0.1', resolve));
  });
  after(() => new Promise(resolve => stub.close(resolve)));

  beforeEach(() => {
    ctx = capabilityFixture({ stubBaseUrl: `http://127.0.0.1:${stub.address().port}/api/v1` });
    stubRequests = [];
    stubStatus = 200;
    adapterDispatches.clear();
    clearAvailabilityCache();
  });
  afterEach(() => {
    ctx.cleanup();
  });

  it('C3 paid: zero submissions without authorization, a reservation before each call, a cap refusal and no retry', async () => {
    withPolicy(ctx, (raw) => {
      raw.costCeiling = 'paid';
      raw.resources['mock-tts'].enabled = false;
      raw.projects.robla['speech.synthesize'] = {
        resource: 'mock-tts',
        fallback: [
          'openrouter-tts',
        ],
      };
    });
    let denied = await invokeCapability({
      capability: 'speech.synthesize',
      input: {
        text: 'guide line one',
      },
      projectId: 'robla',
    }, deps(ctx));
    assert.equal(denied.state, 'refused');
    assert.equal(denied.error.code, 'paid_not_authorized');
    assert.equal(stubRequests.length, 0);

    withPolicy(ctx, (raw) => {
      raw.resources['openrouter-tts'].authorization = AUTHORIZATION;
      raw.resources['openrouter-tts'].priceUsdPerRequest = 0.02;
    });
    fs.writeFileSync(path.join(ctx.dir, 'secrets.json'), JSON.stringify({
      'agent-pool.media.openrouter': FAKE_SECRET,
    }));
    let secrets = secretStoreFromEnv({
      AGENT_POOL_SECRET_STORE: `file:${path.join(ctx.dir, 'secrets.json')}`,
    });
    let results = [];
    for (let line of ['one', 'two', 'three']) {
      results.push(await invokeCapability({
        capability: 'speech.synthesize',
        input: {
          text: `guide line ${line}`,
        },
        projectId: 'robla',
      }, deps(ctx, { secrets })));
    }
    assert.deepEqual(results.map(result => result.state), [
      'succeeded',
      'succeeded',
      'refused',
    ]);
    assert.equal(results[2].error.code, 'quota_exhausted');
    assert.equal(stubRequests.length, 2);
    assert.ok(stubRequests.every(request => request.authorized));
    let record = readRecord(recordsDir(ctx.operations.dir), results[1].invocation);
    assert.equal(record.reservation.usd, 0.02);
    assert.equal(record.reservation.usdToday, 0.04);
    assert.equal(record.route.fallbackUsed.from, 'mock-tts');
    assert.equal(record.credentialRef, 'keychain:agent-pool.media.openrouter');

    stubStatus = 500;
    withPolicy(ctx, (raw) => {
      raw.resources['openrouter-tts'].authorization.maxUsdPerDay = 1;
    });
    let failed = await invokeCapability({
      capability: 'speech.synthesize',
      input: {
        text: 'guide line four',
      },
      projectId: 'robla',
    }, deps(ctx, { secrets }));
    assert.equal(failed.state, 'failed');
    assert.equal(failed.attempts.length, 1);
    assert.equal(stubRequests.length, 3);
  });


  it('C3 paid: a remote endpoint is refused as stub-only before dispatch', async () => {
    withPolicy(ctx, (raw) => {
      raw.costCeiling = 'paid';
      raw.resources['openrouter-asr'].authorization = AUTHORIZATION;
      raw.resources['openrouter-asr'].priceUsdPerRequest = 0.01;
      raw.resources['openrouter-asr'].options.baseUrl = 'https://openrouter.ai/api/v1';
      raw.projects.robla['speech.transcribe'] = {
        resource: 'openrouter-asr',
      };
    });
    let audio = path.join(ctx.dir, 'clip.wav');
    fs.writeFileSync(audio, Buffer.alloc(128));
    let outcome = await invokeCapability({
      capability: 'speech.transcribe',
      input: {
        audio: ctx.artifacts.put(audio),
        language: 'en',
      },
      projectId: 'robla',
    }, deps(ctx));
    assert.equal(outcome.state, 'refused');
    assert.deepEqual(outcome.route.candidates[0].reasons, [
      'unavailable:stub_only',
    ]);
    assert.equal(stubRequests.length, 0);
  });


  it('C6 idempotency after a restart: a vanished free request is replaced once; a vanished paid request is not replayed', async () => {
    let dir = recordsDir(ctx.operations.dir);
    let staleOwner = (invocation, cost) => ({
      invocation,
      state: 'running',
      dispatched: 1,
      holder: {
        pid: 999_999,
        startedAt: 1,
        name: 'node',
      },
      route: {
        cost,
      },
      timing: {
        requestedAt: Date.now() - 60_000,
      },
    });
    let first = await invokeCapability({
      capability: 'image.generate',
      input: {
        prompt: 'stale probe',
      },
      requestId: 'req-free',
    }, deps(ctx));
    writeRecord(dir, staleOwner(first.invocation, 'subscription'));
    let replaced = await invokeCapability({
      capability: 'image.generate',
      input: {
        prompt: 'stale probe',
      },
      requestId: 'req-free',
    }, deps(ctx));
    assert.equal(replaced.state, 'succeeded');
    assert.equal(readRecord(dir, replaced.invocation).replaced, first.invocation);

    withPolicy(ctx, (raw) => {
      raw.costCeiling = 'paid';
      raw.resources['openrouter-tts'].authorization = AUTHORIZATION;
      raw.resources['openrouter-tts'].priceUsdPerRequest = 0.01;
      raw.projects.robla['speech.synthesize'] = {
        resource: 'openrouter-tts',
      };
    });
    let paidRequest = {
      capability: 'speech.synthesize',
      input: {
        text: 'hello',
      },
      projectId: 'robla',
      requestId: 'req-paid',
    };
    let secrets = secretStoreFromEnv({
      AGENT_POOL_SECRET_STORE: `file:${path.join(ctx.dir, 'secrets.json')}`,
    });
    fs.writeFileSync(path.join(ctx.dir, 'secrets.json'), JSON.stringify({
      'agent-pool.media.openrouter': FAKE_SECRET,
    }));
    let paid = await invokeCapability(paidRequest, deps(ctx, { secrets }));
    assert.equal(paid.state, 'succeeded');
    assert.equal(stubRequests.length, 1);
    writeRecord(dir, staleOwner(paid.invocation, 'paid'));
    let again = await invokeCapability(paidRequest, deps(ctx, { secrets }));
    assert.equal(again.state, 'refused');
    assert.equal(again.error.code, 'outcome_unknown');
    assert.equal(stubRequests.length, 1);
  });
});

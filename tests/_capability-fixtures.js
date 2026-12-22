// Shared fixtures of the capability tests: a policy with Robla-like and generic resources, stub CLIs
// written into the test's own temporary directory (a Codex-like image CLI and a Chromium-like capture CLI),
// an operation ledger with injected host metrics, and an artifact store. No real CLI, browser, Keychain or
// network endpoint is used.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { SlotLedger } from '../src/runner/slot-ledger.js';
import { injectedSignals } from '../src/operations/host-signals.js';
import { OperationLedger } from '../src/operations/operation-ledger.js';
import { resolveHostResourcesPolicy } from '../src/operations/profiles.js';
import { artifactStore } from '../src/capabilities/artifacts.js';
import { solidPng } from '../src/capabilities/png.js';
import { resolveCapabilityPolicy } from '../src/capabilities/policy.js';

// A suite that serves the API stub passes its own address; port 1 answers nothing.
const NO_STUB_BASE_URL = 'http://127.0.0.1:1/api/v1';

const SIGNALS = injectedSignals({
  cpuCount: 14,
  load1m: 0,
  totalMb: 24576,
  availableMb: 20000,
  pressureLevel: 1,
  swapTotalMb: 7168,
  swapUsedMb: 100,
  gpuUtilizationPct: 0,
  diskFreeMb: 100_000,
});

// Writes a 32x32 PNG where the real CLI would write its image; records each call in STUB_CALLS_FILE.
const STUB_IMAGE_CLI = `
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const args = process.argv.slice(2);
if (args[0] === 'login' && args[1] === 'status') {
  console.log(process.env.STUB_LOGIN || 'Logged in using ChatGPT');
  process.exit(0);
}
if (process.env.STUB_CALLS_FILE) fs.appendFileSync(process.env.STUB_CALLS_FILE, JSON.stringify({ pid: process.pid, args: args.slice(0, 4) }) + '\\n');
const dirIndex = args.indexOf('-C');
const shot = args.find(arg => arg.startsWith('--screenshot='));
const target = shot ? shot.slice('--screenshot='.length) : path.join(args[dirIndex + 1], 'out.png');
const png = (w, h) => {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(zlib.crc32(body) >>> 0);
    return Buffer.concat([len, body, crc]);
  };
  const header = Buffer.alloc(13); header.writeUInt32BE(w, 0); header.writeUInt32BE(h, 4); header[8] = 8; header[9] = 6;
  const row = Buffer.alloc(1 + w * 4, 200); row[0] = 0;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(Buffer.concat(Array.from({ length: h }, () => row)))), chunk('IEND', Buffer.alloc(0))]);
};
setTimeout(() => {
  if (process.env.STUB_NO_OUTPUT !== '1') fs.writeFileSync(target, png(32, 32));
  process.exit(0);
}, Number(process.env.STUB_DELAY_MS || 50));
`;

/**
 * @param {string} dir
 * @param {string} name
 * @returns {string} the executable stub
 */
export function writeStubCli(dir, name) {
  let file = path.join(dir, name);
  fs.writeFileSync(file, `#!${process.execPath}\n${STUB_IMAGE_CLI}`);
  fs.chmodSync(file, 0o755);
  return file;
}

/**
 * The raw `agentPortal.capabilities` of the fixtures.
 * @param {{imageCli: string, browserCli: string}} binaries
 * @returns {Record<string, any>}
 */
export function rawPolicy({ imageCli, browserCli, stubBaseUrl = NO_STUB_BASE_URL }) {
  return {
    costCeiling: 'subscription',
    credentials: {
      openrouter: 'keychain:agent-pool.media.openrouter',
    },
    resources: {
      'codex-image-luna': {
        capabilities: [
          'image.generate',
          'image.edit',
        ],
        kind: 'cli',
        adapter: 'codex-image-cli',
        provider: 'codex',
        model: 'gpt-6-luna',
        cost: 'subscription',
        auth: {
          mode: 'subscription',
        },
        limits: {
          concurrency: 2,
          timeoutS: 60,
        },
        options: {
          binary: imageCli,
        },
      },
      'mock-image-b': {
        capabilities: [
          'image.generate',
          'image.edit',
        ],
        kind: 'mock',
        adapter: 'mock',
        model: 'mock-b',
        cost: 'free',
        limits: {
          concurrency: 2,
        },
      },
      'openrouter-tts': {
        capabilities: [
          'speech.synthesize',
        ],
        kind: 'api',
        adapter: 'openrouter-speech',
        provider: 'openrouter',
        model: 'google/gemini-2.5-pro-tts',
        cost: 'paid',
        credential: 'openrouter',
        options: {
          baseUrl: stubBaseUrl,
        },
      },
      'openrouter-asr': {
        capabilities: [
          'speech.transcribe',
        ],
        kind: 'api',
        adapter: 'openrouter-speech',
        provider: 'openrouter',
        model: 'elevenlabs/scribe-v2',
        cost: 'paid',
        credential: 'openrouter',
        options: {
          baseUrl: stubBaseUrl,
        },
      },
      'mock-tts': {
        capabilities: [
          'speech.synthesize',
        ],
        kind: 'mock',
        adapter: 'mock',
        model: 'mock-voice',
        cost: 'free',
      },
      'mock-asr': {
        capabilities: [
          'speech.transcribe',
        ],
        kind: 'mock',
        adapter: 'mock',
        model: 'mock-asr',
        cost: 'free',
      },
      'claude-vision': {
        capabilities: [
          'vision.analyze',
        ],
        kind: 'agent',
        adapter: 'agent-vision',
        provider: 'claude',
        model: 'claude-sonnet-5-5',
        cost: 'subscription',
      },
      'png-inspect': {
        capabilities: [
          'image.inspect',
        ],
        kind: 'local',
        adapter: 'png-inspect',
        cost: 'free',
      },
      'headless-browser': {
        capabilities: [
          'browser.capture',
        ],
        kind: 'cli',
        adapter: 'browser-capture',
        cost: 'free',
        operationProfile: 'browser',
        options: {
          binary: browserCli,
        },
      },
    },
    global: {
      'vision.analyze': {
        resource: 'claude-vision',
      },
      'image.generate': {
        resource: 'codex-image-luna',
      },
      'image.edit': {
        resource: 'codex-image-luna',
      },
    },
    projects: {
      robla: {
        'speech.synthesize': {
          resource: 'mock-tts',
        },
        'speech.transcribe': {
          resource: 'mock-asr',
        },
      },
    },
    workflows: {
      'robla-avatar': {
        steps: {
          's5-mouth-frames': {
            'image.edit': {
              pin: 'codex-image-luna@gpt-6-luna',
            },
          },
        },
      },
    },
  };
}

/**
 * A fresh fixture: temporary directory, stub CLIs, ledger with injected metrics, artifact store, policy.
 * @param {{mutate?: (raw: Record<string, any>) => void, stubBaseUrl?: string}} [options]
 */
export function capabilityFixture({ mutate, stubBaseUrl } = {}) {
  let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'capabilities-'));
  let imageCli = writeStubCli(dir, 'stub-image-cli');
  let browserCli = writeStubCli(dir, 'stub-browser-cli');
  let raw = rawPolicy({
    imageCli,
    browserCli,
    stubBaseUrl,
  });
  mutate?.(raw);
  let hostPolicy = resolveHostResourcesPolicy({
    rampMs: 0,
    heartbeatMs: 500,
  });
  let ledgerDir = path.join(dir, 'ledger');
  let operations = new OperationLedger({
    ledger: new SlotLedger({ dir: ledgerDir }),
    readSignals: () => SIGNALS,
    readPolicy: () => hostPolicy,
  });
  return {
    dir,
    raw,
    policy: resolveCapabilityPolicy(raw),
    operations,
    artifacts: artifactStore(path.join(dir, 'artifacts')),
    imageCli,
    browserCli,
    cleanup: () => fs.rmSync(dir, {
      recursive: true,
      force: true,
    }),
  };
}

export const FAKE_SECRET = 'stub-credential-value-0000';
export const AUTHORIZATION = {
  approvedBy: 'owner',
  approvedAt: '2026-12-14T00:00:00Z',
  maxUsdPerDay: 0.05,
  maxUsdPerRequest: 0.02,
};

export function deps(ctx, extra = {}) {
  return {
    policy: ctx.policy,
    operations: ctx.operations,
    artifacts: ctx.artifacts,
    recheckMs: 100,
    ...extra,
  };
}

export function importPng(ctx, name, width = 48, height = 48) {
  let file = path.join(ctx.dir, name);
  fs.writeFileSync(file, solidPng(width, height, [
    10,
    120,
    200,
    255,
  ]));
  return ctx.artifacts.put(file);
}

export function withPolicy(ctx, mutate) {
  mutate(ctx.raw);
  ctx.policy = resolveCapabilityPolicy(ctx.raw);
}

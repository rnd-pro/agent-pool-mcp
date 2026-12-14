/**
 * Mock resource: deterministic outputs for every built-in media capability, no process, no network. The
 * bytes depend on the capability, the resource and the input, so equal requests give equal artifacts.
 * Options: `delayMs` (execution time, cancellable), `transientFailures` (the first N attempts of this
 * process fail as transient), `color` ([r, g, b, a]).
 *
 * @module agent-pool/capabilities/adapters/mock
 */
import fs from 'node:fs';
import path from 'node:path';

import { sha256Of } from '../contract.js';
import { solidPng } from '../png.js';

const attempts = new Map();

/**
 * @param {number} ms
 * @param {AbortSignal} signal
 * @returns {Promise<void>}
 */
export function abortableDelay(ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason ?? new Error('aborted'));
      return;
    }
    let timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    let onAbort = () => {
      clearTimeout(timer);
      reject(signal.reason ?? new Error('aborted'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function silentWav(seconds) {
  let rate = 8000;
  let samples = Math.max(1, Math.round(seconds * rate));
  let header = Buffer.alloc(44);
  header.write('RIFF', 0, 'ascii');
  header.writeUInt32LE(36 + samples * 2, 4);
  header.write('WAVEfmt ', 8, 'ascii');
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write('data', 36, 'ascii');
  header.writeUInt32LE(samples * 2, 40);
  return Buffer.concat([
    header,
    Buffer.alloc(samples * 2),
  ]);
}

/**
 * @param {string} digest
 * @param {unknown} configured
 * @returns {[number, number, number, number]}
 */
function colorOf(digest, configured) {
  if (Array.isArray(configured) && configured.length === 4) return /** @type {[number, number, number, number]} */ (configured.map(Number));
  return [
    parseInt(digest.slice(0, 2), 16),
    parseInt(digest.slice(2, 4), 16),
    parseInt(digest.slice(4, 6), 16),
    255,
  ];
}

const OUTPUTS = {
  image: (ctx, digest) => ({
    name: 'out.png',
    bytes: solidPng(ctx.input.size?.width ?? 64, ctx.input.size?.height ?? 64, colorOf(digest, ctx.resource.options.color)),
  }),
  'speech.synthesize': ctx => ({
    name: 'out.wav',
    bytes: silentWav(Math.min(30, ctx.input.text.split(/\s+/).length * 0.3)),
  }),
  'speech.transcribe': ctx => ({
    name: 'out.json',
    bytes: Buffer.from(JSON.stringify({
      format: 'mock-transcript/v1',
      language: ctx.input.language ?? 'en',
      words: [
        {
          text: 'mock',
          start: 0,
          end: 0.4,
        },
      ],
    })),
  }),
  'vision.analyze': (ctx, digest) => ({
    name: 'out.json',
    bytes: Buffer.from(JSON.stringify({
      format: 'mock-analysis/v1',
      question: sha256Of(ctx.input.question).slice(0, 12),
      verdict: digest.slice(0, 1) < '8' ? 'pass' : 'review',
    })),
  }),
};

/** @type {import('./index.js').CapabilityAdapter} */
export const mockAdapter = {
  mode: 'inline',
  availability: () => ({
    available: true,
  }),
  async run(ctx) {
    let digest = sha256Of({
      capability: ctx.capability,
      resource: ctx.resource.id,
      input: ctx.input,
    });
    let count = (attempts.get(ctx.invocationId) ?? 0) + 1;
    attempts.set(ctx.invocationId, count);
    if (Number(ctx.resource.options.delayMs) > 0) await abortableDelay(Number(ctx.resource.options.delayMs), ctx.signal);
    if (count <= Number(ctx.resource.options.transientFailures ?? 0)) {
      let error = /** @type {Error & {transient?: boolean}} */ (new Error('mock transient failure'));
      error.transient = true;
      throw error;
    }
    let family = ctx.capability.startsWith('image.') || ctx.capability === 'browser.capture' ? 'image' : ctx.capability;
    let make = OUTPUTS[family];
    if (!make) throw new Error(`The mock resource has no output for ${ctx.capability}.`);
    let { name, bytes } = make(ctx, digest);
    let file = path.join(ctx.workDir, name);
    fs.writeFileSync(file, bytes);
    return {
      files: [
        {
          path: file,
        },
      ],
    };
  },
};

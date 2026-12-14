/**
 * Speech synthesis and transcription over an OpenRouter-style HTTP API (`/audio/speech`,
 * `/audio/transcriptions`). Paid resource, stub-only in this release: the adapter and its availability
 * check refuse every base URL that is not a loopback address, so only a local stub endpoint is ever
 * reached; a remote call needs a later release and an owner authorization. One request per dispatch, no
 * retry (policy forces retries 0 for paid resources). The credential comes from the secret store by
 * reference at dispatch and is sent only in the Authorization header.
 *
 * @module agent-pool/capabilities/adapters/openrouter-speech
 */
import fs from 'node:fs';
import path from 'node:path';

const LOOPBACK_HOSTS = Object.freeze([
  '127.0.0.1',
  'localhost',
  '[::1]',
]);

/**
 * @param {string} url
 * @returns {boolean}
 */
export function isLoopbackUrl(url) {
  try {
    let parsed = new URL(url);
    return parsed.protocol === 'http:' && LOOPBACK_HOSTS.includes(parsed.hostname);
  } catch {
    return false;
  }
}

function baseUrlOf(resource) {
  return String(resource.options.baseUrl ?? 'https://openrouter.ai/api/v1').replace(/\/+$/, '');
}

async function post(url, body, credential, signal) {
  let response = await fetch(url, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${credential}`,
    },
    body: JSON.stringify(body),
    signal,
  });
  if (!response.ok) throw new Error(`The speech endpoint answered HTTP ${response.status}.`);
  return response;
}

/** @type {import('./index.js').CapabilityAdapter} */
export const openrouterSpeechAdapter = {
  mode: 'inline',
  availability(resource) {
    if (!isLoopbackUrl(baseUrlOf(resource))) {
      return {
        available: false,
        reason: 'stub_only',
      };
    }
    if (!resource.credential) {
      return {
        available: false,
        reason: 'credential_reference_missing',
      };
    }
    return {
      available: true,
      detail: 'local stub endpoint',
    };
  },
  async run(ctx) {
    let baseUrl = baseUrlOf(ctx.resource);
    if (!isLoopbackUrl(baseUrl)) throw new Error('Speech resources are stub-only in this release; a remote endpoint is refused.');
    let credential = await ctx.credential();
    if (ctx.capability === 'speech.synthesize') {
      let response = await post(`${baseUrl}/audio/speech`, {
        model: ctx.resource.model,
        input: ctx.input.text,
        voice: ctx.input.voice ?? ctx.resource.options.voice ?? null,
        response_format: 'wav',
      }, credential, ctx.signal);
      let file = path.join(ctx.workDir, 'speech.wav');
      fs.writeFileSync(file, Buffer.from(await response.arrayBuffer()));
      return {
        files: [
          {
            path: file,
            mime: 'audio/wav',
          },
        ],
      };
    }
    let audio = fs.readFileSync(ctx.artifactPath(ctx.input.audio));
    let response = await post(`${baseUrl}/audio/transcriptions`, {
      model: ctx.resource.model,
      file: audio.toString('base64'),
      language: ctx.input.language ?? null,
      timestamp_granularities: [
        'word',
      ],
    }, credential, ctx.signal);
    let file = path.join(ctx.workDir, 'transcript.json');
    fs.writeFileSync(file, Buffer.from(await response.arrayBuffer()));
    return {
      files: [
        {
          path: file,
          mime: 'application/json',
        },
      ],
    };
  },
};

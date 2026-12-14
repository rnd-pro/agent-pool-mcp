/**
 * Image generation and editing through the Codex CLI's built-in image tool (`codex exec -m <model>`), as
 * a capability resource only: the Codex agent provider stays disabled in the agent provider policy. The
 * call runs under an operation lease like any host command, in the invocation's work directory, with no
 * shell; the image is accepted only when `out.png` exists after a clean exit. The prompt wrapper keeps the
 * worker to one image; the domain prompt is the step's input.
 *
 * Availability (no generation): the binary is found and, for `auth.mode: subscription`, `codex login status`
 * reports a ChatGPT login, not an API key.
 *
 * @module agent-pool/capabilities/adapters/codex-image-cli
 */
import path from 'node:path';

import { findBinary, runProbe } from './probe.js';

export const OUTPUT_FILE = 'out.png';

const WORKER_RULES = [
  'You are the image worker of this dispatch. Generate directly with your built-in image tool.',
  'Call the image tool exactly once and make exactly one image; no variants, retries or alternatives.',
  `Save that one image as \`${OUTPUT_FILE}\` in the current folder. Do not edit or create any other file.`,
];

/**
 * @param {import('./index.js').AdapterContext} ctx
 * @returns {string}
 */
export function imagePrompt(ctx) {
  let input = ctx.input;
  let lines = [
    ...WORKER_RULES,
    '',
  ];
  if (ctx.capability === 'image.edit') {
    lines.push('Edit the first attached image (the source); keep everything the instruction does not change.');
    lines.push(input.instruction);
  } else {
    if (input.references?.length) lines.push('The attached images are style references only.');
    lines.push(input.prompt);
  }
  if (input.size) lines.push(`Canvas ${input.size.width}x${input.size.height}.`);
  if (input.background) lines.push(input.background === 'transparent' ? 'Transparent background (alpha).' : 'Opaque background.');
  return lines.join('\n');
}

/** @type {import('./index.js').CapabilityAdapter} */
export const codexImageCliAdapter = {
  mode: 'process',
  externalCli: true,
  async availability(resource, { exec = runProbe } = {}) {
    let binary = findBinary(String(resource.options.binary ?? 'codex'));
    if (!binary) {
      return {
        available: false,
        reason: 'binary_missing',
      };
    }
    if (!resource.model) {
      return {
        available: false,
        reason: 'model_missing',
      };
    }
    if (resource.auth?.mode !== 'subscription') {
      return {
        available: true,
        detail: 'login mode not checked',
      };
    }
    let status = await exec(binary, [
      'login',
      'status',
    ]);
    if (/api key/i.test(status.output)) {
      return {
        available: false,
        reason: 'auth_not_subscription',
      };
    }
    if (/chatgpt/i.test(status.output)) {
      return {
        available: true,
        detail: 'subscription login',
      };
    }
    return {
      available: false,
      reason: 'auth_unknown',
    };
  },
  command(ctx) {
    let binary = findBinary(String(ctx.resource.options.binary ?? 'codex')) ?? String(ctx.resource.options.binary ?? 'codex');
    let images = [
      ...(ctx.input.source ? [ctx.input.source] : []),
      ...(ctx.input.references ?? []),
    ].map(ref => ctx.artifactPath(ref));
    return {
      argv: [
        binary,
        'exec',
        '-m',
        ctx.resource.model,
        '-C',
        ctx.workDir,
        '--skip-git-repo-check',
        '--sandbox',
        'workspace-write',
        ...images.flatMap(file => [
          '-i',
          file,
        ]),
        '-o',
        path.join(ctx.workDir, 'last-message.txt'),
        imagePrompt(ctx),
      ],
      outputs: [
        {
          path: path.join(ctx.workDir, OUTPUT_FILE),
          mime: 'image/png',
        },
      ],
    };
  },
};

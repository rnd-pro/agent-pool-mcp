/**
 * Page capture with a headless Chromium-family browser as a host operation: muted, with a temporary
 * profile inside the invocation's work directory and no system keychain prompt. The resource's operation
 * profile (`browser`) holds the shared-browser exclusive key, so one capture runs at a time per host.
 *
 * @module agent-pool/capabilities/adapters/browser-capture
 */
import path from 'node:path';

import { findBinary } from './probe.js';

const OUTPUT_FILE = 'capture.png';

/** @type {import('./index.js').CapabilityAdapter} */
export const browserCaptureAdapter = {
  mode: 'process',
  async availability(resource) {
    let binary = findBinary(String(resource.options.binary ?? 'chromium'));
    return binary ? {
      available: true,
    } : {
      available: false,
      reason: 'binary_missing',
    };
  },
  command(ctx) {
    let binary = findBinary(String(ctx.resource.options.binary ?? 'chromium')) ?? String(ctx.resource.options.binary);
    let width = ctx.input.viewport?.width ?? 1440;
    let height = ctx.input.viewport?.height ?? 900;
    return {
      argv: [
        binary,
        '--headless=new',
        '--mute-audio',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--use-mock-keychain',
        '--password-store=basic',
        '--hide-scrollbars',
        `--user-data-dir=${path.join(ctx.workDir, 'profile')}`,
        `--window-size=${width},${height}`,
        `--screenshot=${path.join(ctx.workDir, OUTPUT_FILE)}`,
        ctx.input.url,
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

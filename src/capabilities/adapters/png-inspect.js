/**
 * Programmatic step without a model: header facts and the digest of an image artifact, written as a JSON
 * report artifact. A workflow uses it to check generated images (size, alpha) before a model looks.
 *
 * @module agent-pool/capabilities/adapters/png-inspect
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { inspectPng } from '../png.js';

/** @type {import('./index.js').CapabilityAdapter} */
export const pngInspectAdapter = {
  mode: 'inline',
  availability: () => ({
    available: true,
  }),
  async run(ctx) {
    let source = ctx.artifactPath(ctx.input.image);
    let bytes = fs.readFileSync(source);
    let facts = inspectPng(bytes);
    if (!facts) throw new Error('The artifact is not a PNG image.');
    let report = {
      format: 'image-inspection/v1',
      image: ctx.input.image,
      sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
      bytes: bytes.length,
      ...facts,
    };
    let file = path.join(ctx.workDir, 'inspection.json');
    fs.writeFileSync(file, `${JSON.stringify(report, null, 2)}\n`);
    return {
      files: [
        {
          path: file,
        },
      ],
      result: report,
    };
  },
};

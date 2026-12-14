/**
 * Adapter of the Clay Forest soundscape extension: a process adapter, so each render runs as its own child
 * under an operation lease (queue and execution clocks, cancellation, cleanup of its process group). The
 * child is render.js of this folder; it writes a WAV file and a cue sheet into the invocation's work folder.
 * Nothing is played and nothing leaves the machine.
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const RENDERER = path.join(path.dirname(fileURLToPath(import.meta.url)), 'render.js');

export default {
  mode: 'process',
  availability: () => (fs.existsSync(RENDERER) ? {
    available: true,
  } : {
    available: false,
    reason: 'renderer_missing',
  }),
  command(ctx) {
    let spec = path.join(ctx.workDir, 'spec.json');
    fs.writeFileSync(spec, JSON.stringify(ctx.input));
    return {
      argv: [
        process.execPath,
        RENDERER,
        spec,
        ctx.workDir,
      ],
      outputs: [
        {
          path: path.join(ctx.workDir, 'soundscape.wav'),
          mime: 'audio/wav',
        },
        {
          path: path.join(ctx.workDir, 'cues.json'),
          mime: 'application/json',
        },
      ],
    };
  },
};

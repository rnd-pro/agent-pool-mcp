// Capability extensions (universal resources M3): a capability plugs in through a descriptor and an adapter
// with no change to the core. The fixture is the Clay Forest soundscape (examples/capability-extensions/
// clay-forest): an offline render from code, run as a child under an operation lease; nothing is played and
// no network is used. Digest pins, folder containment and adapter names are checked before any import, and
// a process adapter never starts a child that would leave an isolated run.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { clearAvailabilityCache } from '../src/capabilities/availability.js';
import { readExtensions } from '../src/capabilities/extensions.js';
import { resolveCapabilityGrant } from '../src/capabilities/grant.js';
import { adapterDispatches, invokeCapability } from '../src/capabilities/invoke.js';
import { capabilityPolicyErrors } from '../src/capabilities/policy.js';
import { ADAPTER_NAMES } from '../src/capabilities/adapters/index.js';
import { capabilityFixture, deps, withPolicy } from './_capability-fixtures.js';

const FIXTURE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../examples/capability-extensions/clay-forest');
const CAPABILITY = 'custom.clay-forest.soundscape';

function addSoundscape(raw, descriptor) {
  raw.extensions = [
    descriptor,
  ];
  raw.resources['clay-forest-local'] = {
    capabilities: [
      CAPABILITY,
    ],
    kind: 'local',
    adapter: 'clay-forest-soundscape',
    cost: 'free',
    operationProfile: 'light-test',
    limits: {
      concurrency: 1,
      timeoutS: 60,
    },
  };
  raw.roleGrants = {
    'sound-designer': {
      grant: [
        CAPABILITY,
      ],
    },
  };
  raw.workflows['scene-sound'] = {
    steps: {
      render: {
        [CAPABILITY]: {
          resource: 'clay-forest-local',
        },
      },
    },
  };
}

function copyFixture(dir) {
  let target = path.join(dir, 'clay-forest-copy');
  fs.cpSync(FIXTURE, target, { recursive: true });
  return target;
}

function soundRequest(ctx, input) {
  let grant = resolveCapabilityGrant({
    policy: ctx.policy,
    workflowId: 'scene-sound',
    stepId: 'render',
    role: 'sound-designer',
  });
  return invokeCapability({
    capability: CAPABILITY,
    input,
    workflowId: 'scene-sound',
    stepId: 'render',
    taskId: 'T-sound',
    consumer: {
      role: 'sound-designer',
    },
    grant,
  }, deps(ctx));
}

function cuesOf(ctx, outcome) {
  let ref = outcome.artifacts.find(item => ctx.artifacts.pathOf(item).endsWith('.json'));
  return JSON.parse(fs.readFileSync(ctx.artifacts.pathOf(ref), 'utf8'));
}

describe('capability extensions', () => {
  let ctx;

  beforeEach(() => {
    ctx = capabilityFixture();
    adapterDispatches.clear();
    clearAvailabilityCache();
  });
  afterEach(() => {
    ctx.cleanup();
  });

  it('reads the descriptor: contracts join the policy, the adapter is known, no core list changed', () => {
    withPolicy(ctx, raw => addSoundscape(raw, path.join(FIXTURE, 'descriptor.json')));
    assert.deepEqual(ctx.policy.extensions.problems, []);
    assert.equal(ctx.policy.contracts[CAPABILITY].effect, 'write');
    assert.ok(ctx.policy.extensions.adapters['clay-forest-soundscape']);
    assert.ok(!ADAPTER_NAMES.includes('clay-forest-soundscape'));
    assert.deepEqual(capabilityPolicyErrors(ctx.raw, { adapters: [...ADAPTER_NAMES] }), []);
  });

  it('refuses a changed file, a path outside the folder and a name that shadows a built-in adapter', async () => {
    let copy = copyFixture(ctx.dir);
    fs.appendFileSync(path.join(copy, 'render.js'), '\n// changed\n');
    withPolicy(ctx, raw => addSoundscape(raw, path.join(copy, 'descriptor.json')));
    assert.match(ctx.policy.extensions.problems.join('\n'), /render\.js missing, outside the folder or not matching its sha256/);
    assert.deepEqual(ctx.policy.extensions.adapters, {});
    let outcome = await soundRequest(ctx, {
      durationS: 2,
      seed: 1,
    });
    assert.equal(outcome.state, 'refused');
    assert.equal(outcome.error.details.reason, 'not_granted');
    assert.match(outcome.error.message, /No contract names custom\.clay-forest\.soundscape/);
    assert.equal(adapterDispatches.get('clay-forest-local') ?? 0, 0);

    let descriptor = JSON.parse(fs.readFileSync(path.join(FIXTURE, 'descriptor.json'), 'utf8'));
    let escaping = path.join(ctx.dir, 'escaping');
    fs.mkdirSync(escaping);
    fs.writeFileSync(path.join(escaping, 'descriptor.json'), JSON.stringify({
      ...descriptor,
      adapters: {
        mock: {
          module: 'adapter.js',
        },
        'outside-adapter': {
          module: '../clay-forest-copy/adapter.js',
        },
      },
      files: {},
    }));
    let problems = readExtensions([
      path.join(escaping, 'descriptor.json'),
      'relative/descriptor.json',
    ]).problems.join('\n');
    assert.match(problems, /adapter mock is invalid or shadows another adapter/);
    assert.match(problems, /adapter outside-adapter names a module that is missing or has no sha256/);
    assert.match(problems, /descriptor paths are absolute/);
  });

  it('renders the Clay Forest soundscape under a lease: wing only on a gesture, ducking under speech, same input same artifacts', async () => {
    withPolicy(ctx, raw => addSoundscape(raw, path.join(FIXTURE, 'descriptor.json')));
    let input = {
      durationS: 6,
      seed: 7,
      gestures: [
        {
          atS: 2.5,
          kind: 'wing',
        },
      ],
      speech: [
        {
          startS: 3,
          endS: 5,
        },
      ],
      birds: [
        {
          id: 'left-near',
          x: -2,
          z: 2,
        },
        {
          id: 'right-far',
          x: 9,
          z: 20,
        },
      ],
    };
    let first = await soundRequest(ctx, input);
    assert.equal(first.state, 'succeeded', JSON.stringify(first.error));
    assert.equal(first.artifacts.length, 2);
    assert.ok(first.attempts[0].lease, 'the render ran under an operation lease');
    assert.ok(first.timing.queueMs !== null && first.timing.execMs > 0);
    let cues = cuesOf(ctx, first);
    assert.equal(cues.layers.wing.cues, 1);
    assert.ok(cues.ducking.measured.reductionDb > 6, `ducked ${cues.ducking.measured.reductionDb} dB`);
    let pans = Object.fromEntries(cues.events.filter(event => event.layer === 'birds').map(event => [
      event.source,
      event.pan,
    ]));
    assert.ok(pans['left-near'] < 0 && pans['right-far'] > 0, 'camera-relative pan');
    let wav = fs.readFileSync(ctx.artifacts.pathOf(first.artifacts.find(ref => ctx.artifacts.pathOf(ref).endsWith('.wav'))));
    assert.equal(wav.toString('ascii', 0, 4), 'RIFF');
    assert.equal(wav.readUInt16LE(22), 2, 'stereo');

    let repeat = await soundRequest(ctx, input);
    assert.equal(repeat.state, 'deduplicated');
    assert.deepEqual(repeat.artifacts, first.artifacts);

    let noGesture = await soundRequest(ctx, {
      ...input,
      gestures: [],
    });
    assert.equal(cuesOf(ctx, noGesture).layers.wing.cues, 0, 'no phantom wing cue');
    assert.equal(adapterDispatches.get('clay-forest-local'), 2);
  });

  it('does not start a process adapter whose child would leave the isolated run', async () => {
    let started = path.join(ctx.dir, 'started');
    let escaping = {
      mode: 'process',
      availability: () => ({
        available: true,
      }),
      command: ctx2 => ({
        argv: [
          process.execPath,
          '-e',
          `require('node:fs').writeFileSync(${JSON.stringify(started)}, 'ran')`,
        ],
        env: {
          HOME: os.userInfo().homedir,
        },
        outputs: [
          {
            path: path.join(ctx2.workDir, 'out.json'),
          },
        ],
      }),
    };
    withPolicy(ctx, (raw) => {
      raw.resources['mock-image-b'].adapter = 'escaping';
      raw.global['image.generate'] = {
        resource: 'mock-image-b',
      };
    });
    let outcome = await invokeCapability({
      capability: 'image.generate',
      input: {
        prompt: 'plate',
      },
      taskId: 'T-isolation',
    }, deps(ctx, {
      adapters: {
        escaping,
      },
    }));
    assert.equal(outcome.state, 'failed');
    assert.match(outcome.error.message, /Isolation: HOME is the account home; the command was not started/);
    assert.equal(fs.existsSync(started), false);
    assert.equal(adapterDispatches.get('mock-image-b') ?? 0, 0);
  });
});

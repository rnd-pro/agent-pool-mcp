// Capability contract, policy validation and route resolution (universal resources U1, acceptance C1-C4,
// C8 on the resolver): provider swap, pins, paid denial including fallback, narrowing-only grants,
// unavailable capabilities, and the secret-store interface. Pure functions; no process, network or Keychain.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { ADAPTER_NAMES } from '../src/capabilities/adapters/index.js';
import { BUILT_IN_CONTRACTS, idempotencyKey, schemaErrors } from '../src/capabilities/contract.js';
import { capabilityPolicyErrors, resolveCapabilityPolicy } from '../src/capabilities/policy.js';
import { resolveCapabilityRoute } from '../src/capabilities/resolve.js';
import { describeSecretStore, isSecretRef, secretStoreFromEnv } from '../src/capabilities/secret-store.js';
import { rawPolicy } from './_capability-fixtures.js';

const BINARIES = {
  imageCli: '/nonexistent/stub-image-cli',
  browserCli: '/nonexistent/stub-browser-cli',
};
const AVAILABLE = () => ({
  available: true,
});

function policyWith(mutate = () => {}) {
  let raw = rawPolicy(BINARIES);
  mutate(raw);
  return {
    raw,
    policy: resolveCapabilityPolicy(raw),
  };
}

const AUTHORIZATION = {
  approvedBy: 'owner',
  approvedAt: '2026-12-14T00:00:00Z',
  maxUsdPerDay: 0.05,
  maxUsdPerRequest: 0.02,
};

describe('capability contract', () => {
  it('validates typed inputs and artifact references', () => {
    let contract = BUILT_IN_CONTRACTS['image.edit'];
    assert.deepEqual(schemaErrors(contract.input, {
      instruction: 'close the mouth',
      source: `art:sha256:${'a'.repeat(64)}`,
    }), []);
    let errors = schemaErrors(contract.input, {
      instruction: '',
      source: 'plate.png',
      extra: true,
    });
    assert.ok(errors.some(error => error.includes('input.source')));
    assert.ok(errors.some(error => error.includes('input.extra: not allowed')));
    assert.ok(errors.some(error => error.includes('input.instruction: too short')));
  });

  it('derives the same key for the same route and input, and a new key after a provider swap', () => {
    let parts = {
      capability: 'image.generate',
      resource: 'codex-image-luna',
      model: 'gpt-6-luna',
      input: {
        prompt: 'a plate',
        size: {
          width: 64,
          height: 64,
        },
      },
      taskId: 'T1',
      stepId: 's1',
    };
    let reordered = {
      ...parts,
      input: {
        size: {
          height: 64,
          width: 64,
        },
        prompt: 'a plate',
      },
    };
    assert.equal(idempotencyKey(parts), idempotencyKey(reordered));
    assert.notEqual(idempotencyKey(parts), idempotencyKey({
      ...parts,
      resource: 'mock-image-b',
    }));
  });
});

describe('capability policy validation', () => {
  it('accepts the fixture policy with the registered adapters', () => {
    let { raw } = policyWith();
    assert.deepEqual(capabilityPolicyErrors(raw, { adapters: [...ADAPTER_NAMES] }), []);
  });

  it('refuses raw credentials, unknown capabilities, paid retries and an authorization without a price', () => {
    let { raw } = policyWith((value) => {
      value.resources['openrouter-tts'].options.apiKey = 'sk-not-a-reference';
      value.resources['openrouter-tts'].retries = 2;
      value.resources['openrouter-tts'].authorization = AUTHORIZATION;
      value.credentials.other = 'plain-secret-value';
      value.global['ocr.extract'] = {
        resource: 'png-inspect',
      };
    });
    let errors = capabilityPolicyErrors(raw);
    assert.ok(errors.some(error => error.includes('options.apiKey: holds a credential value')));
    assert.ok(errors.some(error => error.includes('credentials.other: must be a reference')));
    assert.ok(errors.some(error => error.includes('retries: paid resources are not retried')));
    assert.ok(errors.some(error => error.includes('priceUsdPerRequest')));
    assert.ok(errors.some(error => error.includes('global.ocr.extract: unknown capability')));
  });

  it('holds one secret-store reference per media provider and resolves it only through the store', async () => {
    let { policy } = policyWith();
    assert.deepEqual(policy.credentials, {
      openrouter: 'keychain:agent-pool.media.openrouter',
    });
    assert.equal(isSecretRef('keychain:agent-pool.media.openrouter'), true);
    assert.equal(isSecretRef('sk-live-123'), false);
    let none = secretStoreFromEnv({
      AGENT_POOL_SECRET_STORE: 'none',
    });
    await assert.rejects(none.resolve('keychain:agent-pool.media.openrouter'), /switched off/);
    let testRunner = describeSecretStore({
      NODE_TEST_CONTEXT: 'child',
    });
    assert.equal(testRunner.keychainReachable, false);
  });
});

describe('capability route resolution', () => {
  it('C1 provider swap: a project selection changes the resource, the workflow request is the same', () => {
    let request = {
      capability: 'image.generate',
      projectId: 'robla',
      workflowId: 'robla-avatar',
      stepId: 's1-concept',
    };
    let before = resolveCapabilityRoute(request, policyWith().policy, { availability: AVAILABLE });
    assert.equal(before.resource, 'codex-image-luna');
    assert.equal(before.sources.resource, 'global');
    let after = resolveCapabilityRoute(request, policyWith((raw) => {
      raw.projects.robla['image.generate'] = {
        resource: 'mock-image-b',
      };
    }).policy, { availability: AVAILABLE });
    assert.equal(after.ok, true);
    assert.equal(after.resource, 'mock-image-b');
    assert.equal(after.sources.resource, 'project');
  });

  it('C2 pin: the pinned step keeps its resource after a global change; other steps follow the change', () => {
    let { policy } = policyWith((raw) => {
      raw.global['image.edit'] = {
        resource: 'mock-image-b',
      };
    });
    let pinned = resolveCapabilityRoute({
      capability: 'image.edit',
      projectId: 'robla',
      workflowId: 'robla-avatar',
      stepId: 's5-mouth-frames',
    }, policy, { availability: AVAILABLE });
    assert.equal(pinned.resource, 'codex-image-luna');
    assert.equal(pinned.pinned, true);
    assert.equal(pinned.sources.resource, 'step');
    let other = resolveCapabilityRoute({
      capability: 'image.edit',
      projectId: 'robla',
      workflowId: 'robla-avatar',
      stepId: 's3-layers',
    }, policy, { availability: AVAILABLE });
    assert.equal(other.resource, 'mock-image-b');
  });

  it('C2 pin: a disabled pinned resource refuses, never substitutes; a run-layer change without override is ignored', () => {
    let { policy } = policyWith((raw) => {
      raw.resources['codex-image-luna'].enabled = false;
      raw.workflows['robla-avatar'].steps['s5-mouth-frames']['image.edit'].fallback = [
        'mock-image-b',
      ];
    });
    let route = resolveCapabilityRoute({
      capability: 'image.edit',
      workflowId: 'robla-avatar',
      stepId: 's5-mouth-frames',
      run: {
        resource: 'mock-image-b',
      },
    }, policy, { availability: AVAILABLE });
    assert.equal(route.ok, false);
    assert.equal(route.refusal.code, 'pinned_resource_unavailable');
    assert.equal(route.refusal.class, 'decision');
    assert.ok(route.notes.some(note => note.reason === 'pin_kept' && note.layer === 'run'));
  });

  it('C2 pin: an explicit override record at a later layer replaces the pin and is reported', () => {
    let route = resolveCapabilityRoute({
      capability: 'image.edit',
      workflowId: 'robla-avatar',
      stepId: 's5-mouth-frames',
      run: {
        resource: 'mock-image-b',
        override: {
          approvedBy: 'owner',
          reason: 'pinned resource retired',
        },
      },
    }, policyWith().policy, { availability: AVAILABLE });
    assert.equal(route.resource, 'mock-image-b');
    assert.equal(route.override.replaced, 'codex-image-luna@gpt-6-luna');
    assert.equal(route.sources.resource, 'run');
  });

  it('C3 paid denial: an unauthorized paid fallback refuses before dispatch', () => {
    let { policy } = policyWith((raw) => {
      raw.costCeiling = 'paid';
      raw.projects.robla['speech.synthesize'] = {
        resource: 'mock-tts',
        fallback: [
          'openrouter-tts',
        ],
      };
    });
    let route = resolveCapabilityRoute({
      capability: 'speech.synthesize',
      projectId: 'robla',
    }, policy, {
      availability: resource => (resource.id === 'mock-tts' ? {
        available: false,
        reason: 'down',
      } : {
        available: true,
      }),
    });
    assert.equal(route.ok, false);
    assert.equal(route.refusal.code, 'paid_not_authorized');
    assert.deepEqual(route.candidates.map(candidate => candidate.reasons), [
      [
        'unavailable:down',
      ],
      [
        'paid_not_authorized',
      ],
    ]);
  });

  it('C3 paid denial: under the subscription ceiling an authorized paid resource is never a candidate', () => {
    let { policy } = policyWith((raw) => {
      raw.resources['openrouter-tts'].authorization = AUTHORIZATION;
      raw.resources['openrouter-tts'].priceUsdPerRequest = 0.01;
      raw.projects.robla['speech.synthesize'] = {
        resource: 'openrouter-tts',
      };
    });
    let route = resolveCapabilityRoute({
      capability: 'speech.synthesize',
      projectId: 'robla',
    }, policy, { availability: AVAILABLE });
    assert.equal(route.ok, false);
    assert.equal(route.refusal.code, 'no_capable_resource');
    assert.deepEqual(route.candidates[0].reasons, [
      'cost_ceiling',
    ]);
  });

  it('C3 paid denial: a paid resource is never picked from the catalog without a selection', () => {
    let { policy } = policyWith((raw) => {
      raw.costCeiling = 'paid';
      raw.resources['openrouter-asr'].authorization = AUTHORIZATION;
      raw.resources['openrouter-asr'].priceUsdPerRequest = 0.01;
      delete raw.resources['mock-asr'];
      delete raw.projects.robla['speech.transcribe'];
    });
    let route = resolveCapabilityRoute({
      capability: 'speech.transcribe',
      projectId: 'robla',
    }, policy, { availability: AVAILABLE });
    assert.equal(route.ok, false);
    assert.ok(route.candidates[0].reasons.includes('paid_needs_selection'));
  });

  it('C4 permissions: grants only narrow, a run outside the allow-list and a consultation write are refused', () => {
    let { policy } = policyWith((raw) => {
      raw.projects.robla['image.generate'] = {
        allow: [
          'codex-image-luna',
        ],
        maxCost: 'free',
      };
      raw.workflows['robla-avatar'].defaults = {
        'image.generate': {
          allow: [
            'codex-image-luna',
            'mock-image-b',
          ],
          maxCost: 'paid',
        },
      };
    });
    let outside = resolveCapabilityRoute({
      capability: 'image.generate',
      projectId: 'robla',
      workflowId: 'robla-avatar',
      run: {
        resource: 'mock-image-b',
      },
    }, policy, { availability: AVAILABLE });
    assert.equal(outside.refusal.code, 'permission_denied');
    assert.deepEqual(outside.ceilings.allow, [
      'codex-image-luna',
    ]);
    assert.equal(outside.ceilings.maxCost, 'free');
    assert.equal(outside.sources.maxCost, 'project');
    assert.ok(outside.notes.some(note => note.reason === 'grant_narrowed_only' && note.layer === 'workflow'));
    assert.ok(outside.notes.some(note => note.reason === 'ceiling_kept' && note.setting === 'maxCost'));

    let consultation = resolveCapabilityRoute({
      capability: 'image.generate',
      consumer: {
        role: 'reviewer',
        consultation: true,
      },
    }, policyWith().policy, { availability: AVAILABLE });
    assert.equal(consultation.refusal.code, 'permission_denied');
    let readOnly = resolveCapabilityRoute({
      capability: 'vision.analyze',
      consumer: {
        consultation: true,
      },
    }, policyWith().policy, { availability: AVAILABLE });
    assert.equal(readOnly.ok, true);
  });

  it('C4 permissions: a role list restricts who may invoke', () => {
    let { policy } = policyWith((raw) => {
      raw.global['image.generate'].roles = [
        'illustrator',
      ];
    });
    let denied = resolveCapabilityRoute({
      capability: 'image.generate',
      consumer: {
        role: 'developer',
      },
    }, policy, { availability: AVAILABLE });
    assert.equal(denied.refusal.code, 'permission_denied');
    let allowed = resolveCapabilityRoute({
      capability: 'image.generate',
      consumer: {
        role: 'illustrator',
      },
    }, policy, { availability: AVAILABLE });
    assert.equal(allowed.ok, true);
  });

  it('C8 unavailable capability: a known capability with no resource is a decision, an unknown one is terminal', () => {
    let { policy } = policyWith();
    let video = resolveCapabilityRoute({
      capability: 'video.generate',
      projectId: 'robla',
    }, policy, { availability: AVAILABLE });
    assert.equal(video.refusal.code, 'no_capable_resource');
    assert.equal(video.refusal.class, 'decision');
    assert.match(video.refusal.message, /video\.generate/);
    let unknown = resolveCapabilityRoute({
      capability: 'teleport.now',
    }, policy, { availability: AVAILABLE });
    assert.equal(unknown.refusal.code, 'unknown_capability');
  });

  it('subscription-only route: a Codex login with an API key makes the image resource unavailable', () => {
    let route = resolveCapabilityRoute({
      capability: 'image.generate',
    }, policyWith().policy, {
      availability: resource => (resource.id === 'codex-image-luna' ? {
        available: false,
        reason: 'auth_not_subscription',
      } : {
        available: true,
      }),
    });
    assert.equal(route.ok, false);
    assert.deepEqual(route.candidates[0].reasons, [
      'unavailable:auth_not_subscription',
    ]);
  });
});

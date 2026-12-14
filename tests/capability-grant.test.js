// Capability grants (universal resources M3): resolution at intake beside the task's role, carriage in the
// task scope through the per-task secret, and the server-side check before every dispatch. A grant only
// narrows: no layer, run setting, delegated task, consultation or claimed argument widens it, and every
// refusal is recorded with its reason before anything is dispatched.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import { clearAvailabilityCache } from '../src/capabilities/availability.js';
import { capabilityGrantOf, resolveCapabilityGrant } from '../src/capabilities/grant.js';
import { adapterDispatches, invokeCapability } from '../src/capabilities/invoke.js';
import { listRecords, recordsDir } from '../src/capabilities/records.js';
import { consultationScope, taskScopeOf } from '../src/runner/agent-access.js';
import { TaskSecretStore } from '../src/runner/task-secret-store.js';
import { capabilityFixture, deps, withPolicy } from './_capability-fixtures.js';

const AVATAR_STEP = {
  projectId: 'robla',
  workflowId: 'robla-avatar',
  stepId: 's5-mouth-frames',
};

function grantFor(ctx, extra = {}) {
  return resolveCapabilityGrant({
    policy: ctx.policy,
    ...AVATAR_STEP,
    role: 'illustrator',
    ...extra,
  });
}

function invokeWith(ctx, grant, request = {}) {
  return invokeCapability({
    capability: 'image.edit',
    input: {
      prompt: 'close the mouth',
      image: request.image,
    },
    ...AVATAR_STEP,
    taskId: 'T-grant',
    consumer: {
      role: 'illustrator',
    },
    grant,
    ...request,
  }, deps(ctx));
}

describe('capability grants', () => {
  let ctx;

  beforeEach(() => {
    ctx = capabilityFixture();
    adapterDispatches.clear();
    clearAvailabilityCache();
  });
  afterEach(() => {
    ctx.cleanup();
  });

  it('grants what the layers of the task name and the intake asks for, never the bare catalog', () => {
    let grant = grantFor(ctx, {
      requested: [
        'image.inspect',
      ],
    });
    assert.deepEqual(Object.keys(grant.capabilities).sort(), [
      'image.edit',
      'image.generate',
      'image.inspect',
      'speech.synthesize',
      'speech.transcribe',
      'vision.analyze',
    ]);
    assert.equal(grant.capabilities['image.edit'].source, 'step');
    assert.deepEqual(grant.capabilities['image.edit'].pin, {
      resource: 'codex-image-luna',
      model: 'gpt-6-luna',
      layer: 'step',
    });
    assert.deepEqual(grant.capabilities['image.edit'].resources, [
      'codex-image-luna',
    ]);
    assert.equal(grant.capabilities['image.inspect'].source, 'request');
    assert.equal(grantFor(ctx).capabilities['image.inspect'], undefined, 'a capability no layer names stays out');
    assert.equal(grantFor(ctx, { projectId: 'other' }).capabilities['speech.synthesize'], undefined);
  });

  it('applies role ceilings, read-only tasks and the delegating task as narrowing only', () => {
    withPolicy(ctx, (raw) => {
      raw.global['image.generate'].roles = [
        'illustrator',
      ];
    });
    let writer = grantFor(ctx, { role: 'writer' });
    assert.equal(writer.capabilities['image.generate'], undefined);
    assert.equal(writer.denied.find(item => item.capability === 'image.generate').code, 'permission_denied');

    let readOnly = grantFor(ctx, { readOnly: true });
    assert.deepEqual(Object.keys(readOnly.capabilities).sort(), [
      'speech.transcribe',
      'vision.analyze',
    ]);

    let parent = grantFor(ctx);
    parent.capabilities['image.generate'].resources = [
      'mock-image-b',
    ];
    delete parent.capabilities['speech.synthesize'];
    let child = grantFor(ctx, { parent });
    assert.equal(child.capabilities['speech.synthesize'], undefined, 'not held by the delegating task');
    assert.equal(child.capabilities['image.generate'], undefined, 'no resource left in common');
    assert.equal(child.parentFingerprint, parent.fingerprint);
  });

  it('travels in the task scope through the secret store and keeps read capabilities only for a consultation', () => {
    let store = new TaskSecretStore({ dir: path.join(ctx.dir, 'secrets') });
    let grant = grantFor(ctx);
    let scope = {
      schema: 'task-scope/v1',
      role: 'illustrator',
      fingerprint: 'scope-0001',
      capabilities: grant,
    };
    let { secret } = store.mint({
      taskId: 'T-grant',
      serverAssignedSlug: 'illustrator',
      scope: taskScopeOf(scope),
    });
    let carried = taskScopeOf(store.resolve(secret).scope);
    assert.equal(carried.capabilities.fingerprint, grant.fingerprint);
    assert.deepEqual(Object.keys(carried.capabilities.capabilities), Object.keys(grant.capabilities));
    assert.equal(store.resolve('0'.repeat(64)), null, 'an unknown secret carries no grant');

    let consult = taskScopeOf(consultationScope(carried, 'peer-reviewer'));
    assert.deepEqual(Object.keys(consult.capabilities.capabilities).sort(), [
      'speech.transcribe',
      'vision.analyze',
    ]);
    assert.equal(capabilityGrantOf({
      ...grant,
      schema: 'other',
    }), null);
  });

  it('refuses before dispatch, with a recorded reason: no grant, not granted, claimed arguments, run settings', async () => {
    let grant = grantFor(ctx);
    let cases = [
      [
        'no_grant',
        await invokeWith(ctx, null),
      ],
      [
        'not_granted',
        await invokeWith(ctx, grant, {
          capability: 'image.inspect',
          input: {
            image: `art:sha256:${'a'.repeat(64)}`,
          },
        }),
      ],
      [
        'forged_arguments',
        await invokeWith(ctx, grant, {
          rejectedArguments: [
            'grant',
          ],
        }),
      ],
      [
        'run_layer_not_permitted',
        await invokeWith(ctx, grant, {
          run: {
            pin: 'mock-image-b@mock-b',
            override: {
              approvedBy: 'agent',
              reason: 'faster',
            },
          },
        }),
      ],
      [
        'grant_scope_mismatch',
        await invokeWith(ctx, grant, {
          workflowId: 'another-workflow',
        }),
      ],
    ];
    for (let [reason, outcome] of cases) {
      assert.equal(outcome.state, 'refused', reason);
      assert.equal(outcome.error.code, 'permission_denied', reason);
      assert.equal(outcome.error.details.reason, reason);
    }
    let records = listRecords(recordsDir(ctx.operations.dir), { taskId: 'T-grant' });
    assert.equal(records.length, cases.length);
    assert.ok(records.every(record => record.state === 'refused' && record.dispatched === 0 && record.lease === null));
    assert.equal([...adapterDispatches.values()].reduce((sum, count) => sum + count, 0), 0);
  });

  it('keeps the grant as a ceiling: a resource outside it is refused, a later policy cannot widen it', async () => {
    let grant = grantFor(ctx);
    let outside = await invokeCapability({
      capability: 'image.generate',
      input: {
        prompt: 'plate',
      },
      ...AVATAR_STEP,
      taskId: 'T-grant',
      run: {
        resource: 'mock-image-b',
      },
      grant: {
        ...grant,
        capabilities: {
          ...grant.capabilities,
          'image.generate': {
            ...grant.capabilities['image.generate'],
            resources: [
              'codex-image-luna',
            ],
          },
        },
      },
    }, deps(ctx));
    assert.equal(outside.state, 'refused');
    assert.equal(outside.error.code, 'permission_denied');

    withPolicy(ctx, (raw) => {
      raw.global['image.generate'] = {
        resource: 'mock-image-b',
      };
    });
    let narrowedGrant = {
      ...grant,
      capabilities: {
        'image.generate': {
          ...grant.capabilities['image.generate'],
          resources: [
            'codex-image-luna',
          ],
        },
      },
    };
    let later = await invokeCapability({
      capability: 'image.generate',
      input: {
        prompt: 'plate',
      },
      ...AVATAR_STEP,
      taskId: 'T-grant',
      grant: narrowedGrant,
    }, deps(ctx));
    assert.equal(later.state, 'refused', 'the policy now selects a resource the grant does not hold');
    assert.equal(adapterDispatches.get('mock-image-b') ?? 0, 0);

    let granted = await invokeCapability({
      capability: 'image.generate',
      input: {
        prompt: 'plate',
      },
      ...AVATAR_STEP,
      taskId: 'T-grant',
      grant: grantFor(ctx),
    }, deps(ctx));
    assert.equal(granted.state, 'succeeded');
    assert.equal(granted.route.resource, 'mock-image-b');
  });
});

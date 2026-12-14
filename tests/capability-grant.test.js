// Capability grants: resolution at intake from explicit role grants, narrowed by the workflow and the task
// request, carriage in the task scope through the per-task secret, and the server-side check before every
// dispatch. Naming a capability never authorizes it; no layer, run setting, delegated task, consultation or
// claimed argument widens a grant, and every refusal is recorded with its reason before anything is dispatched.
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

const ROLE_GRANTS = {
  illustrator: {
    grant: [
      'image.edit',
      'image.generate',
      'image.inspect',
      'vision.analyze',
      'speech.transcribe',
    ],
  },
  writer: {
    grant: [
      'speech.synthesize',
    ],
  },
};

const PROJECT_ONLY = {
  projectId: 'robla',
  workflowId: null,
  stepId: null,
};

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
    ctx = capabilityFixture({
      mutate: (raw) => {
        raw.roleGrants = structuredClone(ROLE_GRANTS);
      },
    });
    adapterDispatches.clear();
    clearAvailabilityCache();
  });
  afterEach(() => {
    ctx.cleanup();
  });

  it('grants only the role grant, narrowed by the workflow and the request; naming a capability never authorizes it', () => {
    let free = grantFor(ctx, PROJECT_ONLY);
    assert.deepEqual(Object.keys(free.capabilities).sort(), [
      'image.edit',
      'image.generate',
      'image.inspect',
      'speech.transcribe',
      'vision.analyze',
    ]);
    assert.equal(free.capabilities['speech.synthesize'], undefined, 'the project layer names it, the role does not hold it');
    assert.equal(free.capabilities['image.generate'].source, 'role');
    assert.equal(free.capabilities['image.generate'].resource, 'codex-image-luna');
    assert.deepEqual(free.requested, []);

    let atStep = grantFor(ctx);
    assert.deepEqual(Object.keys(atStep.capabilities), [
      'image.edit',
    ], 'the step names image.edit, so the role grant narrows to it');
    assert.deepEqual(atStep.capabilities['image.edit'].pin, {
      resource: 'codex-image-luna',
      model: 'gpt-6-luna',
      layer: 'step',
    });

    let writer = grantFor(ctx, {
      role: 'writer',
    });
    assert.deepEqual(writer.capabilities, {});
    assert.deepEqual(writer.denied.map(item => [
      item.capability,
      item.code,
      item.source,
    ]), [
      [
        'image.edit',
        'not_role_granted',
        'step',
      ],
    ]);

    let asked = grantFor(ctx, {
      ...PROJECT_ONLY,
      requested: [
        'image.inspect',
        'speech.synthesize',
      ],
    });
    assert.deepEqual(Object.keys(asked.capabilities), [
      'image.inspect',
    ], 'a task request narrows the role grant');
    assert.deepEqual(asked.requested, [
      'image.inspect',
      'speech.synthesize',
    ]);
    assert.equal(asked.denied.find(item => item.capability === 'speech.synthesize').source, 'request');
    assert.deepEqual(grantFor(ctx, {
      ...PROJECT_ONLY,
      role: null,
    }).capabilities, {}, 'no role, no grant');
  });

  it('applies global and project limits, read-only tasks and the delegating task as narrowing only', () => {
    withPolicy(ctx, (raw) => {
      raw.global['image.generate'].roles = [
        'art-director',
      ];
    });
    let limited = grantFor(ctx, PROJECT_ONLY);
    assert.equal(limited.capabilities['image.generate'], undefined, 'a role grant does not pass a global role limit');
    assert.equal(limited.denied.find(item => item.capability === 'image.generate').code, 'permission_denied');

    let readOnly = grantFor(ctx, {
      ...PROJECT_ONLY,
      readOnly: true,
    });
    assert.deepEqual(Object.keys(readOnly.capabilities).sort(), [
      'image.inspect',
      'speech.transcribe',
      'vision.analyze',
    ]);

    let parent = grantFor(ctx, PROJECT_ONLY);
    parent.capabilities['image.edit'].resources = [
      'mock-image-b',
    ];
    delete parent.capabilities['vision.analyze'];
    let child = grantFor(ctx, {
      ...PROJECT_ONLY,
      parent,
    });
    assert.equal(child.capabilities['vision.analyze'], undefined, 'not held by the delegating task');
    assert.equal(child.capabilities['image.edit'], undefined, 'no resource left in common');
    assert.equal(child.parentFingerprint, parent.fingerprint);
  });

  it('travels in the task scope through the secret store and keeps read capabilities only for a consultation', () => {
    let store = new TaskSecretStore({ dir: path.join(ctx.dir, 'secrets') });
    let grant = grantFor(ctx, PROJECT_ONLY);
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
      'image.inspect',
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
          capability: 'image.generate',
          input: {
            prompt: 'plate',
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
    let grant = grantFor(ctx, PROJECT_ONLY);
    let outside = await invokeCapability({
      capability: 'image.generate',
      input: {
        prompt: 'plate',
      },
      ...PROJECT_ONLY,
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
      ...PROJECT_ONLY,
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
      ...PROJECT_ONLY,
      taskId: 'T-grant',
      grant: grantFor(ctx, PROJECT_ONLY),
    }, deps(ctx));
    assert.equal(granted.state, 'succeeded');
    assert.equal(granted.route.resource, 'mock-image-b');
  });
});

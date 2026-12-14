// Capability requests and isolation of capability runs: an agent proposes an approval or a reassignment, a
// human or a higher authority decides it, and no task decides its own request (or one of the task that
// delegated it). An approval passes the same limits as a role grant when decided and when used. Every run
// records the isolation it got, and an in-process adapter whose profile requires more is refused before
// its lease.
import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';

import { clearAvailabilityCache } from '../src/capabilities/availability.js';
import { grantWithApprovals, resolveCapabilityGrant } from '../src/capabilities/grant.js';
import { adapterDispatches, invokeCapability } from '../src/capabilities/invoke.js';
import { listRecords, recordsDir } from '../src/capabilities/records.js';
import { approvalsFor, decideRequest, listRequests, proposeRequest } from '../src/capabilities/requests.js';
import { OperationLedger } from '../src/operations/operation-ledger.js';
import { resolveHostResourcesPolicy } from '../src/operations/profiles.js';
import { SlotLedger } from '../src/runner/slot-ledger.js';
import { capabilityFixture, deps, withPolicy } from './_capability-fixtures.js';

const TASK = {
  projectId: 'robla',
  workflowId: null,
  stepId: null,
};

const ROLE_GRANTS = {
  illustrator: {
    grant: [
      'image.generate',
    ],
  },
  writer: {
    grant: [
      'speech.synthesize',
    ],
  },
  lead: {
    grant: [],
    decide: [
      'speech.synthesize',
    ],
  },
};

function grantOf(ctx, role, extra = {}) {
  return resolveCapabilityGrant({
    policy: ctx.policy,
    ...TASK,
    role,
    ...extra,
  });
}

function synthesize(ctx, grant, taskId) {
  return invokeCapability({
    capability: 'speech.synthesize',
    input: {
      text: 'hello',
    },
    ...TASK,
    taskId,
    consumer: {
      role: grant.role,
    },
    grant,
  }, deps(ctx));
}

describe('capability requests', () => {
  let ctx;
  let dir;

  beforeEach(() => {
    ctx = capabilityFixture({
      mutate: (raw) => {
        raw.roleGrants = structuredClone(ROLE_GRANTS);
      },
    });
    dir = path.join(ctx.dir, 'requests');
    adapterDispatches.clear();
    clearAvailabilityCache();
  });
  afterEach(() => {
    ctx.cleanup();
  });

  it('lets an agent propose but never approve its own request; a human or a higher authority decides', async () => {
    let illustrator = grantOf(ctx, 'illustrator');
    let before = await synthesize(ctx, illustrator, 'T-ill');
    assert.equal(before.error.details.reason, 'not_granted');

    let proposed = proposeRequest(dir, {
      policy: ctx.policy,
      grant: illustrator,
      taskId: 'T-ill',
      capability: 'speech.synthesize',
      kind: 'approval',
      reason: 'a narrated plate',
    });
    assert.equal(proposed.ok, true);
    let id = proposed.request.id;
    assert.equal(proposeRequest(dir, {
      policy: ctx.policy,
      grant: illustrator,
      taskId: 'T-ill',
      capability: 'speech.synthesize',
      kind: 'approval',
    }).existing, true, 'one pending request per capability');

    let child = grantOf(ctx, 'lead', {
      parent: illustrator,
    });
    let attempts = [
      [
        'self_approval',
        {
          kind: 'agent',
          taskId: 'T-ill',
          grant: illustrator,
        },
      ],
      [
        'delegated_decider',
        {
          kind: 'agent',
          taskId: 'T-child',
          grant: child,
        },
      ],
      [
        'no_decide_authority',
        {
          kind: 'agent',
          taskId: 'T-writer',
          grant: grantOf(ctx, 'writer'),
        },
      ],
      [
        'decider_required',
        {
          kind: 'human',
          name: ' ',
        },
      ],
    ];
    for (let [code, decider] of attempts) {
      let refused = decideRequest(dir, id, {
        policy: ctx.policy,
        decision: 'approve',
        decider,
      });
      assert.equal(refused.ok, false);
      assert.equal(refused.code, code);
    }
    let stored = listRequests(dir, { taskId: 'T-ill' })[0];
    assert.equal(stored.state, 'pending');
    assert.deepEqual(stored.refusals.map(item => item.code), attempts.map(([code]) => code));
    assert.deepEqual(approvalsFor(dir, 'T-ill'), []);

    let lead = decideRequest(dir, id, {
      policy: ctx.policy,
      decision: 'approve',
      decider: {
        kind: 'agent',
        taskId: 'T-lead',
        grant: grantOf(ctx, 'lead'),
      },
      note: 'narration is in scope',
    });
    assert.equal(lead.ok, true);
    assert.equal(lead.request.decision.by.role, 'lead');

    let approved = grantWithApprovals(illustrator, ctx.policy, approvalsFor(dir, 'T-ill'));
    assert.equal(approved.capabilities['speech.synthesize'].source, `approval:${id}`);
    assert.equal(approved.fingerprint, illustrator.fingerprint);
    let after = await synthesize(ctx, approved, 'T-ill');
    assert.equal(after.state, 'succeeded');
    let record = listRecords(recordsDir(ctx.operations.dir), { taskId: 'T-ill' })[0];
    assert.equal(record.grant.capability.source, `approval:${id}`);
    assert.equal(record.grant.capability.resource, 'mock-tts');
  });

  it('checks an approval against the global limits when it is decided, and records reassignments only', () => {
    withPolicy(ctx, (raw) => {
      raw.global['image.generate'].roles = [
        'illustrator',
      ];
    });
    let writer = grantOf(ctx, 'writer');
    let asked = proposeRequest(dir, {
      policy: ctx.policy,
      grant: writer,
      taskId: 'T-writer',
      capability: 'image.generate',
      kind: 'approval',
    });
    let human = {
      kind: 'human',
      name: 'Reviewer',
    };
    let outside = decideRequest(dir, asked.request.id, {
      policy: ctx.policy,
      decision: 'approve',
      decider: human,
    });
    assert.equal(outside.code, 'outside_limits');
    assert.match(outside.message, /allows only illustrator/);

    assert.equal(proposeRequest(dir, {
      policy: ctx.policy,
      grant: writer,
      taskId: 'T-writer',
      capability: 'image.generate',
      kind: 'reassignment',
      toRole: 'lead',
    }).code, 'target_role_not_granted');
    let reassign = proposeRequest(dir, {
      policy: ctx.policy,
      grant: writer,
      taskId: 'T-writer',
      capability: 'image.generate',
      kind: 'reassignment',
      toRole: 'illustrator',
    });
    let decided = decideRequest(dir, reassign.request.id, {
      policy: ctx.policy,
      decision: 'approve',
      decider: human,
    });
    assert.equal(decided.ok, true);
    assert.equal(decided.request.toRole, 'illustrator');
    assert.deepEqual(approvalsFor(dir, 'T-writer'), [], 'a reassignment adds nothing to the requesting task');
  });

  it('records the isolation of each run with the grant source and selected resource', async () => {
    let writer = grantOf(ctx, 'writer');
    let outcome = await synthesize(ctx, writer, 'T-iso');
    assert.equal(outcome.state, 'succeeded');
    let record = listRecords(recordsDir(ctx.operations.dir), { taskId: 'T-iso' })[0];
    assert.equal(record.grant.capability.source, 'role');
    assert.equal(record.isolation.effective, 'isolated', 'the test preload runs in an isolated run');
    assert.equal(record.attempts[0].isolation.required, 'isolated');
    let entry = ctx.operations.history().find(item => item.leaseId === record.attempts[0].lease);
    assert.equal(entry.isolation?.effective, 'isolated', 'the lease history entry carries the isolation too');
  });

  it('refuses an in-process adapter whose operation profile requires more isolation than its process has', async () => {
    withPolicy(ctx, (raw) => {
      raw.resources['mock-tts'].operationProfile = 'needs-sandbox';
    });
    let hostPolicy = resolveHostResourcesPolicy({
      rampMs: 0,
      heartbeatMs: 500,
      profiles: {
        'needs-sandbox': {
          isolation: 'sandbox',
        },
      },
    });
    let operations = new OperationLedger({
      ledger: new SlotLedger({ dir: path.join(ctx.dir, 'sandbox-ledger') }),
      readSignals: () => ctx.operations.signals(),
      readPolicy: () => hostPolicy,
    });
    let outcome = await invokeCapability({
      capability: 'speech.synthesize',
      input: {
        text: 'hello',
      },
      ...TASK,
      taskId: 'T-sandbox',
      consumer: {
        role: 'writer',
      },
      grant: grantOf(ctx, 'writer'),
    }, deps(ctx, {
      operations,
    }));
    assert.equal(outcome.state, 'refused');
    assert.equal(outcome.error.code, 'isolation_blocked');
    assert.equal(outcome.error.details.reason, 'in_process');
    let record = listRecords(recordsDir(operations.dir), { taskId: 'T-sandbox' })[0];
    assert.equal(record.dispatched, 0);
    assert.equal(record.isolation.required, 'sandbox');
    assert.equal(adapterDispatches.get('mock-tts') ?? 0, 0);
  });
});

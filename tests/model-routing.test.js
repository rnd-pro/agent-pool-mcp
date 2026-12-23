import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  builtInModelRouting,
  isDeterministicOperation,
  mergeModelRouting,
  readModelRouting,
} from '../src/runner/model-routing.js';
import { premiumRoleErrors } from '../src/runner/model-restrictions.js';
import { enforceRoute, launchPathRoute, resolveExecutionRoute } from '../src/runner/execution-route.js';

const HAIKU = 'claude-haiku-5-5';
const SONNET = 'claude-sonnet-5-5';
const OPUS = 'claude-opus-5-5';
const CLAUDE_ONLY = {
  enabled: [
    'claude',
  ],
  default: 'claude',
  source: 'env',
};

function policies(routing = builtInModelRouting()) {
  return {
    providerSettings: CLAUDE_ONLY,
    routing,
    hardLimitMax: 1800,
  };
}

function portalRoute(overrides = {}) {
  return {
    deterministic: false,
    provider: 'claude',
    model: SONNET,
    tier: 'planning',
    stage: 'execute',
    source: 'policy',
    reason: 'stage execute: planning',
    ceiling: {
      maxTier: 'architecture',
      approvalMode: 'yolo',
    },
    limits: {
      softSeconds: 600,
      hardSeconds: 1200,
    },
    resolvedBy: 'portal',
    ...overrides,
  };
}

function enforce(route, options = {}, routing = builtInModelRouting()) {
  return enforceRoute(route, {
    ...policies(routing),
    ...options,
  });
}

describe('resource policy source and route enforcement in Agent Pool', () => {
  it('admits a resolved route as is, without re-resolving it', () => {
    let checked = enforce(portalRoute({
      model: HAIKU,
      tier: 'routine',
      sources: {
        model: 'project',
      },
    }));
    assert.equal(checked.ok, true);
    assert.equal(checked.route.model, HAIKU, 'a project layer that chose Haiku for execute is kept');
    assert.equal(checked.route.sources.model, 'project');
    let sonnetAsArchitecture = enforce(portalRoute({
      stage: 'consult',
      tier: 'architecture',
    }));
    assert.equal(sonnetAsArchitecture.ok, true, 'a model listed under several tiers fits each of them');
  });

  it('refuses a route that is not the exact allowed model of its tier', () => {
    let cases = [
      [{ model: 'sonnet' }, 'not_exact_model'],
      [{ model: 'claude-mystery-9', tier: 'planning' }, 'unknown_model'],
      [{ model: OPUS, tier: 'planning' }, 'tier_mismatch'],
      [{ model: SONNET, tier: 'routine' }, 'tier_mismatch'],
      [{ model: OPUS, tier: 'premium' }, 'tier_guard'],
      [{ model: null }, 'no_model'],
      [{ provider: 'codex', model: 'gpt-6-luna', tier: 'routine' }, 'provider_disabled'],
      [{ provider: null }, 'invalid_route'],
      [{ stage: 'commit' }, 'deterministic_operation'],
      [{ stage: 'improvise' }, 'unknown_stage'],
      [{ ceiling: { maxTier: 'premium', approvalMode: 'yolo' } }, 'ceiling_exceeded'],
      [{ limits: { softSeconds: 600, hardSeconds: 3600 } }, 'limit_exceeded'],
    ];
    for (let [overrides, reason] of cases) {
      let checked = enforce(portalRoute(overrides));
      assert.equal(checked.ok, false, JSON.stringify(overrides));
      assert.equal(checked.refusal.reason, reason, JSON.stringify(overrides));
      assert.match(checked.refusal.message, /Nothing was started|never used as a fallback/);
    }
  });

  it('admits premium only with allowPremium and an authorization record, and an above-ceiling tier only with an authorization', () => {
    let authorization = {
      approvedBy: 'owner',
      reason: 'named high-risk migration review',
    };
    let premium = portalRoute({
      model: OPUS,
      tier: 'premium',
    });
    assert.equal(enforce({ ...premium, authorization }).refusal.reason, 'tier_guard', 'authorization alone is not enough');
    let premiumAllowed = mergeModelRouting(builtInModelRouting(), {
      allowPremium: true,
    });
    assert.equal(enforce(premium, {}, premiumAllowed).refusal.reason, 'tier_guard', 'allowPremium alone is not enough');
    let approved = enforce({ ...premium, authorization }, {}, premiumAllowed);
    assert.equal(approved.ok, true);
    assert.deepEqual(approved.route.authorization, {
      ...authorization,
      source: 'card',
    });

    let lowered = mergeModelRouting(builtInModelRouting(), {
      maxTier: 'routine',
    });
    assert.equal(enforce(portalRoute({ ceiling: { maxTier: 'routine', approvalMode: 'yolo' } }), {}, lowered).refusal.reason, 'tier_guard');
    assert.equal(enforce(portalRoute({ ceiling: { maxTier: 'routine', approvalMode: 'yolo' }, authorization }), {}, lowered).ok, true);
    assert.equal(enforce(portalRoute({ ceiling: { maxTier: 'architecture', approvalMode: 'yolo' } }), {}, lowered).refusal.reason, 'ceiling_exceeded',
      'a route cannot carry a ceiling above the policy');
  });

  it('refuses a disabled model family and admits premium on a stage with a standing owner authorization', () => {
    let restricted = mergeModelRouting(builtInModelRouting(), {
      allowPremium: true,
      disabledModels: [
        'Fable',
      ],
      modelTiers: {
        'claude-fable-5-2': 'planning',
      },
      premiumStages: {
        audit: {
          approvedBy: 'owner',
          reason: 'independent review on Opus',
        },
        execute: {
          approvedBy: 'owner',
        },
      },
    });
    assert.deepEqual(restricted.disabledModels, [
      'fable',
    ]);
    assert.deepEqual(Object.keys(restricted.premiumStages), [
      'audit',
    ], 'a standing authorization without a reason is ignored');
    let fable = enforce(portalRoute({
      model: 'claude-fable-5-2',
    }), {}, restricted);
    assert.equal(fable.refusal.reason, 'model_disabled', 'a classified Fable model is still refused');
    assert.equal(enforce(portalRoute(), {}, restricted).ok, true, 'other families stay allowed');
    let audit = enforce(portalRoute({
      stage: 'audit',
      model: OPUS,
      tier: 'premium',
    }), {}, restricted);
    assert.equal(audit.ok, true);
    assert.equal(audit.route.authorization.approvedBy, 'owner');
    assert.equal(audit.route.authorization.source, 'stage:audit');
    assert.equal(enforce(portalRoute({
      model: OPUS,
      tier: 'premium',
    }), {}, restricted).refusal.reason, 'tier_guard', 'the standing authorization covers only its stage');
  });

  describe('standing approval of a role', () => {
    let entry = {
      stages: [
        'execute',
      ],
      models: [
        OPUS,
      ],
      approvedBy: 'owner',
      reason: 'design decisions',
      decision: 'row 7',
    };
    let withRole = (override = {}) => mergeModelRouting(builtInModelRouting(), {
      allowPremium: true,
      premiumRoles: {
        'ui-designer': entry,
      },
      ...override,
    });
    let design = (override = {}) => portalRoute({
      model: OPUS,
      tier: 'premium',
      role: 'ui-designer',
      approvalRole: 'ui-designer',
      ...override,
    });

    it('admits the exact role, stage and model, and records the approval with its source', () => {
      let checked = enforce(design(), {}, withRole());
      assert.equal(checked.ok, true);
      assert.deepEqual(checked.route.authorization, {
        approvedBy: 'owner',
        reason: 'design decisions',
        decision: 'row 7',
        source: 'role:ui-designer',
      });
    });

    it('refuses every other role, stage, model and policy, and a role only a caller named', () => {
      let cases = [
        ['another role', design({ approvalRole: 'backend-engineer' }), withRole()],
        ['an inherited object key as a role', design({ approvalRole: 'constructor' }), withRole()],
        ['a role without the board\'s word', design({ approvalRole: undefined }), withRole()],
        ['another stage', design({ stage: 'delegate' }), withRole()],
        ['another premium model', design({ model: 'claude-opus-5-9' }), withRole()],
        ['allowPremium off', design(), withRole({ allowPremium: false })],
        ['a project entry', design({ projectId: 'shop' }), withRole({
          premiumRoles: {},
          projects: { shop: { premiumRoles: { 'ui-designer': entry } } },
        })],
      ];
      for (let [name, route, routing] of cases) {
        let checked = enforce(route, {}, routing);
        assert.equal(checked.refusal?.reason, 'tier_guard', name);
        assert.match(checked.refusal.message, /Agents cannot add an approval/, name);
      }
      assert.equal(enforce(design(), {}, withRole({ disabledModels: ['opus'] })).refusal.reason, 'model_disabled');
    });

    it('prefers the card record, then the role, then the stage', () => {
      let routing = withRole({
        premiumStages: {
          execute: { approvedBy: 'owner', reason: 'whole stage' },
        },
      });
      let card = { approvedBy: 'person', reason: 'this card' };
      let sourceOf = (route, options) => enforce(route, options, routing).route.authorization.source;
      assert.equal(sourceOf(design({ authorization: card })), 'card');
      assert.equal(sourceOf(design(), { authorization: card }), 'card');
      assert.equal(sourceOf(design()), 'role:ui-designer');
      assert.equal(sourceOf(design({ approvalRole: 'backend-engineer' })), 'stage:execute');
    });

    it('gives a retry and a fallback profile the answer of the current policy', () => {
      let first = enforce(design(), {}, withRole());
      assert.equal(enforce(first.route, {}, withRole()).route.authorization.source, 'role:ui-designer');
      assert.equal(enforce(first.route, {}, withRole({ premiumRoles: {} })).refusal.reason, 'tier_guard', 'a withdrawn approval ends with the next attempt');
      let fallback = {
        provider: 'claude',
        model: OPUS,
        stage: 'execute',
      };
      assert.equal(resolveExecutionRoute({ ...fallback, approvalRole: 'ui-designer' }, policies(withRole())).routing.authorization.source, 'role:ui-designer');
      assert.equal(resolveExecutionRoute(fallback, policies(withRole())).refusal.reason, 'tier_guard');
    });

    it('records no approval on a run that needs none', () => {
      let checked = enforce(portalRoute({ authorization: { approvedBy: 'owner', reason: 'r' } }), {}, withRole());
      assert.equal(checked.route.authorization, null);
    });

    it('drops an entry with a problem', () => {
      for (let field of Object.keys(entry)) {
        let routing = withRole({ premiumRoles: { 'ui-designer': { ...entry, [field]: undefined } } });
        assert.deepEqual(routing.premiumRoles, {}, field);
      }
      assert.deepEqual(withRole({ premiumRoles: { 'ui-designer': { ...entry, models: ['claude-opus-*'] } } }).premiumRoles, {});
      let setting = JSON.parse('{"__proto__":{"stages":["execute"]}}');
      assert.deepEqual(Object.keys(premiumRoleErrors(setting)), ['__proto__']);
      assert.deepEqual(Object.keys(withRole({ premiumRoles: setting }).premiumRoles), []);
    });
  });

  it('enforces the tool ceiling of the stage and of the route on the run permission mode', () => {
    let audited = mergeModelRouting(builtInModelRouting(), {
      toolCeilings: {
        stages: {
          audit: 'plan',
        },
      },
    });
    let audit = portalRoute({
      stage: 'audit',
      ceiling: {
        maxTier: 'architecture',
        approvalMode: 'plan',
      },
    });
    assert.equal(enforce(audit, { approvalMode: 'plan' }, audited).ok, true);
    assert.equal(enforce(audit, { approvalMode: 'yolo' }, audited).refusal.reason, 'tool_ceiling');
    assert.equal(enforce({ ...audit, ceiling: { maxTier: 'architecture', approvalMode: 'yolo' } }, { approvalMode: 'plan' }, audited).refusal.reason, 'ceiling_exceeded');
    assert.equal(enforce(portalRoute({ ceiling: { maxTier: 'architecture', approvalMode: 'auto_edit' } }), { approvalMode: 'yolo' }).refusal.reason, 'tool_ceiling',
      'a project or role ceiling in the route narrows the stage ceiling');
  });

  it('routes a launch that starts in Agent Pool from the global stage entry and checks it the same way', () => {
    let consult = launchPathRoute({ stage: 'consult' }, policies());
    assert.equal(consult.ok, true);
    assert.equal(consult.route.model, SONNET);
    assert.equal(consult.route.tier, 'architecture');
    assert.equal(consult.route.resolvedBy, 'agent-pool');
    assert.equal(consult.route.sources.model, 'global');
    let schedule = resolveExecutionRoute({ stage: 'schedule' }, policies());
    assert.equal(schedule.model, HAIKU);
    let alias = resolveExecutionRoute({ stage: 'context', model: 'sonnet' }, policies());
    assert.equal(alias.model, SONNET);
    assert.equal(alias.routing.source, 'override');
    for (let none of ['default', 'auto', '']) {
      assert.equal(resolveExecutionRoute({ stage: 'context', model: none }, policies()).model, HAIKU, `"${none}" means no override`);
    }
    for (let model of [OPUS, 'opus', 'claude-opus-5-5[1m]']) {
      let refused = resolveExecutionRoute({ stage: 'audit', model }, policies());
      assert.equal(refused.refusal.reason, 'tier_guard', model);
    }
    assert.equal(resolveExecutionRoute({ model: 'claude-mystery-9' }, policies()).refusal.reason, 'unknown_model');
    let lowered = mergeModelRouting(builtInModelRouting(), {
      maxTier: 'routine',
    });
    assert.equal(resolveExecutionRoute({ stage: 'audit' }, policies(lowered)).model, HAIKU, 'a stage tier is capped at maxTier');
    let noConsult = mergeModelRouting(builtInModelRouting(), {
      consultations: {
        enabled: false,
      },
    });
    assert.equal(resolveExecutionRoute({ stage: 'consult' }, policies(noConsult)).refusal.reason, 'consultations_disabled');
  });

  it('gives deterministic operations no model and no provider check', () => {
    for (let stage of ['classify', 'close', 'await_human', 'commit', 'merge', 'admission', 'reconcile']) {
      assert.equal(isDeterministicOperation(stage, builtInModelRouting()), true, stage);
    }
    let executionRoute = resolveExecutionRoute({
      stage: 'close',
    }, {
      providerSettings: {
        enabled: [],
        default: null,
        source: 'env',
      },
      routing: builtInModelRouting(),
    });
    assert.equal(executionRoute.ok, true);
    assert.equal(executionRoute.model, null);
    assert.equal(executionRoute.provider, null);
  });

  it('reads the installation policy from the Portal config on every call, ignoring invalid entries', () => {
    let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-routing-config-'));
    let write = (modelRouting) => fs.writeFileSync(path.join(dir, 'agent-portal.json'), JSON.stringify({
      agentPortal: {
        modelRouting,
      },
    }));
    try {
      write({
        maxTier: 'premium',
        stages: {
          execute: 'routine',
          audit: 'galaxy-brain',
        },
        limits: {
          default: {
            softSeconds: 30,
            hardSeconds: 10,
          },
          stages: {
            execute: {
              softSeconds: 900,
              hardSeconds: 1500,
            },
          },
        },
        toolCeilings: {
          default: 'root',
          stages: {
            audit: 'plan',
          },
        },
        projects: {
          shop: {
            maxTier: 'premium',
            approvalMode: 'auto_edit',
            stages: {
              audit: 'routine',
            },
          },
        },
      });
      let env = {
        AGENT_PORTAL_CONFIG_DIR: dir,
      };
      let policy = readModelRouting(env);
      assert.equal(policy.maxTier, 'architecture');
      assert.equal(policy.stages.execute, 'routine');
      assert.equal(policy.stages.audit, 'planning');
      assert.deepEqual(policy.limits.default, { softSeconds: 600, hardSeconds: 1200 }, 'an invalid limit keeps the default');
      assert.deepEqual(policy.limits.stages.execute, { softSeconds: 900, hardSeconds: 1500 });
      assert.equal(policy.toolCeilings.default, 'yolo');
      assert.equal(policy.toolCeilings.stages.audit, 'plan');
      assert.equal(policy.projects.shop.maxTier, null, 'a project cannot name a premium ceiling');
      assert.equal(policy.projects.shop.approvalMode, 'auto_edit');
      assert.equal(launchPathRoute({ stage: 'execute' }, { providerSettings: CLAUDE_ONLY, routing: policy }).route.model, HAIKU);

      write({
        stages: {
          execute: 'planning',
        },
      });
      assert.equal(launchPathRoute({ stage: 'execute' }, { providerSettings: CLAUDE_ONLY, routing: readModelRouting(env) }).route.model, SONNET,
        'an edit applies to the next launch without a restart');

      let fromEnv = readModelRouting({
        ...env,
        AGENT_POOL_MODEL_ROUTING: JSON.stringify({
          stages: {
            execute: 'routine',
          },
        }),
      });
      assert.equal(fromEnv.stages.execute, 'routine', 'the env policy replaces the config one');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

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
  routeModel,
} from '../src/runner/model-routing.js';
import { resolveExecutionRoute } from '../src/runner/execution-route.js';

const HAIKU = 'claude-haiku-5-5';
const SONNET = 'claude-sonnet-5-5';
const OPUS = 'claude-opus-5-5';

function route(request, policy = builtInModelRouting()) {
  return routeModel({
    provider: 'claude',
    ...request,
  }, policy);
}

describe('model routing policy', () => {
  it('routes role x stage x complexity to the economical default models', () => {
    let cases = [
      [{ stage: 'orchestrate', role: 'orchestrator' }, SONNET, 'planning'],
      [{ stage: 'scope', role: 'orchestrator' }, SONNET, 'planning'],
      [{ stage: 'execute', role: 'backend-engineer' }, SONNET, 'planning'],
      [{ stage: 'execute', role: 'backend-engineer', complexity: 'low' }, HAIKU, 'routine'],
      [{ stage: 'execute', role: 'backend-engineer', complexity: 'high' }, SONNET, 'architecture'],
      [{ stage: 'audit', role: 'qa-engineer' }, SONNET, 'planning'],
      [{ stage: 'audit', role: 'code-reviewer', complexity: 'low' }, HAIKU, 'routine'],
      [{ stage: 'publish', role: 'release-manager' }, HAIKU, 'routine'],
      [{ stage: 'execute', role: 'release-manager' }, HAIKU, 'routine'],
      [{ stage: 'publish', role: 'release-manager', complexity: 'high' }, SONNET, 'planning'],
      [{ stage: 'context' }, HAIKU, 'routine'],
      [{ stage: 'context', complexity: 'low' }, HAIKU, 'routine'],
      [{ stage: 'consult' }, SONNET, 'architecture'],
      [{ stage: 'consult', complexity: 'high' }, SONNET, 'architecture'],
      [{ stage: 'schedule' }, HAIKU, 'routine'],
      [{ stage: 'pipeline', complexity: 'high' }, SONNET, 'planning'],
      [{}, SONNET, 'planning'],
    ];
    for (let [request, model, tier] of cases) {
      let decision = route(request);
      assert.equal(decision.ok, true, JSON.stringify(request));
      assert.equal(decision.model, model, JSON.stringify(request));
      assert.equal(decision.tier, tier, JSON.stringify(request));
      assert.equal(decision.source, 'policy');
      assert.ok(decision.reason.length > 0);
    }
  });

  it('never routes to Opus by stage, role or complexity', () => {
    let policy = builtInModelRouting();
    for (let stage of Object.keys(policy.stages)) {
      for (let complexity of ['low', 'normal', 'high']) {
        let decision = route({
          stage,
          complexity,
        }, policy);
        assert.notEqual(decision.model, OPUS, `${stage}/${complexity}`);
        assert.notEqual(decision.tier, 'premium');
      }
    }
  });

  it('refuses unapproved Opus in every spelling, and admits it only with allowPremium and an authorization record', () => {
    for (let model of [OPUS, 'opus', 'opusplan', 'claude-opus-5-5[1m]']) {
      let decision = route({
        stage: 'audit',
        model,
      });
      assert.equal(decision.ok, false, model);
      assert.equal(decision.reason, 'tier_guard');
      assert.match(decision.message, /premium/);
    }
    let authorization = {
      approvedBy: 'owner',
      reason: 'named high-risk migration review',
    };
    assert.equal(route({
      model: OPUS,
      authorization,
    }).reason, 'tier_guard', 'authorization alone is not enough while allowPremium is off');
    let premiumAllowed = mergeModelRouting(builtInModelRouting(), {
      allowPremium: true,
    });
    assert.equal(route({
      model: OPUS,
    }, premiumAllowed).reason, 'tier_guard', 'allowPremium alone is not enough without an authorization');
    let approved = route({
      model: OPUS,
      authorization,
    }, premiumAllowed);
    assert.equal(approved.ok, true);
    assert.equal(approved.model, OPUS);
    assert.match(approved.reason, /authorized by owner: named high-risk migration review/);
  });

  it('refuses a model above a lowered maxTier unless authorized', () => {
    let policy = mergeModelRouting(builtInModelRouting(), {
      maxTier: 'routine',
    });
    let refused = routeModel({
      provider: 'codex',
      model: 'gpt-6.2-sol',
    }, policy);
    assert.equal(refused.reason, 'tier_guard');
    let authorized = routeModel({
      provider: 'codex',
      model: 'gpt-6.2-sol',
      authorization: {
        approvedBy: 'owner',
        reason: 'planning review',
      },
    }, policy);
    assert.equal(authorized.ok, true);
    assert.equal(route({
      stage: 'audit',
    }, policy).model, HAIKU, 'a policy-derived tier is capped at maxTier');
  });

  it('takes an explicit override as the exact model and records it', () => {
    let haiku = route({
      stage: 'audit',
      model: HAIKU,
    });
    assert.equal(haiku.model, HAIKU);
    assert.equal(haiku.source, 'override');
    assert.match(haiku.reason, /explicit model claude-haiku-5-5: routine/);
    let alias = route({
      stage: 'context',
      model: 'sonnet',
    });
    assert.equal(alias.model, SONNET);
    assert.match(alias.reason, /alias sonnet/);
    for (let none of ['default', 'auto', '']) {
      let routed = route({
        stage: 'context',
        model: none,
      });
      assert.equal(routed.model, HAIKU, `"${none}" means no override`);
      assert.equal(routed.source, 'policy');
    }
  });

  it('fails closed on a Claude model of unknown tier, and records an unclassified model of a lenient provider', () => {
    let unknown = route({
      model: 'claude-mystery-9',
    });
    assert.equal(unknown.ok, false);
    assert.equal(unknown.reason, 'unknown_model');
    let lenient = routeModel({
      provider: 'opencode',
      model: 'deepseek/deepseek-v4-pro',
    }, builtInModelRouting());
    assert.equal(lenient.ok, true);
    assert.equal(lenient.tier, 'unclassified');
    let premiumElsewhere = routeModel({
      provider: 'opencode',
      model: 'anthropic/claude-opus-5-5',
    }, builtInModelRouting());
    assert.equal(premiumElsewhere.reason, 'tier_guard');
    let missing = routeModel({
      provider: 'opencode',
      stage: 'execute',
    }, builtInModelRouting());
    assert.equal(missing.reason, 'no_model_for_tier', 'no CLI default model');
  });

  it('escalates in controlled steps with a recorded reason, up to maxTier', () => {
    let escalated = route({
      stage: 'execute',
      complexity: 'low',
      escalation: {
        steps: 1,
        reason: 'rework cycle 1 after a failed audit',
      },
    });
    assert.equal(escalated.model, SONNET);
    assert.equal(escalated.source, 'escalation');
    assert.match(escalated.reason, /escalated routine -> planning: rework cycle 1 after a failed audit/);
    let capped = route({
      stage: 'execute',
      escalation: {
        steps: 5,
        reason: 'repeated failures',
      },
    });
    assert.equal(capped.tier, 'architecture', 'step escalation stops at maxTier');
    assert.equal(route({
      escalation: {
        steps: 1,
      },
    }).reason, 'escalation_without_reason');
    assert.equal(route({
      escalation: {
        tier: 'premium',
        reason: 'hard problem',
      },
    }).reason, 'tier_guard', 'escalation into premium still needs the premium approval');
  });

  it('gives deterministic operations no model, and no provider check', () => {
    for (let stage of ['classify', 'close', 'await_human', 'commit', 'merge', 'admission', 'reconcile']) {
      assert.equal(isDeterministicOperation(stage, builtInModelRouting()), true, stage);
      let decision = route({
        stage,
      });
      assert.equal(decision.deterministic, true);
      assert.equal(decision.model, null);
      assert.equal(decision.provider, null);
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

  it('refuses an unknown stage', () => {
    assert.equal(route({
      stage: 'improvise',
    }).reason, 'unknown_stage');
  });

  it('reads the installation policy from the Portal config, ignoring invalid tiers and a premium maxTier', () => {
    let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'model-routing-config-'));
    try {
      fs.writeFileSync(path.join(dir, 'agent-portal.json'), JSON.stringify({
        agentPortal: {
          modelRouting: {
            maxTier: 'premium',
            stages: {
              execute: 'routine',
              audit: 'galaxy-brain',
            },
            roles: {
              'ui-engineer': 'planning',
            },
            models: {
              claude: {
                routine: 'claude-haiku-5-5',
              },
            },
          },
        },
      }));
      let policy = readModelRouting({
        AGENT_PORTAL_CONFIG_DIR: dir,
      });
      assert.equal(policy.maxTier, 'architecture');
      assert.equal(policy.stages.execute, 'routine');
      assert.equal(policy.stages.audit, 'planning');
      assert.equal(route({
        stage: 'execute',
        role: 'backend-engineer',
      }, policy).model, HAIKU);
      assert.equal(route({
        stage: 'execute',
        role: 'ui-engineer',
      }, policy).model, SONNET);
      let fromEnv = readModelRouting({
        AGENT_PORTAL_CONFIG_DIR: dir,
        AGENT_POOL_MODEL_ROUTING: JSON.stringify({
          stages: {
            execute: 'planning',
          },
        }),
      });
      assert.equal(fromEnv.stages.execute, 'planning', 'the env policy replaces the config one');
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

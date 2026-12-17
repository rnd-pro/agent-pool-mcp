import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { roleFallbackProfiles } from '../src/tools/groups.js';

const codex = { provider: 'codex', model: 'gpt-a' };
const free = { provider: 'opencode', model: 'model-pool/pool/free' };

describe('roleFallbackProfiles', () => {
  it('returns the role profiles that follow the primary route', () => {
    let role = { rotation_mode: 'error_fallback', profiles: [codex, free] };
    assert.deepEqual(roleFallbackProfiles({ ...codex, reasoningEffort: 'low' }, role), [free]);
  });

  it('gives an unrelated explicit target no fallback', () => {
    let role = { rotation_mode: 'error_fallback', profiles: [codex, free] };
    assert.deepEqual(roleFallbackProfiles({ provider: 'claude', model: 'x' }, role), []);
  });

  it('gives nothing when the role does not rotate on error or has one profile', () => {
    assert.deepEqual(roleFallbackProfiles(codex, { rotation_mode: 'round_robin', profiles: [codex, free] }), []);
    assert.deepEqual(roleFallbackProfiles(codex, { profiles: [codex] }), []);
    assert.deepEqual(roleFallbackProfiles(codex, null), []);
  });
});

describe('group tolerances', () => {
  it('keeps positive integers only and lets a role override its group', async () => {
    let { normalizeTolerances, resolveGroupRole } = await import('../src/tools/groups.js');
    assert.deepEqual(normalizeTolerances({ maxAttempts: 4, backoffMs: -1, bad: 3, maxBackoffMs: '9' }), { maxAttempts: 4, maxBackoffMs: 9 });
    assert.equal(normalizeTolerances({}), null);
    let group = { tolerances: { maxAttempts: 3, backoffMs: 1000 }, roles: { orchestrate: { tolerances: { maxAttempts: 8 } } } };
    assert.deepEqual(resolveGroupRole(group, 'orchestrate').tolerances, { maxAttempts: 8, backoffMs: 1000 });
    assert.deepEqual(resolveGroupRole(group, 'execute').tolerances, { maxAttempts: 3, backoffMs: 1000 });
  });
});

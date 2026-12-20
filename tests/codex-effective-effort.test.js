import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { effortCheck, readCodexEffectiveEffort } from '../src/runner/codex-effective-effort.js';
import { groupRouteReasoningEffort } from '../src/tools/groups.js';
import { reasoningEffortSource } from '../src/runner/reasoning-effort.js';

const THREAD = '01a280a8-6ac2-7562-a0ec-ef8b968cd62e';

function codexHomeWith(content) {
  let home = mkdtempSync(join(tmpdir(), 'codex-home-'));
  let dir = join(home, 'sessions', '2026', '12', '16');
  mkdirSync(dir, { recursive: true });
  if (content !== null) writeFileSync(join(dir, `rollout-2026-12-16T18-00-50-${THREAD}.jsonl`), content);
  return home;
}

describe('readCodexEffectiveEffort', () => {
  it('reads the effort of the last turn context in the thread session file', () => {
    let lines = [
      { type: 'session_meta', payload: { id: THREAD } },
      { type: 'turn_context', payload: { effort: 'low', model: 'm' } },
      { type: 'turn_context', payload: { effort: 'high', model: 'm' } },
    ].map(record => JSON.stringify(record)).join('\n');
    assert.equal(readCodexEffectiveEffort(THREAD, { codexHome: codexHomeWith(lines) }), 'high');
  });

  it('is null when the session file is missing', () => {
    assert.equal(readCodexEffectiveEffort(THREAD, { codexHome: codexHomeWith(null) }), null);
    assert.equal(readCodexEffectiveEffort(THREAD, { codexHome: join(tmpdir(), 'no-such-codex-home') }), null);
  });

  it('is null for a malformed file, a file without effort and a bad thread id', () => {
    assert.equal(readCodexEffectiveEffort(THREAD, { codexHome: codexHomeWith('{"type":"turn_context"\nnot json') }), null);
    assert.equal(readCodexEffectiveEffort(THREAD, { codexHome: codexHomeWith('{"type":"turn_context","payload":{}}') }), null);
    assert.equal(readCodexEffectiveEffort('../x', { codexHome: codexHomeWith('') }), null);
    assert.equal(readCodexEffectiveEffort(null), null);
  });
});

describe('effortCheck', () => {
  it('never fills the effective effort from the requested one', () => {
    assert.deepEqual(effortCheck('high', null), { requested: 'high', effective: null, mismatch: false });
  });

  it('flags a requested/effective mismatch', () => {
    assert.equal(effortCheck('high', 'low').mismatch, true);
    assert.equal(effortCheck('high', 'high').mismatch, false);
  });
});

describe('reasoningEffortSource', () => {
  let group = { reasoningEffort: 'medium', profiles: [{ provider: 'codex', model: 'm1', reasoningEffort: 'high' }] };

  it('names the role profile, the group or the task as the source', () => {
    assert.equal(reasoningEffortSource({}, { provider: 'codex', model: 'm1', reasoningEffort: 'high' }, group), 'profile');
    assert.equal(reasoningEffortSource({}, { provider: 'codex', model: 'm2', reasoningEffort: 'medium' }, group), 'group');
    assert.equal(reasoningEffortSource({ reasoningEffort: 'low' }, { provider: 'codex', reasoningEffort: 'low' }, group), 'task');
  });
});

describe('groupRouteReasoningEffort', () => {
  let group = {
    reasoningEffort: 'medium',
    profiles: [
      { provider: 'codex', model: 'm-high', reasoningEffort: 'high' },
      { provider: 'codex', model: 'm-low', reasoningEffort: 'low' },
      { provider: 'claude', model: 'c1' },
    ],
  };

  it('binds the effort of the role profile that runs the route', () => {
    assert.equal(groupRouteReasoningEffort(group, { provider: 'codex', model: 'm-low' }), 'low');
    assert.equal(groupRouteReasoningEffort(group, { provider: 'codex', model: 'm-high' }), 'high');
  });

  it('falls back to the group effort and to null', () => {
    assert.equal(groupRouteReasoningEffort(group, { provider: 'claude', model: 'c1' }), 'medium');
    assert.equal(groupRouteReasoningEffort({ profiles: [] }, { provider: 'codex', model: 'x' }), null);
    assert.equal(groupRouteReasoningEffort(null, { provider: 'codex' }), null);
  });
});

describe('the effort of a Portal route', () => {
  it('keeps the source the Portal named unless the task overrides the effort', () => {
    let portalRoute = { reasoningEffort: 'low', reasoningEffortSource: 'group team' };
    assert.equal(reasoningEffortSource({}, { reasoningEffort: 'low' }, null, portalRoute), 'group team');
    assert.equal(reasoningEffortSource({ reasoningEffort: 'high' }, { reasoningEffort: 'high' }, null, portalRoute), 'task');
  });
});

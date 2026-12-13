// The task scope the Agent Portal resolves at intake (agent-access.js TaskScope): Agent Pool validates it,
// denies its files in the run guard together with the current config, and hands it to a consultation of the
// task read-only.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { accessOfTaskScope, consultationScope, googleShellRefusal, taskScopeOf } from '../src/runner/agent-access.js';
import { claudeRunGuard } from '../src/runner/claude-run-guard.js';

const TRACKER = 'tracker-sheet-0000000001';
const SCOPE = {
  schema: 'task-scope/v1',
  enforced: true,
  role: 'backend-engineer',
  stage: 'execute',
  projectId: 'demo',
  workItemId: 'card-1',
  taskFiles: ['task-brief-doc-00000001'],
  allow: {
    files: [],
    folders: ['team-memory-folder-0001'],
  },
  write: ['docs'],
  deny: [TRACKER],
  readOnly: false,
  revisionGuard: true,
  fingerprint: 'f1',
};

describe('task scope in Agent Pool', () => {
  it('accepts only a task scope and drops writes of a read-only one', () => {
    assert.equal(taskScopeOf(null), null);
    assert.equal(taskScopeOf({ schema: 'other', fingerprint: 'x' }), null);
    assert.equal(taskScopeOf({ ...SCOPE, fingerprint: 5 }), null);
    assert.deepEqual(taskScopeOf({ ...SCOPE, readOnly: true }).write, []);
    assert.deepEqual(taskScopeOf(SCOPE).deny, [TRACKER]);
  });

  it('guards the run with the scope denied files and the current config together', () => {
    let off = { enforced: false, deniedIds: [] };
    let access = accessOfTaskScope(taskScopeOf(SCOPE), off);
    assert.deepEqual(access, { enforced: true, deniedIds: [TRACKER] });
    let guard = claudeRunGuard({ stage: 'execute', access });
    assert.match(googleShellRefusal(`grep ${TRACKER} notes.txt`, guard.access), /names tracker-sheet/);
    assert.deepEqual(accessOfTaskScope(null, off), off);
    let later = accessOfTaskScope(taskScopeOf(SCOPE), { enforced: true, deniedIds: ['another-denied-doc-01'] });
    assert.deepEqual(later.deniedIds, [TRACKER, 'another-denied-doc-01']);
  });

  it('gives a consultation the initiator scope, read-only', () => {
    let peer = consultationScope(taskScopeOf(SCOPE), 'peer-reviewer');
    assert.equal(peer.role, 'peer-reviewer');
    assert.equal(peer.stage, 'consult');
    assert.deepEqual(peer.write, []);
    assert.equal(peer.readOnly, true);
    assert.equal(peer.parentFingerprint, 'f1');
    assert.deepEqual(peer.allow, SCOPE.allow);
    assert.equal(consultationScope(null, 'peer-reviewer'), null);
  });
});

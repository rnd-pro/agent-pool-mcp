import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { CRITICAL_ERRORS, isCriticalError } from '../src/runner/critical-errors.js';

describe('critical error list', () => {
  it('names auth_mode, paid_credits and model_unauthorized with a reason each', () => {
    assert.deepEqual(Object.keys(CRITICAL_ERRORS).sort(), ['auth_mode', 'model_unauthorized', 'paid_credits']);
    for (let reason of Object.values(CRITICAL_ERRORS)) assert.ok(reason.length > 20);
  });

  it('does not treat usage limits, missing capacity or failed runs as critical', () => {
    for (let id of ['quota', 'capacity', 'host_cpu', 'concurrency', 'run_failed', 'audit_failed', 'constructor']) {
      assert.equal(isCriticalError(id), false, id);
    }
  });

  it('is frozen so no caller can add or change an entry at runtime', () => {
    assert.equal(Object.isFrozen(CRITICAL_ERRORS), true);
  });
});

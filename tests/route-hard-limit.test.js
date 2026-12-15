import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { runCeilingSeconds, withRouteHardLimit } from '../src/runner/config.js';

const config = {
  limits: {
    timeout: 600,
    hardTimeoutMultiplier: 2,
    hardTimeoutMax: 1800,
  },
};

describe('route hard limit: every runner caps its hard limit at the route', () => {
  it('lowers the runner hard limit to the route hard limit', () => {
    assert.equal(withRouteHardLimit(config, 1200).limits.hardTimeoutMax, 1200);
  });

  it('never raises the runner hard limit above its own cap', () => {
    assert.equal(withRouteHardLimit(config, 5000).limits.hardTimeoutMax, 1800);
  });

  it('keeps the runner cap when the route names no hard limit', () => {
    assert.equal(withRouteHardLimit(config, null), config);
    assert.equal(withRouteHardLimit(config, 0).limits.hardTimeoutMax, 1800);
  });

  it('the ceiling of a capped run is the route hard limit times the multiplier', () => {
    assert.equal(runCeilingSeconds(withRouteHardLimit(config, 1200).limits.hardTimeoutMax, config), 2400);
  });
});

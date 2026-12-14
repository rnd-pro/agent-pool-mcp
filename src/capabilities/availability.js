/**
 * Availability of capability resources from local checks only: the adapter is known, the binary exists,
 * the CLI login is a subscription where the policy requires it, a stub-only paid route points at a local
 * stub. No check generates, synthesizes, transcribes or calls a paid endpoint. Results are cached briefly
 * per resource definition, so a burst of invocations probes once.
 *
 * @module agent-pool/capabilities/availability
 */
import { ADAPTERS } from './adapters/index.js';
import { sha256Of } from './contract.js';

const CACHE_MS = 60_000;
const cache = new Map();

/**
 * @param {import('./policy.js').CapabilityPolicy} policy
 * @param {object} [options]
 * @param {Record<string, import('./adapters/index.js').CapabilityAdapter>} [options.adapters]
 * @param {string|null} [options.capability] only resources offering this capability
 * @param {object} [options.probe] options for adapter probes (an injected exec in tests)
 * @param {boolean} [options.fresh] skip the cache
 * @param {() => number} [options.now]
 * @returns {Promise<Record<string, import('./resolve.js').Availability & {checkedAt: string}>>}
 */
export async function checkAvailability(policy, { adapters = ADAPTERS, capability = null, probe = {}, fresh = false, now = Date.now } = {}) {
  /** @type {Record<string, any>} */
  let states = {};
  let resources = Object.values(policy.resources).filter(resource => !capability || resource.capabilities.includes(capability));
  await Promise.all(resources.map(async (resource) => {
    let adapter = adapters[resource.adapter];
    if (!adapter) {
      states[resource.id] = {
        available: false,
        reason: 'adapter_unknown',
        checkedAt: new Date(now()).toISOString(),
      };
      return;
    }
    let cacheKey = `${resource.adapter}:${sha256Of(resource)}`;
    let cached = cache.get(cacheKey);
    if (!fresh && cached && now() - cached.at < CACHE_MS) {
      states[resource.id] = cached.value;
      return;
    }
    let value;
    try {
      value = {
        ...(await adapter.availability(resource, probe)),
        checkedAt: new Date(now()).toISOString(),
      };
    } catch {
      value = {
        available: false,
        reason: 'probe_failed',
        checkedAt: new Date(now()).toISOString(),
      };
    }
    cache.set(cacheKey, {
      at: now(),
      value,
    });
    states[resource.id] = value;
  }));
  return states;
}

/**
 * @param {Record<string, import('./resolve.js').Availability>} states
 * @returns {(resource: import('./policy.js').CapabilityResource) => import('./resolve.js').Availability}
 */
export function availabilityFrom(states) {
  return resource => states[resource.id] ?? {
    available: false,
    reason: 'not_checked',
  };
}

/** Drop cached probe results (tests). */
export function clearAvailabilityCache() {
  cache.clear();
}

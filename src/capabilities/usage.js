/**
 * Day counters per capability resource: requests per day for every resource with a daily limit, and for
 * a paid resource the USD reserved before each call against its authorization (per request and per day).
 * The counters use the slot ledger's lock and file format in their own directory beside the ledger, so
 * they never change the agent slots or the operation leases.
 *
 * @module agent-pool/capabilities/usage
 */
import path from 'node:path';

import { SlotLedger } from '../runner/slot-ledger.js';
import { capabilityError } from './contract.js';

export const USAGE_DIR = 'capability-usage';

/**
 * @param {string} ledgerDir
 * @returns {SlotLedger}
 */
export function usageLedger(ledgerDir) {
  return new SlotLedger({ dir: path.join(ledgerDir, USAGE_DIR) });
}

/**
 * @param {number} now
 * @returns {string} UTC day
 */
function dayOf(now) {
  return new Date(now).toISOString().slice(0, 10);
}

/**
 * Reserve one request (and its price for a paid resource) before the dispatch.
 *
 * @param {SlotLedger} ledger
 * @param {import('./policy.js').CapabilityResource} resource
 * @param {number} [now]
 * @returns {Promise<{ok: boolean, reservation?: {day: string, usd: number, requests: number, usdToday: number}, refusal?: object}>}
 */
export async function reserveUsage(ledger, resource, now = Date.now()) {
  let day = dayOf(now);
  return ledger.transaction((ledgerData) => {
    let data = /** @type {any} */ (ledgerData);
    data.usage ??= {};
    let byDay = data.usage[resource.id] ?? {};
    let entry = byDay[day] ?? {
      requests: 0,
      usd: 0,
    };
    let price = resource.cost === 'paid' ? resource.priceUsdPerRequest ?? 0 : 0;
    if (resource.limits.perDay !== null && entry.requests >= resource.limits.perDay) {
      return {
        ok: false,
        refusal: capabilityError('quota_exhausted', `${resource.id} reached its ${resource.limits.perDay} requests for ${day}.`, {
          day,
          requests: entry.requests,
        }),
      };
    }
    if (resource.cost === 'paid') {
      let authorization = resource.authorization;
      if (price > authorization.maxUsdPerRequest) {
        return {
          ok: false,
          refusal: capabilityError('quota_exhausted', `A ${resource.id} request reserves USD ${price}, above its USD ${authorization.maxUsdPerRequest} per request.`, {
            day,
            price,
          }),
        };
      }
      if (entry.usd + price > authorization.maxUsdPerDay + 1e-9) {
        return {
          ok: false,
          refusal: capabilityError('quota_exhausted', `${resource.id} would exceed its USD ${authorization.maxUsdPerDay} for ${day} (reserved ${entry.usd}).`, {
            day,
            reservedUsd: entry.usd,
            price,
          }),
        };
      }
    }
    entry.requests += 1;
    entry.usd = Math.round((entry.usd + price) * 1e6) / 1e6;
    data.usage[resource.id] = {
      [day]: entry,
    };
    return {
      ok: true,
      reservation: {
        day,
        usd: price,
        requests: entry.requests,
        usdToday: entry.usd,
      },
    };
  });
}

/**
 * @param {SlotLedger} ledger
 * @returns {Promise<Record<string, Record<string, {requests: number, usd: number}>>>}
 */
export async function readUsage(ledger) {
  return ledger.transaction(data => structuredClone(/** @type {any} */ (data).usage ?? {}));
}

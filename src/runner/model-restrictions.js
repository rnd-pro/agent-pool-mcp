/**
 * Model restrictions of the routing policy, set by the installation owner:
 * - `disabledModels`: model families, aliases or id prefixes (`fable`) no launch may use, also not as a
 *   Claude Code fallback, default or sub-agent model (claude-run-guard.js passes the allowed list);
 * - `premiumStages`: a standing authorization of a premium model for a stage (an independent audit on
 *   Opus), so the stage's cards need no authorization record of their own; allowPremium still has to be on.
 *
 * @module agent-pool/runner/model-restrictions
 */

import { objectOrEmpty } from './delegation-limits.js';

/**
 * @typedef {object} ModelRestrictions
 * @property {string[]} disabledModels lower-case families, aliases or id prefixes
 * @property {Record<string, {approvedBy: string, reason: string}>} premiumStages
 */

/** @returns {ModelRestrictions} */
export function builtInModelRestrictions() {
  return {
    disabledModels: [],
    premiumStages: {},
  };
}

/**
 * @param {ModelRestrictions} base
 * @param {Record<string, unknown>} next the policy override
 * @returns {ModelRestrictions}
 */
export function mergeModelRestrictions(base, next) {
  let disabled = Array.isArray(next.disabledModels)
    ? next.disabledModels.filter(entry => typeof entry === 'string' && entry.trim()).map(entry => entry.trim().toLowerCase())
    : base.disabledModels;
  let premiumStages = Object.entries(objectOrEmpty(next.premiumStages))
    .map(([stage, record]) => [stage, objectOrEmpty(record)])
    .filter(([stage, record]) => stage && String(record.approvedBy ?? '').trim() && String(record.reason ?? '').trim())
    .map(([stage, record]) => [stage, {
      approvedBy: String(record.approvedBy).trim(),
      reason: String(record.reason).trim(),
    }]);
  return {
    disabledModels: [...new Set(disabled)],
    premiumStages: {
      ...base.premiumStages,
      ...Object.fromEntries(premiumStages),
    },
  };
}

/**
 * Whether a model is disabled: an entry is the whole id or alias, its prefix, or one of its dash-separated
 * parts (`fable` matches `claude-fable-5-2`).
 *
 * @param {string|null|undefined} model
 * @param {ModelRestrictions} policy
 * @returns {boolean}
 */
export function isModelDisabled(model, policy) {
  let id = String(model ?? '').trim().toLowerCase();
  if (!id) return false;
  let parts = id.split('-');
  return (policy.disabledModels ?? []).some(entry => id === entry || id.startsWith(`${entry}-`) || parts.includes(entry));
}

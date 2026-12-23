/**
 * Model restrictions of the routing policy, set by the installation owner:
 * - `disabledModels`: model families, aliases or id prefixes (`fable`) no launch may use, also not as a
 *   Claude Code fallback, default or sub-agent model (claude-run-guard.js passes the allowed list);
 * - `premiumStages`: a standing authorization of a premium model for a stage (an independent audit on
 *   Opus), so the stage's cards need no authorization record of their own; allowPremium still has to be on;
 * - `premiumRoles`: the same for one role, only in the listed stages and with the listed exact models. It
 *   applies to the role the Portal's board resolved for the run (`approvalRole` of the route).
 *
 * @module agent-pool/runner/model-restrictions
 */

import { objectOrEmpty } from './delegation-limits.js';

/**
 * @typedef {object} ModelRestrictions
 * @property {string[]} disabledModels lower-case families, aliases or id prefixes
 * @property {Record<string, StandingApproval>} premiumStages
 * @property {Record<string, StandingApproval & {stages: string[], models: string[]}>} premiumRoles
 *
 * @typedef {{approvedBy: string, reason: string, decision?: string}} StandingApproval
 */

/** @returns {ModelRestrictions} */
export function builtInModelRestrictions() {
  return {
    disabledModels: [],
    premiumStages: {},
    premiumRoles: {},
  };
}

const EXACT_ID = /^[\w.:/-]+$/;

function filledText(value) {
  return typeof value === 'string' && Boolean(value.trim());
}

/**
 * Every problem of a `premiumRoles` setting by role. The policy reader drops a role with a problem and the
 * Portal's policy editor reports it.
 *
 * @param {unknown} value raw `premiumRoles`
 * @returns {Record<string, string[]>}
 */
export function premiumRoleErrors(value) {
  let errors = Object.create(null);
  for (let [role, entry] of Object.entries(objectOrEmpty(value))) {
    let record = objectOrEmpty(entry);
    let found = [];
    if (!EXACT_ID.test(role) || role === '__proto__') found.push('the role must be an exact agent slug');
    for (let field of ['stages', 'models']) {
      let list = record[field];
      if (!Array.isArray(list) || !list.length || list.some(id => typeof id !== 'string' || !EXACT_ID.test(id))) {
        found.push(`${field} must be a list of exact ids`);
      }
    }
    for (let field of ['approvedBy', 'reason', 'decision']) {
      if (!filledText(record[field])) found.push(`${field} must be a text`);
    }
    if (found.length) errors[role] = found;
  }
  return errors;
}

/**
 * The standing approval of a role, or null unless role, stage and exact model all match.
 *
 * @param {ModelRestrictions} policy
 * @param {{role: string|null, stage: string, model: string}} run
 * @returns {StandingApproval|null}
 */
export function roleApproval(policy, { role, stage, model }) {
  if (!role || !Object.hasOwn(policy.premiumRoles ?? {}, role)) return null;
  let entry = policy.premiumRoles[role];
  return entry.stages.includes(stage) && entry.models.includes(model) ? entry : null;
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
      ...(filledText(record.decision) ? { decision: record.decision.trim() } : {}),
    }]);
  let roles = objectOrEmpty(next.premiumRoles);
  let invalidRoles = premiumRoleErrors(roles);
  return {
    disabledModels: [...new Set(disabled)],
    premiumStages: {
      ...base.premiumStages,
      ...Object.fromEntries(premiumStages),
    },
    premiumRoles: {
      ...base.premiumRoles,
      ...Object.fromEntries(Object.entries(roles).filter(([role]) => !Object.hasOwn(invalidRoles, role))),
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

/**
 * The workflow capability policy: `agentPortal.capabilities` in agent-portal.json, beside the agent model
 * routing and the host resources. Portal owns and edits it; Agent Pool reads it on every invocation.
 *
 * - `costCeiling`: the highest cost class any route may use (default `subscription`).
 * - `credentials`: one secret-store reference per media provider (`keychain:<item>`), never a value.
 * - `resources`: the ways to perform capabilities (kind, adapter, provider, model, cost class, limits,
 *   operation profile; a paid resource carries its own authorization record).
 * - `contracts`: custom capabilities (`custom.<ns>.<name>`) with their schemas.
 * - `extensions`: descriptor files of capabilities that plug in with their own adapter (extensions.js).
 * - `roleGrants`: per role, the capabilities it is granted (`grant`) and those whose approval requests it
 *   may decide for other tasks (`decide`). Only a role grant or a decided approval authorizes a capability
 *   (grant.js); the layers below only select and limit.
 * - layers `global`, `projects[id]`, `workflows[id].defaults`, `workflows[id].steps[step]`: per capability
 *   (or `*` for all) a selection (resource, pin, fallback, quality, priority) and ceilings (allow, maxCost,
 *   roles, effects). Resolution is in resolve.js.
 *
 * @module agent-pool/capabilities/policy
 */
import { readPortalConfig } from '../runtime/paths.js';
import { COST_CLASSES, CUSTOM_CAPABILITY_RE, EFFECTS, RESOURCE_KINDS, contractOf } from './contract.js';
import { readExtensions } from './extensions.js';
import { isSecretRef } from './secret-store.js';

export const DEFAULT_COST_CEILING = 'subscription';
export const RESOURCE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const LAYER_KEY_RE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const SECRET_FIELD_RE = /^(api[-_]?key|key|token|secret|password|authorization|bearer|credential[-_]?value)$/i;
const SELECTION_FIELDS = Object.freeze([
  'resource',
  'pin',
  'fallback',
  'fallbackOnPin',
  'allow',
  'maxCost',
  'roles',
  'effects',
  'quality',
  'priority',
  'override',
]);
export const QUALITY_LEVELS = Object.freeze([
  'draft',
  'standard',
  'high',
]);

/**
 * @typedef {object} PaidAuthorization
 * @property {string} approvedBy
 * @property {string} approvedAt ISO date
 * @property {number} maxUsdPerDay
 * @property {number} maxUsdPerRequest
 */

/**
 * @typedef {object} CapabilityResource
 * @property {string} id
 * @property {string[]} capabilities
 * @property {string} kind
 * @property {string} adapter
 * @property {string|null} provider
 * @property {string|null} model
 * @property {string|null} version
 * @property {'free'|'subscription'|'paid'} cost
 * @property {{mode: 'subscription'|'any'}|null} auth
 * @property {string|null} credential provider name in `credentials`
 * @property {PaidAuthorization|null} authorization
 * @property {number|null} priceUsdPerRequest
 * @property {string} operationProfile
 * @property {{concurrency: number, perDay: number|null, timeoutS: number}} limits
 * @property {number} retries
 * @property {boolean} enabled
 * @property {Record<string, unknown>} options adapter settings
 */

/**
 * @typedef {object} CapabilityPolicy
 * @property {'free'|'subscription'|'paid'} costCeiling
 * @property {Record<string, string>} credentials
 * @property {Record<string, CapabilityResource>} resources
 * @property {Record<string, import('./contract.js').CapabilityContract>} contracts
 * @property {import('./extensions.js').ExtensionSet} extensions
 * @property {Record<string, {grant: string[], decide: string[]}>} roleGrants
 * @property {Record<string, object>} global
 * @property {Record<string, Record<string, object>>} projects
 * @property {Record<string, {defaults: Record<string, object>, steps: Record<string, Record<string, object>>}>} workflows
 */

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function stringList(value) {
  return Array.isArray(value) ? [...new Set(value.map(item => String(item ?? '').trim()).filter(Boolean))] : null;
}

function wholeNumber(value, fallback, min, max) {
  let number = Number(value);
  return Number.isInteger(number) && number >= min && number <= max ? number : fallback;
}

/**
 * @param {string} id
 * @param {Record<string, any>} value
 * @returns {CapabilityResource}
 */
function resourceOf(id, value) {
  let cost = COST_CLASSES.includes(value.cost) ? value.cost : 'paid';
  let limits = isObject(value.limits) ? value.limits : {};
  return {
    id,
    capabilities: stringList(value.capabilities) ?? [],
    kind: RESOURCE_KINDS.includes(value.kind) ? value.kind : 'mock',
    adapter: String(value.adapter ?? ''),
    provider: value.provider ? String(value.provider) : null,
    model: value.model ? String(value.model) : null,
    version: value.version ? String(value.version) : null,
    cost,
    auth: isObject(value.auth) ? {
      mode: value.auth.mode === 'any' ? 'any' : 'subscription',
    } : null,
    credential: value.credential ? String(value.credential) : null,
    authorization: isObject(value.authorization) ? {
      approvedBy: String(value.authorization.approvedBy ?? ''),
      approvedAt: String(value.authorization.approvedAt ?? ''),
      maxUsdPerDay: Number(value.authorization.maxUsdPerDay),
      maxUsdPerRequest: Number(value.authorization.maxUsdPerRequest),
    } : null,
    priceUsdPerRequest: Number.isFinite(Number(value.priceUsdPerRequest)) && value.priceUsdPerRequest !== null
      ? Number(value.priceUsdPerRequest)
      : null,
    operationProfile: value.operationProfile ? String(value.operationProfile) : 'light-test',
    limits: {
      concurrency: wholeNumber(limits.concurrency, 1, 1, 32),
      perDay: limits.perDay === undefined || limits.perDay === null ? null : wholeNumber(limits.perDay, null, 1, 100_000),
      timeoutS: wholeNumber(limits.timeoutS, 900, 1, 86_400),
    },
    // Paid calls are never repeated automatically: a lost answer may still have been billed.
    retries: cost === 'paid' ? 0 : wholeNumber(value.retries, 1, 0, 3),
    enabled: value.enabled !== false,
    options: isObject(value.options) ? value.options : {},
  };
}

function layerOf(value) {
  /** @type {Record<string, any>} */
  let layer = {};
  for (let [key, entry] of Object.entries(isObject(value) ? value : {})) {
    if (isObject(entry)) layer[key] = entry;
  }
  return layer;
}

/**
 * The effective capability policy of a raw `agentPortal.capabilities` value.
 *
 * @param {unknown} configured
 * @returns {CapabilityPolicy}
 */
export function resolveCapabilityPolicy(configured) {
  let value = isObject(configured) ? /** @type {Record<string, any>} */ (configured) : {};
  /** @type {Record<string, any>} */
  let resources = {};
  for (let [id, resource] of Object.entries(isObject(value.resources) ? value.resources : {})) {
    if (RESOURCE_ID_RE.test(id) && isObject(resource)) resources[id] = resourceOf(id, resource);
  }
  /** @type {Record<string, any>} */
  let credentials = {};
  for (let [provider, ref] of Object.entries(isObject(value.credentials) ? value.credentials : {})) {
    if (isSecretRef(ref)) credentials[provider] = ref;
  }
  let extensions = readExtensions(value.extensions);
  /** @type {Record<string, any>} */
  let contracts = {
    ...extensions.contracts,
  };
  for (let [name, contract] of Object.entries(isObject(value.contracts) ? value.contracts : {})) {
    if (CUSTOM_CAPABILITY_RE.test(name) && isObject(contract) && !Object.hasOwn(extensions.contracts, name)) {
      contracts[name] = {
        effect: contract.effect === 'write' ? 'write' : 'read',
        input: isObject(contract.input) ? contract.input : { type: 'object' },
        output: isObject(contract.output) ? contract.output : { type: 'object' },
        description: contract.description ? String(contract.description) : '',
      };
    }
  }
  /** @type {Record<string, {grant: string[], decide: string[]}>} */
  let roleGrants = {};
  for (let [role, grants] of Object.entries(isObject(value.roleGrants) ? value.roleGrants : {})) {
    if (!LAYER_KEY_RE.test(role) || !isObject(grants)) continue;
    roleGrants[role] = {
      grant: stringList(grants.grant) ?? [],
      decide: stringList(grants.decide) ?? [],
    };
  }
  /** @type {Record<string, any>} */
  let projects = {};
  for (let [id, layer] of Object.entries(isObject(value.projects) ? value.projects : {})) projects[id] = layerOf(layer);
  /** @type {Record<string, any>} */
  let workflows = {};
  for (let [id, workflow] of Object.entries(isObject(value.workflows) ? value.workflows : {})) {
    /** @type {Record<string, any>} */
    let steps = {};
    for (let [step, layer] of Object.entries(isObject(workflow?.steps) ? workflow.steps : {})) steps[step] = layerOf(layer);
    workflows[id] = {
      defaults: layerOf(workflow?.defaults),
      steps,
    };
  }
  return {
    costCeiling: COST_CLASSES.includes(value.costCeiling) ? value.costCeiling : DEFAULT_COST_CEILING,
    credentials,
    resources,
    contracts,
    extensions,
    roleGrants,
    global: layerOf(value.global),
    projects,
    workflows,
  };
}

/**
 * Paths of string values stored under secret-like field names (a raw credential in the config).
 *
 * @param {unknown} value
 * @param {string} at
 * @returns {string[]}
 */
function secretValuePaths(value, at) {
  if (Array.isArray(value)) return value.flatMap((item, index) => secretValuePaths(item, `${at}[${index}]`));
  if (!isObject(value)) return [];
  return Object.entries(value).flatMap(([key, item]) => {
    if (SECRET_FIELD_RE.test(key) && typeof item === 'string' && item) return [`${at}.${key}`];
    return secretValuePaths(item, `${at}.${key}`);
  });
}

function authorizationErrors(authorization, at) {
  if (authorization === undefined || authorization === null) return [];
  if (!isObject(authorization)) return [`${at}: must be an object`];
  let errors = [];
  if (!String(authorization.approvedBy ?? '').trim()) errors.push(`${at}.approvedBy: required`);
  if (Number.isNaN(Date.parse(String(authorization.approvedAt ?? '')))) errors.push(`${at}.approvedAt: must be a date`);
  let perDay = Number(authorization.maxUsdPerDay);
  let perRequest = Number(authorization.maxUsdPerRequest);
  if (!(perDay > 0)) errors.push(`${at}.maxUsdPerDay: must be above 0`);
  if (!(perRequest > 0)) errors.push(`${at}.maxUsdPerRequest: must be above 0`);
  if (perDay > 0 && perRequest > perDay) errors.push(`${at}.maxUsdPerRequest: must not exceed maxUsdPerDay`);
  return errors;
}

function selectionErrors(entry, at, policy) {
  let errors = [];
  for (let key of Object.keys(entry)) {
    if (!SELECTION_FIELDS.includes(key)) errors.push(`${at}.${key}: unknown setting`);
  }
  for (let field of ['resource']) {
    if (entry[field] !== undefined && !Object.hasOwn(policy.resources, entry[field])) errors.push(`${at}.${field}: unknown resource "${entry[field]}"`);
  }
  if (entry.pin !== undefined) {
    let [resource] = String(entry.pin).split('@');
    if (!Object.hasOwn(policy.resources, resource)) errors.push(`${at}.pin: unknown resource "${resource}"`);
  }
  for (let field of ['fallback', 'allow']) {
    if (entry[field] === undefined) continue;
    if (!Array.isArray(entry[field])) {
      errors.push(`${at}.${field}: must be a list`);
      continue;
    }
    for (let id of entry[field]) {
      if (!Object.hasOwn(policy.resources, id)) errors.push(`${at}.${field}: unknown resource "${id}"`);
    }
  }
  if (entry.maxCost !== undefined && !COST_CLASSES.includes(entry.maxCost)) errors.push(`${at}.maxCost: must be one of ${COST_CLASSES.join(', ')}`);
  if (entry.effects !== undefined && (!Array.isArray(entry.effects) || entry.effects.some(effect => !EFFECTS.includes(effect)))) {
    errors.push(`${at}.effects: must list ${EFFECTS.join(' or ')}`);
  }
  if (entry.roles !== undefined && !Array.isArray(entry.roles)) errors.push(`${at}.roles: must be a list`);
  if (entry.quality !== undefined && !QUALITY_LEVELS.includes(entry.quality)) errors.push(`${at}.quality: must be one of ${QUALITY_LEVELS.join(', ')}`);
  if (entry.priority !== undefined && !Number.isInteger(entry.priority)) errors.push(`${at}.priority: must be a whole number`);
  if (entry.fallbackOnPin !== undefined && typeof entry.fallbackOnPin !== 'boolean') errors.push(`${at}.fallbackOnPin: must be true or false`);
  if (entry.override !== undefined && (!isObject(entry.override) || !String(entry.override.approvedBy ?? '').trim() || !String(entry.override.reason ?? '').trim())) {
    errors.push(`${at}.override: needs approvedBy and reason`);
  }
  return errors;
}

function layerErrors(layer, at, policy) {
  let errors = [];
  for (let [key, entry] of Object.entries(isObject(layer) ? layer : {})) {
    if (key !== '*' && !contractOf(key, policy.contracts)) errors.push(`${at}.${key}: unknown capability`);
    if (!isObject(entry)) errors.push(`${at}.${key}: must be an object`);
    else errors.push(...selectionErrors(entry, `${at}.${key}`, policy));
  }
  return errors;
}

function roleGrantErrors(value, policy) {
  if (value === undefined) return [];
  if (!isObject(value)) return ['capabilities.roleGrants: must be an object of roles'];
  let errors = [];
  for (let [role, grants] of Object.entries(value)) {
    let at = `capabilities.roleGrants.${role}`;
    if (!LAYER_KEY_RE.test(role)) errors.push(`${at}: invalid role name`);
    if (!isObject(grants)) {
      errors.push(`${at}: must be an object with grant and decide lists`);
      continue;
    }
    for (let key of Object.keys(grants)) {
      if (!['grant', 'decide'].includes(key)) errors.push(`${at}.${key}: unknown setting`);
    }
    for (let field of ['grant', 'decide']) {
      if (grants[field] === undefined) continue;
      if (!Array.isArray(grants[field])) {
        errors.push(`${at}.${field}: must be a list`);
        continue;
      }
      for (let capability of grants[field]) {
        if (!contractOf(capability, policy.contracts)) errors.push(`${at}.${field}: unknown capability "${capability}"`);
      }
    }
  }
  return errors;
}

/**
 * Problems of a configured `agentPortal.capabilities` value (for the editor and for intake).
 *
 * @param {unknown} configured
 * @param {object} [options]
 * @param {string[]} [options.adapters] registered adapter names (the policy's extension adapters are added)
 * @returns {string[]}
 */
export function capabilityPolicyErrors(configured, { adapters = null } = {}) {
  if (configured === undefined || configured === null) return [];
  if (!isObject(configured)) return ['capabilities: must be an object'];
  let value = /** @type {Record<string, any>} */ (configured);
  let policy = resolveCapabilityPolicy(value);
  let errors = secretValuePaths(value, 'capabilities').map(at => `${at}: holds a credential value; name a secret-store reference instead`);
  errors.push(...policy.extensions.problems);
  let knownAdapters = adapters ? [
    ...adapters,
    ...Object.keys(policy.extensions.adapters),
  ] : null;
  if (value.costCeiling !== undefined && !COST_CLASSES.includes(value.costCeiling)) errors.push(`capabilities.costCeiling: must be one of ${COST_CLASSES.join(', ')}`);
  for (let [provider, ref] of Object.entries(isObject(value.credentials) ? value.credentials : {})) {
    if (!isSecretRef(ref)) errors.push(`capabilities.credentials.${provider}: must be a reference such as keychain:<item name>`);
  }
  for (let name of Object.keys(isObject(value.contracts) ? value.contracts : {})) {
    if (!CUSTOM_CAPABILITY_RE.test(name)) errors.push(`capabilities.contracts.${name}: custom capabilities are named custom.<namespace>.<name>`);
    if (Object.hasOwn(policy.extensions.contracts, name)) errors.push(`capabilities.contracts.${name}: already declared by an extension`);
  }
  for (let [id, raw] of Object.entries(isObject(value.resources) ? value.resources : {})) {
    let at = `capabilities.resources.${id}`;
    if (!RESOURCE_ID_RE.test(id)) errors.push(`${at}: id must be lowercase letters, digits, dots and dashes`);
    if (!isObject(raw)) {
      errors.push(`${at}: must be an object`);
      continue;
    }
    if (!Array.isArray(raw.capabilities) || !raw.capabilities.length) errors.push(`${at}.capabilities: list at least one capability`);
    for (let capability of Array.isArray(raw.capabilities) ? raw.capabilities : []) {
      if (!contractOf(capability, policy.contracts)) errors.push(`${at}.capabilities: unknown capability "${capability}"`);
    }
    if (!RESOURCE_KINDS.includes(raw.kind)) errors.push(`${at}.kind: must be one of ${RESOURCE_KINDS.join(', ')}`);
    if (!raw.adapter) errors.push(`${at}.adapter: required`);
    else if (knownAdapters && !knownAdapters.includes(raw.adapter)) errors.push(`${at}.adapter: unknown adapter "${raw.adapter}"`);
    if (!COST_CLASSES.includes(raw.cost)) errors.push(`${at}.cost: must be one of ${COST_CLASSES.join(', ')}`);
    errors.push(...authorizationErrors(raw.authorization, `${at}.authorization`));
    if (raw.cost === 'paid' && raw.authorization && !(Number(raw.priceUsdPerRequest) > 0)) {
      errors.push(`${at}.priceUsdPerRequest: an authorized paid resource needs a price per request to reserve`);
    }
    if (raw.cost === 'paid' && raw.retries !== undefined && raw.retries !== 0) errors.push(`${at}.retries: paid resources are not retried`);
    if (raw.credential !== undefined && !Object.hasOwn(policy.credentials, raw.credential)) {
      errors.push(`${at}.credential: "${raw.credential}" is not in capabilities.credentials`);
    }
    if (raw.enabled !== undefined && typeof raw.enabled !== 'boolean') errors.push(`${at}.enabled: must be true or false`);
  }
  errors.push(...roleGrantErrors(value.roleGrants, policy));
  errors.push(...layerErrors(value.global, 'capabilities.global', policy));
  for (let [id, layer] of Object.entries(isObject(value.projects) ? value.projects : {})) {
    if (!LAYER_KEY_RE.test(id)) errors.push(`capabilities.projects.${id}: invalid project id`);
    errors.push(...layerErrors(layer, `capabilities.projects.${id}`, policy));
  }
  for (let [id, workflow] of Object.entries(isObject(value.workflows) ? value.workflows : {})) {
    if (!LAYER_KEY_RE.test(id)) errors.push(`capabilities.workflows.${id}: invalid workflow id`);
    errors.push(...layerErrors(workflow?.defaults, `capabilities.workflows.${id}.defaults`, policy));
    for (let [step, layer] of Object.entries(isObject(workflow?.steps) ? workflow.steps : {})) {
      errors.push(...layerErrors(layer, `capabilities.workflows.${id}.steps.${step}`, policy));
    }
  }
  return errors;
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {CapabilityPolicy}
 */
export function readCapabilityPolicy(env = process.env) {
  return resolveCapabilityPolicy(readPortalConfig(env)?.agentPortal?.capabilities);
}

/**
 * Provider availability as Claude Code reports it inside a run, and the checks built on it.
 *
 * Claude Code reports the login it uses (`system/init` `apiKeySource`: `none` for the subscription
 * login, else the API key source), the model of every assistant message, and its quota window
 * (`rate_limit_event`: status, reset time, utilization, and whether the run is drawing paid overage
 * credits). The latest report per provider is kept in the state home. Host admission refuses a launch
 * on an API key login (terminal until the owner removes the provider's record) or on paid credits
 * (until the reported window resets), per the policy's `auth`, and waits while the quota
 * window is rejected; a run aborts when its own init or quota report breaks the policy, and its
 * observed models are compared with its route afterwards.
 *
 * Measured, not enforceable before the first call: the quota state and paid-credit use of a window
 * that changes between runs, and model availability (Claude Code reports no model list).
 *
 * @module agent-pool/runner/provider-availability
 */

import fs from 'node:fs';
import path from 'node:path';
import { getPortalStatePath } from '../runtime/paths.js';
import { readModelRouting } from './model-routing.js';

/**
 * @typedef {object} RateLimitReport
 * @property {string|null} status allowed | allowed_warning | rejected
 * @property {number|null} resetsAt epoch seconds
 * @property {string|null} rateLimitType
 * @property {boolean} isUsingOverage
 * @property {string|null} overageStatus
 * @property {number|null} utilization 0..1 of the reported window
 *
 * @typedef {object} RunObservation
 * @property {string|null} apiKeySource
 * @property {string|null} initModel
 * @property {string[]} mainModels models of the main thread's assistant messages
 * @property {string[]} models every model the run used (assistant messages and the usage report)
 * @property {RateLimitReport|null} rateLimit
 *
 * @typedef {object} AvailabilityRecord
 * @property {string|null} apiKeySource
 * @property {RateLimitReport|null} rateLimit
 * @property {number} observedAt epoch ms
 */

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
function storeFile(env = process.env) {
  return env.AGENT_POOL_AVAILABILITY_FILE || getPortalStatePath('provider-availability.json');
}

function readStore(env) {
  try {
    let parsed = JSON.parse(fs.readFileSync(storeFile(env), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

/**
 * @param {object} info rate_limit_info of a rate_limit_event
 * @returns {RateLimitReport}
 */
function rateLimitReport(info = {}) {
  let windows = Object.values(info.unifiedWindows ?? {});
  let utilization = windows.map(window => Number(window?.utilization)).filter(Number.isFinite);
  return {
    status: typeof info.status === 'string' ? info.status : null,
    resetsAt: Number.isFinite(Number(info.resetsAt)) ? Number(info.resetsAt) : null,
    rateLimitType: typeof info.rateLimitType === 'string' ? info.rateLimitType : null,
    isUsingOverage: info.isUsingOverage === true,
    overageStatus: typeof info.overageStatus === 'string' ? info.overageStatus : null,
    utilization: utilization.length ? Math.max(...utilization) : null,
  };
}

/**
 * What one Claude Code run reported about its login, quota and models.
 *
 * @param {object[]} events stream-json events
 * @returns {RunObservation}
 */
export function claudeRunObservation(events = []) {
  let init = events.find(event => event?.type === 'system' && event.subtype === 'init');
  let rateLimits = events.filter(event => event?.type === 'rate_limit_event' && event.rate_limit_info);
  let assistant = events.filter(event => event?.type === 'assistant' && event.message?.model);
  let mainModels = assistant.filter(event => !event.parent_tool_use_id).map(event => event.message.model);
  let usageModels = events
    .filter(event => event?.type === 'result')
    .flatMap(event => Object.keys(event.modelUsage ?? {}));
  return {
    apiKeySource: typeof init?.apiKeySource === 'string' ? init.apiKeySource : null,
    initModel: typeof init?.model === 'string' ? init.model : null,
    mainModels: [...new Set(mainModels)],
    models: [...new Set([...assistant.map(event => event.message.model), ...usageModels])],
    rateLimit: rateLimits.length ? rateLimitReport(rateLimits[rateLimits.length - 1].rate_limit_info) : null,
  };
}

/**
 * Keep the latest login and quota report of a provider. Reports without either are ignored.
 *
 * @param {string} provider
 * @param {Partial<RunObservation>} observation
 * @param {object} [options]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {number} [options.now]
 */
export function recordProviderObservation(provider, observation, { env = process.env, now = Date.now() } = {}) {
  if (!provider || (!observation?.apiKeySource && !observation?.rateLimit)) return;
  let store = readStore(env);
  let previous = store[provider] ?? {};
  store[provider] = {
    apiKeySource: observation.apiKeySource ?? previous.apiKeySource ?? null,
    rateLimit: observation.rateLimit ?? previous.rateLimit ?? null,
    observedAt: now,
  };
  try {
    let file = storeFile(env);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    let tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2));
    fs.renameSync(tmp, file);
  } catch {
    // The record is advisory input of the next admission; a lost write only delays a refusal.
  }
}

/**
 * @param {string} provider
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {AvailabilityRecord|null}
 */
export function readProviderAvailability(provider, env = process.env) {
  return readStore(env)[provider] ?? null;
}

/**
 * The policy violation in a login or quota report, or null.
 *
 * @param {string} provider
 * @param {{apiKeySource?: string|null, rateLimit?: RateLimitReport|null}} report
 * @param {import('./model-routing.js').ModelRoutingPolicy} [policy]
 * @returns {{reason: 'auth_mode'|'paid_credits', message: string}|null}
 */
export function loginViolation(provider, report, policy = readModelRouting()) {
  let rule = policy.auth?.[provider];
  if (!rule) return null;
  if (rule.mode === 'subscription' && report?.apiKeySource && report.apiKeySource !== 'none') {
    return {
      reason: 'auth_mode',
      message: `❌ ${provider} runs on an API key login (${report.apiKeySource}), not the subscription login the resource policy requires.`,
    };
  }
  if (!rule.allowOverage && report?.rateLimit?.isUsingOverage) {
    return {
      reason: 'paid_credits',
      message: `❌ ${provider} is drawing paid overage credits, which the resource policy does not allow.`,
    };
  }
  return null;
}

/**
 * Admission input from the latest report: a terminal refusal on a login violation, a wait until the
 * reset when the quota window is rejected, else null.
 *
 * @param {string|null} provider
 * @param {object} [options]
 * @param {import('./model-routing.js').ModelRoutingPolicy} [options.policy]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {number} [options.now]
 * @returns {{reason: string, message: string, until: number|null, terminal: boolean}|null}
 */
export function availabilityRefusal(provider, { policy = readModelRouting(), env = process.env, now = Date.now() } = {}) {
  if (!provider) return null;
  let record = readProviderAvailability(provider, env);
  if (!record) return null;
  let resetMs = record.rateLimit?.resetsAt ? record.rateLimit.resetsAt * 1000 : null;
  let violation = loginViolation(provider, record, policy);
  // Paid overage belongs to the reported window: after its reset the next run may start (and stops
  // again if it draws overage). An API key login stays refused until the owner clears the record.
  if (violation?.reason === 'paid_credits' && resetMs && resetMs <= now) violation = null;
  if (violation) {
    return {
      ...violation,
      message: `${violation.message} Task not started.`,
      until: null,
      terminal: true,
    };
  }
  if (record.rateLimit?.status === 'rejected' && resetMs && resetMs > now) {
    return {
      reason: 'quota',
      message: `⏸️ ${provider} quota window (${record.rateLimit.rateLimitType ?? 'unknown'}) is used up until ${new Date(resetMs).toISOString()}. Task not started; it can start after the reset.`,
      until: resetMs,
      terminal: false,
    };
  }
  return null;
}

/**
 * Compare the models a run used with its route: the main thread must run the route's model; native
 * sub-agents and the helper may run only their policy model.
 *
 * @param {{model?: string|null}} route
 * @param {RunObservation|null} observation
 * @param {{model?: string}|null} [subagents] the run guard's sub-agent policy
 * @returns {{checked: boolean, expected: string|null, mainModels: string[], models: string[], unexpected: string[], mismatch: boolean}}
 */
export function observedRouteCheck(route, observation, subagents = null) {
  let expected = route?.model ?? null;
  let mainModels = observation?.mainModels ?? [];
  let models = observation?.models ?? [];
  if (!expected || !models.length) {
    return {
      checked: false,
      expected,
      mainModels,
      models,
      unexpected: [],
      mismatch: false,
    };
  }
  let matches = (model, allowed) => allowed.some(id => id && (model === id || model.startsWith(`${id}-`)));
  let allowed = [expected, subagents?.model ?? null];
  let unexpected = [
    ...mainModels.filter(model => !matches(model, [expected])),
    ...models.filter(model => !matches(model, allowed)),
  ];
  unexpected = [...new Set(unexpected)];
  return {
    checked: true,
    expected,
    mainModels,
    models,
    unexpected,
    mismatch: unexpected.length > 0,
  };
}

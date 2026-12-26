/**
 * Provider availability as Claude Code reports it inside a run, and the checks built on it.
 *
 * Claude Code reports the login it uses (`system/init` `apiKeySource`: the API key source, or `none` for
 * any login without one), the model of every assistant message, and its quota window
 * (`rate_limit_event`: status, reset time, utilization, and whether the run uses extra usage). The latest
 * report per provider is kept in the state home, so a newer one replaces a violation. Until then host
 * admission refuses a launch after an API key login (until the provider's record is removed) or after extra
 * usage (until the reported window resets), per the policy's `auth` (GUIDE.md, Paid usage), and waits while a quota
 * window is rejected or, for minutes only, after an error text about a limit; a run aborts when its own init or quota report breaks the policy, and each model
 * it reports is judged against its route as it appears (model-watch.js, `observedModelVerdict`).
 * Removing the provider's record ends every wait.
 *
 * Measured, not enforceable before the first call: the quota state and the extra usage of a window
 * that changes between runs, and model availability (Claude Code reports no model list).
 *
 * @module agent-pool/runner/provider-availability
 */

import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { withExclusiveLock } from '../isolation/safe-json-file.js';
import { readStateJson } from '../isolation/state-file.js';
import { getPortalStatePath } from '../runtime/paths.js';
import { isReportedModel } from './claude-stream-events.js';
import { modelTierOf, readModelRouting, tierRank } from './model-routing.js';

/**
 * @typedef {object} RateLimitReport
 * @property {string|null} status allowed | allowed_warning | rejected
 * @property {number|null} resetsAt epoch seconds
 * @property {string|null} rateLimitType
 * @property {boolean} isUsingOverage
 * @property {string|null} overageStatus
 * @property {number|null} utilization 0..1 of the reported window
 * @property {string|null} [accountKey] opaque key for matching adjacent observations only
 * @property {Array<{window: string, resetsAt: number, utilization: number, units?: number|null}>} [windows]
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
 * @property {ProviderLimit[]} [limits] one per used-up window; a report changes only its own window
 *
 * @typedef {object} ProviderLimit
 * @property {string|null} type the reported window, `overloaded` or `error_text`
 * @property {number} until epoch ms: the reported reset, else a wait that grows with each repeat
 * @property {number} [strikes] repeats without a reported reset
 */

const MINUTE_MS = 60_000;
export const OVERLOADED = 'overloaded';
/** A limit read from free text: it names no window, so any `allowed` report ends it. */
export const ERROR_TEXT = 'error_text';
// No quota window is longer than a week; a later reset is a wrong number.
export const LONGEST_WAIT_MS = 8 * 24 * 60 * MINUTE_MS;
// A window of one model family (`seven_day_opus`) leaves the provider's other models free.
const MODEL_WINDOW = /_(opus|sonnet|haiku|fable)$/;
const UNKNOWN_RESET_WAIT = {
  baseMs: 5 * MINUTE_MS,
  maxMs: 60 * MINUTE_MS,
};
const OVERLOAD_WAIT = {
  baseMs: MINUTE_MS,
  maxMs: 15 * MINUTE_MS,
};
// An ended wait is remembered this long, so a repeat waits longer than the one before it.
const REPEAT_MEMORY_MS = 60 * MINUTE_MS;

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
function storeFile(env = process.env) {
  return env.AGENT_POOL_AVAILABILITY_FILE || getPortalStatePath('provider-availability.json');
}

function readStore(env) {
  return readStateJson(storeFile(env), {
    empty: () => ({}),
    valid: data => Boolean(data) && typeof data === 'object' && !Array.isArray(data),
    label: 'provider availability',
  });
}

/**
 * @param {object} info rate_limit_info of a rate_limit_event
 * @returns {RateLimitReport}
 */
function rateLimitReport(info = {}) {
  let account = typeof info.accountId === 'string' ? info.accountId.trim() : '';
  let windows = [];
  for (let [window, reading] of Object.entries(info.unifiedWindows ?? {})) {
    if (!window || !Number.isFinite(reading?.resetsAt) || !Number.isFinite(reading.utilization)) continue;
    windows.push({ window, resetsAt: reading.resetsAt, utilization: reading.utilization });
  }
  let current = windows.find(item => item.window === info.rateLimitType && item.resetsAt === Number(info.resetsAt));
  return {
    status: typeof info.status === 'string' ? info.status : null,
    resetsAt: Number.isFinite(Number(info.resetsAt)) ? Number(info.resetsAt) : null,
    rateLimitType: typeof info.rateLimitType === 'string' ? info.rateLimitType : null,
    isUsingOverage: info.isUsingOverage === true,
    overageStatus: typeof info.overageStatus === 'string' ? info.overageStatus : null,
    utilization: current?.utilization ?? (Number.isFinite(info.utilization) ? info.utilization : null),
    accountKey: account ? createHash('sha256').update(account).digest('hex') : null,
    windows,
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
  let assistant = events.filter(event => event?.type === 'assistant' && isReportedModel(event.message?.model));
  let mainModels = assistant.filter(event => !event.parent_tool_use_id).map(event => event.message.model);
  let usageModels = events
    .filter(event => event?.type === 'result')
    .flatMap(event => Object.keys(event.modelUsage ?? {}))
    .filter(isReportedModel);
  return {
    apiKeySource: typeof init?.apiKeySource === 'string' ? init.apiKeySource : null,
    initModel: typeof init?.model === 'string' ? init.model : null,
    mainModels: [...new Set(mainModels)],
    models: [...new Set([...assistant.map(event => event.message.model), ...usageModels])],
    rateLimit: rateLimits.length ? rateLimitReport(rateLimits[rateLimits.length - 1].rate_limit_info) : null,
  };
}

/**
 * @param {Partial<AvailabilityRecord>|null} record
 * @param {number} now
 * @returns {ProviderLimit[]}
 */
function limitsOf(record, now) {
  let { status, resetsAt, rateLimitType } = record?.rateLimit ?? {};
  let limits = Array.isArray(record?.limits) ? record.limits
    : (status === 'rejected' && resetsAt ? [{ type: rateLimitType ?? null, until: resetsAt * 1000 }] : []);
  return limits.filter(limit => limit?.until < now + LONGEST_WAIT_MS);
}

/**
 * @param {ProviderLimit[]} limits
 * @param {{status?: string|null, rateLimitType?: string|null, resetsAt?: number|null}|null|undefined} report
 * @param {number} now
 * @returns {ProviderLimit[]}
 */
function nextLimits(limits, report, now) {
  let kept = limits.filter(limit => limit.until + REPEAT_MEMORY_MS > now);
  let type = report?.rateLimitType ?? null;
  let others = kept.filter(limit => limit.type !== type);
  if (report?.status?.startsWith('allowed')) return others.filter(limit => limit.type !== ERROR_TEXT);
  if (report?.status !== 'rejected') return kept;
  let prior = kept.find(limit => limit.type === type);
  let until = (report.resetsAt ?? 0) * 1000;
  if (type === ERROR_TEXT) until = Math.max(until, prior?.until ?? 0);
  if (until > now && until < now + LONGEST_WAIT_MS) return [...others, { type, until }];
  if (prior?.until > now) return kept;
  let strikes = (prior?.strikes ?? 0) + 1;
  let { baseMs, maxMs } = type === OVERLOADED ? OVERLOAD_WAIT : UNKNOWN_RESET_WAIT;
  return [...others, { type, until: now + Math.min(baseMs * 2 ** (strikes - 1), maxMs), strikes }];
}

/**
 * A remote runner's host has its own login, which may be another account: its reports are kept apart, so they
 * hold back launches on that host and never the local ones.
 *
 * @param {string} provider
 * @param {string|null} host ssh host, null for this machine
 */
function recordKey(provider, host) {
  return host ? `${provider}@${host}` : provider;
}

/**
 * Keep the latest login and quota report of a provider, and its used-up windows. An observation without
 * a login, a quota report or another limit is ignored.
 *
 * @param {string} provider
 * @param {Partial<RunObservation> & {limit?: {type: string, until?: number|null}}} observation `limit`: one that
 *   came without a quota report
 * @param {object} [options]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {number} [options.now]
 * @param {string|null} [options.host] the ssh host of a remote run
 */
export function recordProviderObservation(provider, observation, { env = process.env, now = Date.now(), host = null } = {}) {
  if (!provider || (!observation?.apiKeySource && !observation?.rateLimit && !observation?.limit)) return;
  let file = storeFile(env);
  let update = () => {
    // A damaged store throws here and is left as it is: this advisory record is skipped, never written over it.
    let store = readStore(env);
    let key = recordKey(provider, host);
    let previous = store[key] ?? {};
    let report = observation.rateLimit;
    let prior = previous.rateLimit;
    if (report?.windows?.length) {
      // Compare adjacent reports only. These are shared account deltas, never task costs.
      let sameAccount = report.accountKey && report.accountKey === prior?.accountKey && now > previous.observedAt;
      let windows = report.windows.map(sample => {
        let earlier = sameAccount && prior.windows?.find(item =>
          item.window === sample.window && item.resetsAt === sample.resetsAt);
        let units = earlier && sample.resetsAt * 1000 > now && sample.utilization >= earlier.utilization
          ? 100 * (sample.utilization - earlier.utilization) : null;
        return { ...sample, units };
      });
      report = { ...report, windows };
    }
    store[key] = {
      apiKeySource: observation.apiKeySource ?? previous.apiKeySource ?? null,
      rateLimit: report ?? prior ?? null,
      observedAt: now,
      limits: nextLimits(limitsOf(previous, now), observation.limit ? {
        status: 'rejected',
        rateLimitType: observation.limit.type,
        resetsAt: (observation.limit.until ?? 0) / 1000,
      } : observation.rateLimit, now),
    };
    let tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(store, null, 2));
    fs.renameSync(tmp, file);
  };
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    withExclusiveLock(`${file}.lock`, update);
  } catch {
    // The record is advisory input of the next admission; a lost write only delays a refusal.
  }
}

/**
 * @param {string} provider
 * @param {NodeJS.ProcessEnv} [env]
 * @param {string|null} [host] the ssh host of a remote run
 * @returns {AvailabilityRecord|null}
 */
export function readProviderAvailability(provider, env = process.env, host = null) {
  return readStore(env)[recordKey(provider, host)] ?? null;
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
      message: `❌ ${provider} reported extra usage; charge not confirmed. The resource policy does not allow extra usage.`,
    };
  }
  return null;
}

/**
 * Admission input from the kept reports: a terminal refusal on a login violation (the caller does not wait for it), a wait until the end
 * of the longest used-up window or overload, else null.
 *
 * @param {string|null} provider
 * @param {object} [options]
 * @param {import('./model-routing.js').ModelRoutingPolicy} [options.policy]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {number} [options.now]
 * @param {string|null} [options.model] the run's model; without one a limit of any model counts
 * @param {string|null} [options.host] the ssh host of a remote run
 * @returns {{reason: string, message: string, until: number|null, terminal: boolean, reported?: boolean}|null}
 *   `reported`: the provider itself named the limit, not an error text
 */
export function availabilityRefusal(provider, { policy = readModelRouting(), env = process.env, now = Date.now(), model = null, host = null } = {}) {
  if (!provider) return null;
  let record = readProviderAvailability(provider, env, host);
  if (!record) return null;
  let resetMs = record.rateLimit?.resetsAt ? record.rateLimit.resetsAt * 1000 : null;
  let violation = loginViolation(provider, record, policy);
  // Extra usage belongs to the reported window: after its reset the next run may start (and stops again if
  // it reports extra usage). An API key login has no end of its own.
  if (violation?.reason === 'paid_credits' && resetMs && resetMs <= now) violation = null;
  if (violation) {
    return {
      ...violation,
      message: `${violation.message} Task not started.`,
      until: null,
      terminal: true,
    };
  }
  let applies = type => !model || model.includes(type?.match(MODEL_WINDOW)?.[1] ?? '');
  let [limit] = limitsOf(record, now).filter(item => item.until > now && applies(item.type)).sort((a, b) => b.until - a.until);
  if (!limit) return null;
  let until = new Date(limit.until).toISOString();
  let cause = {
    [OVERLOADED]: 'an overload',
    [ERROR_TEXT]: 'a 429/rate-limit response',
  }[limit.type];
  return {
    reason: cause || limit.strikes ? 'cooldown' : 'quota',
    message: cause || limit.strikes
      ? `⏸️ Provider "${provider}" cooldown active until ${until} after ${cause ?? 'a usage limit without a reported reset'}. Task not started.`
      : `⏸️ ${provider} quota window (${limit.type ?? 'unknown'}) is used up until ${until}. Task not started; it can start after the reset.`,
    until: limit.until,
    terminal: false,
    reported: !cause,
  };
}

/**
 * The verdict on one model a run reported: `expected` (the route's model, or the policy's sub-agent and
 * helper model), an allowed `deviation` (the policy's `observedModel`: by default a known model of the
 * provider at or below the route's tier; `deviations: 'none'` allows none; `allowedModels` lists more), or
 * `unauthorized` (a higher or premium tier, an unknown model, another provider's model).
 *
 * @param {string} model
 * @param {object} context
 * @param {{model?: string|null, tier?: string|null, provider?: string|null}} context.route
 * @param {string|null} [context.subagentModel]
 * @param {import('./model-routing.js').ModelRoutingPolicy} context.policy
 * @returns {'expected'|'deviation'|'unauthorized'}
 */
export function observedModelVerdict(model, { route, subagentModel = null, policy }) {
  let matches = id => Boolean(id) && (model === id || model.startsWith(`${id}-`));
  if (matches(route?.model) || matches(subagentModel)) return 'expected';
  let rule = policy.observedModel ?? {};
  if ((rule.allowedModels ?? []).some(matches)) return 'deviation';
  if (rule.deviations === 'none') return 'unauthorized';
  let provider = route?.provider ?? 'claude';
  let tier = modelTierOf(provider, model, policy);
  let ceiling = route?.tier ?? policy.maxTier;
  if (!tier || tier === 'premium' || tierRank(tier) > tierRank(ceiling)) return 'unauthorized';
  return 'deviation';
}

/**
 * Compare the models a run used with its route: requested against actual, each other model judged by
 * `observedModelVerdict`. An unauthorized model stops the run; a deviation takes the policy's action.
 *
 * @param {{model?: string|null, tier?: string|null, provider?: string|null}} route
 * @param {RunObservation|null} observation
 * @param {{model?: string}|null} [subagents] the run guard's sub-agent policy
 * @param {import('./model-routing.js').ModelRoutingPolicy} [policy]
 * @returns {{checked: boolean, expected: string|null, requested: string|null, actual: string[], mainModels: string[], models: string[], unexpected: string[], deviations: string[], unauthorized: string[], mismatch: boolean}}
 */
export function observedRouteCheck(route, observation, subagents = null, policy = readModelRouting()) {
  let expected = route?.model ?? null;
  let mainModels = observation?.mainModels ?? [];
  let models = observation?.models ?? [];
  let base = {
    expected,
    requested: expected,
    actual: models,
    mainModels,
    models,
  };
  if (!expected || !models.length) {
    return {
      checked: false,
      ...base,
      unexpected: [],
      deviations: [],
      unauthorized: [],
      mismatch: false,
    };
  }
  let context = {
    route,
    subagentModel: subagents?.model ?? null,
    policy,
  };
  let unexpected = [...new Set([
    // The main thread runs the route's model; the sub-agent model there is a deviation like any other.
    ...mainModels.filter(model => observedModelVerdict(model, { ...context, subagentModel: null }) !== 'expected'),
    ...models.filter(model => observedModelVerdict(model, context) !== 'expected'),
  ])];
  let unauthorized = unexpected.filter(model => observedModelVerdict(model, context) === 'unauthorized');
  return {
    checked: true,
    ...base,
    unexpected,
    deviations: unexpected.filter(model => !unauthorized.includes(model)),
    unauthorized,
    mismatch: unexpected.length > 0,
  };
}

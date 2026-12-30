/**
 * Operation profiles and the host budget for operation leases: policy data, not code. The built-in values
 * below apply until the installation's `agentPortal.hostResources` in agent-portal.json (edited in the
 * Portal's resource editor) overrides them; each saved profile or setting replaces only its own key.
 *
 * A profile is a default resource vector for one kind of operation:
 * - `cpu` cores, including declared internal parallelism (`--parallel 4` asks for 4 cores);
 * - `ramMb` resident memory;
 * - `gpu` share (0 or 1);
 * - `diskMb` expected disk writes;
 * - `exclusive` keys no other lease may hold at the same time (`browser:shared` for the shared browser);
 * - `light`: eligible for the bounded light lane;
 * - `isolation`: Standard, Isolated or Sandbox (isolation/isolation-modes.js);
 * - `test`: a test operation, which runs at least Isolated whatever `isolation` says;
 * - `sandbox`: what a Sandbox run may read, write and reach (isolation/sandbox/sandbox-policy.js).
 *
 * @module agent-pool/operations/profiles
 */
import { ISOLATION_MODES, isIsolationModeName } from '../isolation/isolation-modes.js';
import { resolveSandboxPolicy, sandboxPolicyErrors } from '../isolation/sandbox/sandbox-policy.js';
import { readPortalConfig } from '../runtime/paths.js';

/** Exclusive key of the one shared headless browser on a host. */
export const SHARED_BROWSER_KEY = 'browser:shared';

/** Agent admission modes: `memory` (the measured headroom, the default) or `cpu` (also at most half the CPUs). */
export const AGENT_ADMISSION_MODES = Object.freeze(['cpu', 'memory']);

/**
 * @param {unknown} percent
 * @returns {percent is number}
 */
export function validHostBudget(percent) {
  return typeof percent === 'number' && Number.isInteger(percent) && percent >= 0 && percent <= 100;
}

/**
 * @param {number} percent
 * @returns {'hold'|'quiet'|'scaled'|'full'}
 */
export function hostBudgetMode(percent) {
  if (percent === 0) return 'hold';
  if (percent <= 10) return 'quiet';
  return percent === 100 ? 'full' : 'scaled';
}

/**
 * @typedef {object} ResourceVector
 * @property {number} cpu
 * @property {number} ramMb
 * @property {number} gpu
 * @property {number} diskMb
 * @property {string[]} exclusive
 */

/**
 * @typedef {ResourceVector & {light: boolean, isolation: import('../isolation/isolation-modes.js').IsolationMode, test: boolean, sandbox?: import('../isolation/sandbox/sandbox-policy.js').SandboxPolicy}} OperationProfile
 */

/** @type {Readonly<Record<string, OperationProfile>>} */
export const BUILT_IN_PROFILES = Object.freeze({
  'light-test': {
    cpu: 1,
    ramMb: 512,
    gpu: 0,
    diskMb: 0,
    exclusive: [],
    light: true,
    isolation: 'isolated',
    test: true,
  },
  'heavy-test': {
    cpu: 4,
    ramMb: 3072,
    gpu: 0,
    diskMb: 256,
    exclusive: [],
    light: false,
    isolation: 'isolated',
    test: true,
  },
  // Bundlers and type checks: measured peaks of 390 to 960 MB.
  build: {
    cpu: 4,
    ramMb: 1536,
    gpu: 0,
    diskMb: 1024,
    exclusive: [],
    light: false,
    isolation: 'standard',
    test: false,
  },
  // Compilers of native code: measured peaks of 2.4 to 2.8 GB for a Rust crate.
  'native-build': {
    cpu: 4,
    ramMb: 4096,
    gpu: 0,
    diskMb: 1024,
    exclusive: [],
    light: false,
    isolation: 'standard',
    test: false,
  },
  browser: {
    cpu: 2,
    ramMb: 1536,
    gpu: 0,
    diskMb: 256,
    exclusive: [SHARED_BROWSER_KEY],
    light: false,
    isolation: 'standard',
    test: false,
  },
  install: {
    cpu: 2,
    ramMb: 2048,
    gpu: 0,
    diskMb: 2048,
    exclusive: [],
    light: false,
    isolation: 'standard',
    test: false,
  },
  render: {
    cpu: 2,
    ramMb: 2048,
    gpu: 1,
    diskMb: 512,
    exclusive: [],
    light: false,
    isolation: 'standard',
    test: false,
  },
  'dev-server': {
    cpu: 1,
    ramMb: 1024,
    gpu: 0,
    diskMb: 0,
    exclusive: [],
    light: false,
    isolation: 'standard',
    test: false,
  },
  'cli-e2e': {
    cpu: 2,
    ramMb: 2048,
    gpu: 0,
    diskMb: 512,
    exclusive: [],
    light: false,
    isolation: 'sandbox',
    test: true,
  },
});

/**
 * @typedef {object} HostResourcesPolicy
 * @property {number} budgetPercent manual share of safe host capacity for new work
 * @property {{cpu: number, ramMb: number, diskMb: number}} reserve kept free for the owner and external apps
 * @property {number} cpuLoadTarget cores budget = CPU count x this
 * @property {{cpu: number, ramMb: number}} lightLane bounded slice for light operations
 * @property {number} agingMs a waiter gains one priority step per this much waiting; the head waiter that
 *   waited this long blocks backfill that would take what it needs
 * @property {number} heartbeatMs holder heartbeat period; a lease expires after 3 missed periods
 * @property {number} rampMs a new lease counts its full vector against measured memory and CPU this long
 * @property {number} gpuBusyPct measured GPU utilization from which no GPU lease is granted
 * @property {number} swapHighRatio used swap fraction from which memory-heavy leases wait; not used
 *   while macOS reports normal memory pressure
 * @property {number} pressureHighLevel macOS memory pressure level from which memory-heavy leases wait
 * @property {number} historyLimit bounded operation history entries
 * @property {'cpu'|'memory'} agentAdmission agent admission mode
 * @property {Record<string, OperationProfile>} profiles
 */

/** @type {Readonly<Omit<HostResourcesPolicy, 'profiles'>>} */
export const BUILT_IN_HOST_POLICY = Object.freeze({
  budgetPercent: 100,
  reserve: Object.freeze({
    cpu: 2,
    ramMb: 4096,
    diskMb: 10240,
  }),
  cpuLoadTarget: 1,
  lightLane: Object.freeze({
    cpu: 2,
    ramMb: 1024,
  }),
  agingMs: 5 * 60_000,
  heartbeatMs: 5000,
  rampMs: 60_000,
  gpuBusyPct: 85,
  swapHighRatio: 0.9,
  pressureHighLevel: 4,
  historyLimit: 200,
  agentAdmission: 'memory',
});

const NUMBER_FIELDS = [
  'cpu',
  'ramMb',
  'gpu',
  'diskMb',
];

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function nonNegative(value, fallback) {
  let number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : fallback;
}

function positive(value, fallback) {
  let number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

/**
 * @param {unknown} value
 * @returns {string[]}
 */
export function exclusiveKeys(value) {
  let list = Array.isArray(value) ? value : String(value ?? '').split(',');
  return [...new Set(list.map(item => String(item ?? '').trim()).filter(Boolean))].sort();
}

/**
 * @param {unknown} configured a profile from the policy file (partial)
 * @param {OperationProfile} [base]
 * @returns {OperationProfile}
 */
function profileOf(configured, base = BUILT_IN_PROFILES['light-test']) {
  let value = isObject(configured) ? configured : {};
  return {
    cpu: nonNegative(value.cpu, base.cpu),
    ramMb: nonNegative(value.ramMb, base.ramMb),
    gpu: Math.min(1, nonNegative(value.gpu, base.gpu)),
    diskMb: nonNegative(value.diskMb, base.diskMb),
    exclusive: value.exclusive === undefined ? [...base.exclusive] : exclusiveKeys(value.exclusive),
    light: value.light === undefined ? base.light : value.light === true,
    isolation: isIsolationModeName(value.isolation) ? value.isolation : base.isolation,
    test: value.test === undefined ? base.test : value.test === true,
    sandbox: resolveSandboxPolicy(value.sandbox, base.sandbox),
  };
}

/**
 * The effective policy: built-in values with the configured `agentPortal.hostResources` on top.
 *
 * @param {unknown} configured
 * @returns {HostResourcesPolicy}
 */
export function resolveHostResourcesPolicy(configured) {
  let value = isObject(configured) ? configured : {};
  let base = BUILT_IN_HOST_POLICY;
  let percent = value.budgetPercent === undefined ? base.budgetPercent : value.budgetPercent;
  let reserve = isObject(value.reserve) ? value.reserve : {};
  let lane = isObject(value.lightLane) ? value.lightLane : {};
  let profiles = {};
  for (let [name, profile] of Object.entries(BUILT_IN_PROFILES)) profiles[name] = profileOf(undefined, profile);
  for (let [name, profile] of Object.entries(isObject(value.profiles) ? value.profiles : {})) {
    profiles[name] = profileOf(profile, BUILT_IN_PROFILES[name] ?? BUILT_IN_PROFILES['light-test']);
  }
  return {
    budgetPercent: validHostBudget(percent) ? percent : 0,
    reserve: {
      cpu: nonNegative(reserve.cpu, base.reserve.cpu),
      ramMb: nonNegative(reserve.ramMb, base.reserve.ramMb),
      diskMb: nonNegative(reserve.diskMb, base.reserve.diskMb),
    },
    cpuLoadTarget: positive(value.cpuLoadTarget, base.cpuLoadTarget),
    lightLane: {
      cpu: nonNegative(lane.cpu, base.lightLane.cpu),
      ramMb: nonNegative(lane.ramMb, base.lightLane.ramMb),
    },
    agingMs: positive(value.agingMs, base.agingMs),
    heartbeatMs: positive(value.heartbeatMs, base.heartbeatMs),
    rampMs: nonNegative(value.rampMs, base.rampMs),
    gpuBusyPct: positive(value.gpuBusyPct, base.gpuBusyPct),
    swapHighRatio: positive(value.swapHighRatio, base.swapHighRatio),
    pressureHighLevel: positive(value.pressureHighLevel, base.pressureHighLevel),
    historyLimit: Math.floor(positive(value.historyLimit, base.historyLimit)),
    agentAdmission: AGENT_ADMISSION_MODES.includes(value.agentAdmission) ? value.agentAdmission : base.agentAdmission,
    profiles,
  };
}

/**
 * Problems of a configured `agentPortal.hostResources` value (for the editor's validation).
 *
 * @param {unknown} configured
 * @returns {string[]}
 */
export function hostResourcesErrors(configured) {
  if (configured === undefined || configured === null) return [];
  if (!isObject(configured)) return ['hostResources: must be an object'];
  let value = /** @type {Record<string, any>} */ (configured);
  let errors = [];
  if (value.budgetPercent !== undefined && !validHostBudget(value.budgetPercent)) {
    errors.push('budgetPercent: must be a whole number from 0 to 100');
  }
  let checkNumber = (number, label, { min = 0, max = Infinity, integer = false } = {}) => {
    if (number === undefined) return;
    let parsed = Number(number);
    if (!Number.isFinite(parsed) || parsed < min || parsed > max || (integer && !Number.isInteger(parsed))) {
      errors.push(`${label}: must be ${integer ? 'a whole number' : 'a number'} from ${min}${Number.isFinite(max) ? ` to ${max}` : ''}`);
    }
  };
  for (let key of ['cpu', 'ramMb', 'diskMb']) checkNumber(value.reserve?.[key], `reserve.${key}`);
  for (let key of ['cpu', 'ramMb']) checkNumber(value.lightLane?.[key], `lightLane.${key}`);
  checkNumber(value.cpuLoadTarget, 'cpuLoadTarget', { min: 0.1, max: 4 });
  checkNumber(value.agingMs, 'agingMs', { min: 1000, integer: true });
  checkNumber(value.heartbeatMs, 'heartbeatMs', { min: 500, integer: true });
  checkNumber(value.rampMs, 'rampMs', { integer: true });
  checkNumber(value.gpuBusyPct, 'gpuBusyPct', { min: 1, max: 100 });
  checkNumber(value.swapHighRatio, 'swapHighRatio', { min: 0.05, max: 1 });
  checkNumber(value.pressureHighLevel, 'pressureHighLevel', { min: 1 });
  checkNumber(value.historyLimit, 'historyLimit', { min: 1, max: 10_000, integer: true });
  if (value.agentAdmission !== undefined && !AGENT_ADMISSION_MODES.includes(value.agentAdmission)) {
    errors.push(`agentAdmission: must be one of ${AGENT_ADMISSION_MODES.join(', ')}`);
  }
  if (value.profiles !== undefined && !isObject(value.profiles)) errors.push('profiles: must be an object');
  for (let [name, profile] of Object.entries(isObject(value.profiles) ? value.profiles : {})) {
    if (!/^[a-z][a-z0-9-]{0,39}$/.test(name)) errors.push(`profiles.${name}: name must be lowercase letters, digits and dashes`);
    if (!isObject(profile)) {
      errors.push(`profiles.${name}: must be an object`);
      continue;
    }
    for (let field of NUMBER_FIELDS) checkNumber(profile[field], `profiles.${name}.${field}`, field === 'gpu' ? { max: 1 } : {});
    if (profile.exclusive !== undefined && !Array.isArray(profile.exclusive)) errors.push(`profiles.${name}.exclusive: must be a list`);
    for (let key of Array.isArray(profile.exclusive) ? profile.exclusive : []) {
      if (!/^[a-z0-9][a-z0-9:._-]{0,63}$/i.test(String(key))) errors.push(`profiles.${name}.exclusive: "${key}" is not a valid key`);
    }
    if (profile.light !== undefined && typeof profile.light !== 'boolean') errors.push(`profiles.${name}.light: must be true or false`);
    if (profile.isolation !== undefined && !isIsolationModeName(profile.isolation)) errors.push(`profiles.${name}.isolation: must be one of ${ISOLATION_MODES.join(', ')}`);
    if (profile.test !== undefined && typeof profile.test !== 'boolean') errors.push(`profiles.${name}.test: must be true or false`);
    errors.push(...sandboxPolicyErrors(profile.sandbox, `profiles.${name}.sandbox`));
  }
  return errors;
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {HostResourcesPolicy}
 */
export function readHostResourcesPolicy(env = process.env) {
  return resolveHostResourcesPolicy(readPortalConfig(env)?.agentPortal?.hostResources);
}

/**
 * The agent admission mode: AGENT_POOL_AGENT_ADMISSION, else the policy setting, else the built-in one.
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {'cpu'|'memory'}
 */
export function agentAdmissionMode(env = process.env) {
  let fromEnv = String(env.AGENT_POOL_AGENT_ADMISSION ?? '').trim().toLowerCase();
  if (AGENT_ADMISSION_MODES.includes(fromEnv)) return /** @type {'cpu'|'memory'} */ (fromEnv);
  let configured = readPortalConfig(env)?.agentPortal?.hostResources?.agentAdmission;
  return AGENT_ADMISSION_MODES.includes(configured) ? configured : BUILT_IN_HOST_POLICY.agentAdmission;
}

/**
 * Cores of the main budget: what the reserve and the light lane leave.
 *
 * @param {HostResourcesPolicy} policy
 * @param {number} cpuCount
 * @returns {number}
 */
export function mainCpuBudget(policy, cpuCount) {
  let budget = Math.max(0, cpuCount * policy.cpuLoadTarget - policy.reserve.cpu);
  return Math.max(1, budget - policy.lightLane.cpu);
}

/**
 * The most cores an operation asks for when nobody stated how many workers it starts: more than half of the main budget,
 * so two of them never run together, and less than all of it, so it still starts beside a small operation.
 *
 * @param {HostResourcesPolicy} policy
 * @param {number} cpuCount
 * @returns {number}
 */
export function assumedCpuShare(policy, cpuCount) {
  let budget = mainCpuBudget(policy, cpuCount) * policy.budgetPercent / 100;
  return Math.max(1, Math.min(Math.floor(budget / 2) + 1, Math.floor(budget) - 1));
}

/**
 * The vector of one request: the profile's defaults, refined by the caller.
 *
 * @param {HostResourcesPolicy} policy
 * @param {string} profileName
 * @param {{cpu?: number, ramMb?: number, gpu?: number, diskMb?: number, exclusive?: string[], parallel?: number}} [overrides]
 * @returns {{profile: string, vector: ResourceVector, light: boolean}}
 */
export function resolveVector(policy, profileName, overrides = {}) {
  let profile = policy.profiles[profileName];
  if (!profile) {
    throw new Error(`Unknown operation profile "${profileName}". Known: ${Object.keys(policy.profiles).join(', ')}`);
  }
  let parallel = positive(overrides.parallel, 0);
  let cpu = nonNegative(overrides.cpu, parallel > 0 ? Math.max(parallel, profile.cpu) : profile.cpu);
  let vector = {
    cpu,
    ramMb: nonNegative(overrides.ramMb, profile.ramMb),
    gpu: Math.min(1, nonNegative(overrides.gpu, profile.gpu)),
    diskMb: nonNegative(overrides.diskMb, profile.diskMb),
    exclusive: exclusiveKeys([...profile.exclusive, ...(overrides.exclusive ?? [])]),
  };
  let light = profile.light
    && vector.cpu <= policy.lightLane.cpu
    && vector.ramMb <= policy.lightLane.ramMb
    && vector.gpu === 0
    && vector.exclusive.length === 0;
  return {
    profile: profileName,
    vector,
    light,
  };
}

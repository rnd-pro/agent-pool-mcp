/**
 * Agent Groups — named config presets for fractal orchestration.
 * Groups bundle provider/model profiles, approval mode, policy, timeout, and max_agents
 * into a reusable team config.
 *
 * @module agent-pool/tools/groups
 */

import fs from 'node:fs';
import { createSafeJsonFile } from '../isolation/safe-json-file.js';
import { readStateJson } from '../isolation/state-file.js';
import { ensureDirFor, getGlobalConfigPath, getPortalStatePath, readPortalConfig } from '../runtime/paths.js';
import { explicitModel } from '../runner/model-routing.js';
import { defaultProvider, isProviderEnabled } from '../runner/provider-policy.js';

const GROUPS_FILE = 'resource-groups.json';
const GROUPS_STATE_FILE = 'resource-group-states.json';

export const DEFAULT_GROUP_ROLES = Object.freeze([
  'main',
  'orchestrate',
  'execute',
  'audit',
  'consult',
  'subagent',
]);

export const BUILTIN_GROUP_IDS = Object.freeze([
  'free-pool',
  'economy',
  'balanced',
  'performance',
  'maximum',
]);

const GROUP_NAME_PATTERN = /^[a-z0-9]+(-[a-z0-9]+)*$/;

const TOLERANCE_KEYS = [
  'maxAttempts', 'environmentFailureLimit', 'backoffMs', 'maxBackoffMs', 'orchestratorReturnCap',
  'auditStartRetries', 'auditStartRetryMs', 'lostTaskResumeLimit', 'runStaleMs', 'heartbeatFreshnessMs', 'columnStaleAgeMs',
];

/**
 * The tolerances a resource group (or one of its roles) sets for the work done on its models: how many attempts a
 * card gets, how many failures of the environment it survives, how long a retry waits, how many returns an orchestrator
 * gets, how often an audit start is retried, how long a run may be silent. Only positive integers are kept; an unset key leaves the host's default.
 *
 * @param {object|null|undefined} value
 * @returns {{maxAttempts?: number, environmentFailureLimit?: number, backoffMs?: number, maxBackoffMs?: number, orchestratorReturnCap?: number}|null}
 */
export function normalizeTolerances(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  let result = {};
  for (let key of TOLERANCE_KEYS) {
    let number = Number(value[key]);
    if (Number.isInteger(number) && number >= 1) result[key] = number;
  }
  return Object.keys(result).length > 0 ? result : null;
}

function normalizeRoleEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return null;
  let profiles = Array.isArray(entry.profiles) ? entry.profiles : [];
  let first = profiles[0] || null;
  return {
    provider: first?.provider || entry.provider || null,
    model: first?.model || entry.model || null,
    reasoningEffort: entry.reasoningEffort || null,
    profiles,
    approval_mode: entry.approval_mode || entry.approvalMode || null,
    max_agents: entry.max_agents ?? null,
    timeout: entry.timeout ?? null,
    allowed_tools: normalizeStringList(entry.allowed_tools || entry.allowedTools),
    rotation_mode: entry.rotation_mode || 'error_fallback',
    tolerances: normalizeTolerances(entry.tolerances),
  };
}

function normalizeGroupRoles(roles) {
  if (!roles || typeof roles !== 'object' || Array.isArray(roles)) return null;
  let result = {};
  for (let [rawKey, entry] of Object.entries(roles)) {
    let key = typeof rawKey === 'string' ? rawKey.trim().toLowerCase() : '';
    if (!key) continue;
    let normalized = normalizeRoleEntry(entry);
    if (normalized) result[key] = normalized;
  }
  return Object.keys(result).length > 0 ? result : null;
}

/**
 * Check the actual binding before applying inherited limits or effort. A partial
 * fallback chain must not silently drop a route or inherit the group's model.
 * @param {object|null|undefined} role
 * @returns {object[]}
 */
export function boundRoleProfiles(role) {
  let profiles = role?.profiles?.length ? role.profiles : [role];
  let configured = profile => typeof profile?.provider === 'string' && profile.provider.trim()
    && typeof profile.model === 'string' && explicitModel(profile.model);
  return Array.isArray(profiles) && profiles.every(configured) ? profiles : [];
}

/**
 * Resolve role-specific config within a resource group, falling back to the group's top-level defaults.
 *
 * @param {object|null|undefined} group
 * @param {string|null|undefined} roleOrStage
 * @returns {object|null}
 */
export function resolveGroupRole(group, roleOrStage) {
  if (!group || typeof group !== 'object') return null;
  let key = typeof roleOrStage === 'string' ? roleOrStage.trim().toLowerCase() : '';
  let roleEntry = key && Object.hasOwn(group.roles ?? {}, key) ? group.roles[key] : null;
  if (!roleEntry) return group;
  return {
    ...group,
    provider: roleEntry.provider || group.provider || null,
    model: roleEntry.model || group.model || null,
    reasoningEffort: roleEntry.reasoningEffort ?? group.reasoningEffort ?? null,
    profiles: Array.isArray(roleEntry.profiles) && roleEntry.profiles.length > 0
      ? roleEntry.profiles
      : roleEntry.provider && roleEntry.model ? [] : (Array.isArray(group.profiles) ? group.profiles : []),
    approval_mode: roleEntry.approval_mode || group.approval_mode || null,
    max_agents: roleEntry.max_agents ?? group.max_agents ?? null,
    timeout: roleEntry.timeout ?? group.timeout ?? null,
    allowed_tools: roleEntry.allowed_tools || group.allowed_tools || null,
    rotation_mode: roleEntry.rotation_mode || group.rotation_mode || 'error_fallback',
    tolerances: normalizeTolerances({ ...group.tolerances, ...roleEntry.tolerances }),
  };
}

/**
 * The binding of a run: on the execute stage the one named like the assigned agent, then the one of the column, then
 * the one of the stage. The workflow stage still controls permissions, skills and tier.
 * @param {object|null} group
 * @param {string|null|undefined} column
 * @param {string|null|undefined} stage
 * @param {string|null} [agent] the slug of the assigned agent
 * @returns {string|null|undefined}
 */
export function groupRoleKey(group, column, stage, agent = null) {
  let named = [stage === 'execute' ? agent : null, column].map(name => String(name || '').toLowerCase());
  return named.find(key => key && Object.hasOwn(group?.roles ?? {}, key)) ?? stage;
}

/**
 * The resource group of a delegate_task run and its binding for the run's role. Agent Pool launches with it and the
 * Agent Portal derives the run's tool record from it.
 * @param {string} cwd project directory
 * @param {string|null|undefined} name
 * @param {object} args delegate_task arguments
 * @returns {{raw: object|null, role: string|null|undefined, group: object|null}}
 */
export function resolveRunGroup(cwd, name, args) {
  let raw = name ? getGroup(cwd, name) : null;
  let role = groupRoleKey(
    raw,
    args.resource_group_role,
    args.stage || args.role || args.agent || args.agent_slug,
    args.agent_slug || args.agent,
  );
  return {
    raw,
    role,
    group: raw ? resolveGroupRole(raw, role) : null,
  };
}

/**
 * Resolve the effort used to compare an execute choice with its current group binding.
 * @param {object} profile
 * @param {object} binding
 * @returns {string} The configured effort or the provider default.
 */
export function groupProfileEffort(profile, binding) {
  if (!['codex', 'claude'].includes(profile.provider)) return 'default';
  return profile.reasoningEffort ?? profile.reasoning_effort ?? binding.reasoningEffort ?? 'default';
}

/**
 * The profiles of the resolved role that follow a primary route already chosen by the caller (the Portal's route or an
 * explicit provider and model). They are tried only after the primary fails. Only when the primary is one of the role's
 * own profiles and the role rotates on error; an unrelated explicit target gets no fallback.
 *
 * @param {{provider?: string|null, model?: string|null}} primary
 * @param {object|null} resourceGroup a group already resolved for its role
 * @returns {object[]}
 */
export function roleFallbackProfiles(primary, resourceGroup) {
  if ((resourceGroup?.rotation_mode || 'error_fallback') !== 'error_fallback') return [];
  let profiles = Array.isArray(resourceGroup?.profiles)
    ? resourceGroup.profiles.filter(profile => profile?.provider)
    : [];
  let sameRoute = (a, b) => a.provider === b.provider && (a.model ?? null) === (b.model ?? null);
  if (!profiles.some(profile => sameRoute(profile, primary))) return [];
  return profiles.filter(profile => !sameRoute(profile, primary)).map(profile => ({ ...profile }));
}

/**
 * The reasoning effort a resource group binds to a route: the effort of its role profile that runs the same
 * provider and model, else the effort the role or the group sets itself. Null when none is bound.
 *
 * @param {object|null|undefined} group a group already resolved for its role (resolveGroupRole)
 * @param {{provider?: string|null, model?: string|null}} route
 * @returns {string|null}
 */
export function groupRouteReasoningEffort(group, route) {
  if (!group || typeof group !== 'object') return null;
  let effortOf = entry => entry?.reasoningEffort ?? entry?.reasoning_effort ?? null;
  let profiles = Array.isArray(group.profiles) ? group.profiles : [];
  let match = profiles.find(profile => profile?.provider === route?.provider && (profile.model ?? null) === (route?.model ?? null))
    ?? profiles.find(profile => profile?.provider === route?.provider && !profile.model);
  return effortOf(match) ?? effortOf(group) ?? null;
}

/**
 * Get path to group-states.json for a project.
 *
 * @param {string} cwd - Project directory
 * @returns {string}
 */
function getGroupsStatePath(cwd) {
  return getPortalStatePath(GROUPS_STATE_FILE);
}

/**
 * Load group states from disk.
 *
 * @param {string} cwd - Project directory
 * @returns {Object<string, object>}
 */
function loadGroupStates(cwd) {
  return readStateJson(getGroupsStatePath(cwd), {
    empty: () => ({}),
    valid: data => Boolean(data) && typeof data === 'object' && !Array.isArray(data),
    label: 'group states',
  });
}

/**
 * Save group states to disk.
 *
 * @param {string} cwd - Project directory
 * @param {Object<string, object>} states
 */
function saveGroupStates(cwd, states) {
  const filePath = getGroupsStatePath(cwd);
  ensureDirFor(filePath);
  fs.writeFileSync(filePath, JSON.stringify(states, null, 2));
}

/**
 * Get path to groups.json for a project.
 *
 * @param {string} cwd - Project directory
 * @returns {string}
 */
function getGroupsPath(cwd) {
  return getGlobalConfigPath(GROUPS_FILE);
}

/**
 * The groups settings file with safe writes (isolation/safe-json-file.js): a file that does not parse is
 * reported, never replaced by an empty set of groups.
 *
 * @param {string} cwd - Project directory
 */
function groupsFile(cwd) {
  return createSafeJsonFile({
    file: getGroupsPath(cwd),
    validate: value => (value && typeof value === 'object' && !Array.isArray(value) ? [] : ['groups must be an object']),
  });
}

/**
 * Load all groups from disk.
 *
 * @param {string} cwd - Project directory
 * @returns {Object<string, object>}
 */
function loadGroups(cwd) {
  let { exists, value } = groupsFile(cwd).read();
  return exists ? value : {};
}

/**
 * Save groups to disk.
 *
 * @param {string} cwd - Project directory
 * @param {Object<string, object>} groups
 */
function saveGroups(cwd, groups) {
  groupsFile(cwd).write(groups, { reason: 'groups' });
}

function normalizeStringList(value) {
  if (Array.isArray(value)) {
    const items = value.map((item) => typeof item === 'string' ? item.trim() : '').filter(Boolean);
    return items.length > 0 ? items : null;
  }
  if (typeof value === 'string') {
    const items = value.split(',').map((item) => item.trim()).filter(Boolean);
    return items.length > 0 ? items : null;
  }
  return null;
}

/**
 * Create or update a group.
 *
 * @param {string} cwd - Project directory
 * @param {object} config - Group configuration
 * @param {string} config.name - Group name (e.g. "backend-team")
 * @param {string} [config.provider] - Default CLI provider for agents in this group
 * @param {string} [config.model] - Default model for agents in this group
 * @param {string} [config.reasoningEffort] - Default reasoning effort for agents in this group
 * @param {Array<{provider?: string, model?: string, reasoningEffort?: string, serviceTier?: string}>} [config.profiles] - Provider/model profiles
 * @param {string} [config.runner] - Default runner for agents in this group
 * @param {string} [config.skill] - Default skill for agents in this group
 * @param {string} [config.policy] - Default policy for agents in this group
 * @param {string} [config.approval_mode] - Default approval mode for agents in this group
 * @param {number} [config.max_agents] - Max concurrent agents in this group
 * @param {number} [config.timeout] - Default timeout in seconds for agents in this group
 * @param {string[]} [config.include_dirs] - Additional directories agents can access
 * @param {string[]} [config.allowed_tools] - Provider tool allowlist passed to compatible runners
 * @param {string} [config.model_tier] - Logical model tier ('basic', 'advanced')
 * @param {string} [config.rotation_mode] - Rotation strategy ('error_fallback' or 'round_robin')
 * @param {boolean} [config.opencode_catalog_override] - Declare the exact selected model in OpenCode's process-local catalog
 * @returns {{ name: string, created: boolean }}
 */
export function createGroup(cwd, config) {
  const groups = loadGroups(cwd);
  const existed = Object.hasOwn(groups, config.name);
  if (config.name === 'none') throw new Error('Reserved group name.');
  if (!existed && !(typeof config.name === 'string' && GROUP_NAME_PATTERN.test(config.name))) {
    throw new Error(`Invalid group name "${config.name}". Use kebab-case: lowercase letters and digits separated by single hyphens (e.g. "my-team").`);
  }

  groups[config.name] = {
    ...(groups[config.name]?.__agentColumns ? { __agentColumns: groups[config.name].__agentColumns } : {}),
    ...(Array.isArray(groups[config.name]?.__agentAssignments)
      ? { __agentAssignments: groups[config.name].__agentAssignments }
      : {}),
    provider: config.provider || null,
    model: config.model || null,
    reasoningEffort: config.reasoningEffort || null,
    profiles: Array.isArray(config.profiles) ? config.profiles : [],
    roles: normalizeGroupRoles(config.roles),
    runner: config.runner || null,
    skill: config.skill || null,
    policy: config.policy || null,
    approval_mode: config.approval_mode || config.approvalMode || null,
    max_agents: config.max_agents ?? null,
    timeout: config.timeout ?? null,
    include_dirs: config.include_dirs || null,
    allowed_tools: normalizeStringList(config.allowed_tools || config.allowedTools),
    model_tier: config.model_tier || null,
    opencode_catalog_override: config.opencode_catalog_override === true || config.opencodeCatalogOverride === true,
    rotation_mode: config.rotation_mode || 'error_fallback',
    tolerances: normalizeTolerances(config.tolerances),
    created_at: existed ? groups[config.name].created_at : new Date().toISOString(),
    updated_at: new Date().toISOString(),
  };

  saveGroups(cwd, groups);
  return { name: config.name, created: !existed };
}

/** Move one cloud agent between local groups without rewriting shared Team Memory. */
export function assignCloudAgent(cwd, slug, group, column = undefined) {
  groupsFile(cwd).update(groups => {
    if (group && !Object.hasOwn(groups, group)) throw new Error('Unknown resource group');
    if (column !== undefined) {
      if (!group) throw new Error('A column assignment requires a resource group');
      let config = groups[group];
      if (column && !DEFAULT_GROUP_ROLES.includes(column)
        && !Object.hasOwn(config.roles ?? {}, column)) throw new Error('Unknown role column');
      config.__agentColumns = { ...config.__agentColumns, [slug]: column };
      return;
    }
    for (let [name, config] of Object.entries(groups)) {
      let assigned = config.__agentAssignments ?? [];
      if (!Array.isArray(assigned)) throw new Error('Invalid agent assignments');
      let next = assigned.filter(item => item !== slug);
      if (name === group) next.push(slug);
      if (next.length) config.__agentAssignments = next;
      else delete config.__agentAssignments;
    }
  }, { reason: 'agent resource-group assignment' });
}

/**
 * List all groups.
 *
 * @param {string} cwd - Project directory
 * @returns {Array<{ name: string, provider: string|null, model: string|null, profiles: Array<object>, runner: string|null, skill: string|null, policy: string|null, approval_mode: string|null, max_agents: number|null, timeout: number|null }>}
 */
export function listGroups(cwd) {
  const groups = loadGroups(cwd);
  return Object.entries(groups).map(([name, config]) => ({
    name,
    ...config,
  }));
}

/**
 * Get a single group by name.
 *
 * @param {string} cwd - Project directory
 * @param {string} name - Group name
 * @returns {object|null}
 */
export function getGroup(cwd, name) {
  const groups = loadGroups(cwd);
  return Object.hasOwn(groups, name) ? groups[name] : null;
}

/**
 * Copy a group. Agent assignments follow a rename and are omitted from a clone.
 * @param {string} cwd Project directory
 * @param {string} from Existing group name
 * @param {string} to New group name
 * @param {boolean} [rename] Move the group with its agent assignments.
 * @returns {void}
 * @throws {Error} If the source, destination or requested rename is invalid.
 */
export function copyGroup(cwd, from, to, rename = false) {
  groupsFile(cwd).update(groups => {
    if (!Object.hasOwn(groups, from)) throw new Error('Unknown resource group.');
    if (typeof to !== 'string' || !GROUP_NAME_PATTERN.test(to) || to === 'none') throw new Error('Use a kebab-case group name.');
    if (Object.hasOwn(groups, to)) throw new Error('This resource group already exists.');
    if (rename && BUILTIN_GROUP_IDS.includes(from)) throw new Error('A built-in preset cannot be renamed.');
    let updated_at = new Date().toISOString();
    if (rename) {
      groups[to] = { ...groups[from], updated_at };
      delete groups[from];
    } else {
      let clone = { ...groups[from], created_at: updated_at, updated_at };
      delete clone.__agentAssignments;
      delete clone.__agentColumns;
      groups[to] = clone;
    }
  }, { reason: rename ? 'rename group' : 'clone group' });
}

/**
 * Delete a group.
 *
 * @param {string} cwd - Project directory
 * @param {string} name - Group name
 * @returns {boolean}
 */
export function deleteGroup(cwd, name) {
  const groups = loadGroups(cwd);
  if (!Object.hasOwn(groups, name)) return false;
  if (BUILTIN_GROUP_IDS.includes(name) || readPortalConfig()?.agentPortal?.activeResourceGroup === name) {
    throw new Error('Built-in and active resource groups cannot be deleted.');
  }
  delete groups[name];
  saveGroups(cwd, groups);
  return true;
}

/**
 * @param {object} group
 * @returns {{provider: string|null, model: string|null, profile: object|null}[]} the profiles a run of the group can start with, never empty
 */
export function groupProfiles(group) {
  let all = Array.isArray(group.profiles) ? group.profiles : [];
  let enabled = all.filter(profile => isProviderEnabled(profile.provider || group.provider || defaultProvider()));
  let profiles = enabled.length > 0 ? enabled : all.slice(0, 1);
  return (profiles.length > 0 ? profiles : [null]).map(profile => ({
    provider: profile?.provider || group.provider || defaultProvider(),
    model: profile?.model || group.model || null,
    profile,
  }));
}

/**
 * Resolve the active provider/model profile for a group.
 * Maintains state across calls if rotation_mode is 'round_robin'. Only profiles on enabled providers
 * take part (provider-policy.js); when none is enabled the first profile is returned so the caller
 * refuses it with the policy's reason instead of falling back to it.
 *
 * @param {string} cwd - Project directory
 * @param {string} name - Group name
 * @param {object|null} [groupOverride] - Already-loaded group config
 * @param {(profile: ReturnType<typeof groupProfiles>[number]) => boolean} [isFree] a rotation passes over a profile
 *   that is not, unless none is
 * @returns {{ provider: string|null, model: string|null, profile: object|null }}
 */
export function getGroupNextProfile(cwd, name, groupOverride = null, isFree = () => true) {
  const group = groupOverride || getGroup(cwd, name);
  if (!group) return { provider: null, model: null, profile: null };

  const profiles = groupProfiles(group);
  if (group.rotation_mode !== 'round_robin' || !profiles[0].profile) return profiles[0];

  const states = loadGroupStates(cwd);
  if (!states[name]) {
    states[name] = { currentIndex: 0 };
  }
  const turn = states[name].currentIndex % profiles.length;
  const inTurn = [...profiles.slice(turn), ...profiles.slice(0, turn)];
  const next = inTurn.find(isFree) ?? inTurn[0];
  states[name].currentIndex = (profiles.indexOf(next) + 1) % profiles.length;
  saveGroupStates(cwd, states);
  return next;
}

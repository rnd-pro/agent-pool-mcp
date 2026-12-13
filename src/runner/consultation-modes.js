/**
 * Consultation modes of the resource policy (`modelRouting.consultations`) and their resolution for one
 * consultation. A consultation never writes, never controls the board or a tracker, never widens its
 * initiator's permissions and never runs work on the initiator's behalf; the mode only decides what it may
 * read:
 * - `advisory` (default): no tools, the peer answers from the context and proposal it was given;
 * - `investigative`: read-only tools on the resources the layers allow;
 * - `review`: an independent review in its own session, with the same read-only tools, that returns
 *   findings against the acceptance criteria and artifact revisions it was given.
 *
 * Resources a reading mode may use: `teamMemory` (the hub's Google tools, within the initiator's task
 * scope), `projectFiles` (file reads under the consultation's checkout), `projectGraph` (Project Graph
 * reads, through the hub or its CLI) and `git` (git reads in the checkout).
 *
 * Layers, least to most specific: global (`consultations`), project (`projects[id].consultations`), role
 * (`consultations.roles[slug]`, then the project's), stage (`consultations.stages[stage]`, then the
 * project's), task (the initiator's task scope `consultation`), then the request. `modes` and `resources`
 * only narrow: each layer intersects the lists before it. `mode` is the default of its layer; the most
 * specific default that is still allowed wins. `enabled: false` on any layer turns consultations off.
 *
 * The run guard enforces the result at the tool boundary (claude-run-guard.js `consultation`).
 *
 * @module agent-pool/runner/consultation-modes
 */

export const CONSULTATION_MODES = Object.freeze([
  'advisory',
  'investigative',
  'review',
]);

export const CONSULTATION_RESOURCES = Object.freeze([
  'teamMemory',
  'projectFiles',
  'projectGraph',
  'git',
]);

export const DEFAULT_CONSULTATION_MODE = 'advisory';

/**
 * @typedef {object} ConsultationLayer
 * @property {boolean} [enabled]
 * @property {string} [mode] default mode of the layer
 * @property {string[]} [modes] modes the layer allows (narrows the layers before it)
 * @property {string[]} [resources] resources the layer allows (narrows the layers before it)
 *
 * @typedef {object} ConsultationPolicy
 * @property {boolean} enabled
 * @property {string} mode
 * @property {string[]} modes
 * @property {string[]} resources
 * @property {Record<string, ConsultationLayer>} roles
 * @property {Record<string, ConsultationLayer>} stages
 *
 * @typedef {object} ConsultationGrant
 * @property {string} mode
 * @property {string[]} resources empty for an advisory consultation
 * @property {{modes: string[], resources: string[]}} allowed what the layers allow (before the request narrows it)
 * @property {Record<string, string>} sources the layer each value came from
 */

function objectOrEmpty(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function knownList(value, known) {
  return Array.isArray(value) ? known.filter(item => value.includes(item)) : undefined;
}

/**
 * One layer from untrusted input, unknown values dropped; null when it sets nothing.
 *
 * @param {unknown} value
 * @returns {ConsultationLayer|null}
 */
export function consultationLayerOf(value) {
  let next = objectOrEmpty(value);
  /** @type {ConsultationLayer} */
  let layer = {};
  if (typeof next.enabled === 'boolean') layer.enabled = next.enabled;
  if (CONSULTATION_MODES.includes(next.mode)) layer.mode = next.mode;
  let modes = knownList(next.modes, CONSULTATION_MODES);
  if (modes) layer.modes = modes;
  let resources = knownList(next.resources, CONSULTATION_RESOURCES);
  if (resources) layer.resources = resources;
  return Object.keys(layer).length ? layer : null;
}

function layerMap(value) {
  return Object.fromEntries(Object.entries(objectOrEmpty(value))
    .map(([key, layer]) => [key, consultationLayerOf(layer)])
    .filter(([key, layer]) => key && layer));
}

/**
 * The built-in consultation policy: every mode and resource allowed, advisory by default.
 *
 * @returns {ConsultationPolicy}
 */
export function builtInConsultations() {
  return {
    enabled: true,
    mode: DEFAULT_CONSULTATION_MODE,
    modes: [...CONSULTATION_MODES],
    resources: [...CONSULTATION_RESOURCES],
    roles: {},
    stages: {},
  };
}

/**
 * Merge an installation's `consultations` over the base policy.
 *
 * @param {ConsultationPolicy} base
 * @param {unknown} override
 * @returns {ConsultationPolicy}
 */
export function mergeConsultations(base, override) {
  let next = objectOrEmpty(override);
  let layer = consultationLayerOf(next) ?? {};
  return {
    enabled: layer.enabled ?? base.enabled,
    mode: layer.mode ?? base.mode,
    modes: layer.modes ?? base.modes,
    resources: layer.resources ?? base.resources,
    roles: {
      ...base.roles,
      ...layerMap(next.roles),
    },
    stages: {
      ...base.stages,
      ...layerMap(next.stages),
    },
  };
}

/**
 * The consultation layer of a project (`projects[id].consultations`), with its role and stage layers.
 *
 * @param {unknown} value
 * @returns {(ConsultationLayer & {roles: Record<string, ConsultationLayer>, stages: Record<string, ConsultationLayer>})|null}
 */
export function projectConsultations(value) {
  let next = objectOrEmpty(value);
  let roles = layerMap(next.roles);
  let stages = layerMap(next.stages);
  let layer = consultationLayerOf(next);
  if (!layer && !Object.keys(roles).length && !Object.keys(stages).length) return null;
  return {
    ...layer,
    roles,
    stages,
  };
}

/**
 * The ordered layers of one consultation, least specific first.
 *
 * @param {{consultations: ConsultationPolicy, projects?: Record<string, {consultations?: any}>}} policy
 * @param {object} context
 * @param {string|null} [context.projectId]
 * @param {string|null} [context.role] the initiator's role
 * @param {string|null} [context.stage] the initiator's stage
 * @param {unknown} [context.task] the initiator's task layer (task scope `consultation`)
 * @returns {Array<[string, ConsultationLayer|null|undefined]>}
 */
export function consultationLayers(policy, { projectId = null, role = null, stage = null, task = null } = {}) {
  let global = policy.consultations ?? builtInConsultations();
  let project = projectId ? policy.projects?.[projectId]?.consultations ?? null : null;
  return [
    ['global', global],
    ['project', project],
    ['role', role ? global.roles?.[role] : null],
    ['role', role ? project?.roles?.[role] : null],
    ['stage', stage ? global.stages?.[stage] : null],
    ['stage', stage ? project?.stages?.[stage] : null],
    ['task', consultationLayerOf(task)],
  ];
}

function refusal(reason, message) {
  return {
    ok: false,
    reason,
    message,
  };
}

/**
 * The mode and resources of one consultation, or why it may not run.
 *
 * @param {{consultations: ConsultationPolicy, projects?: Record<string, {consultations?: any}>}} policy
 * @param {object} context
 * @param {string|null} [context.projectId]
 * @param {string|null} [context.role]
 * @param {string|null} [context.stage]
 * @param {unknown} [context.task]
 * @param {unknown} [context.mode] the requested mode; default: the layers' default
 * @param {unknown} [context.resources] the requested resources; default: every allowed one
 * @returns {({ok: true} & ConsultationGrant)|{ok: false, reason: string, message: string}}
 */
export function resolveConsultation(policy, { projectId = null, role = null, stage = null, task = null, mode = null, resources = null } = {}) {
  let layers = consultationLayers(policy, {
    projectId,
    role,
    stage,
    task,
  });
  let off = layers.find(([, layer]) => layer?.enabled === false);
  if (off) return refusal('consultations_disabled', `Consultations are off on the ${off[0]} layer of the resource policy.`);
  let allowedModes = [...CONSULTATION_MODES];
  let allowedResources = [...CONSULTATION_RESOURCES];
  /** @type {Record<string, string>} */
  let sources = {
    modes: 'global',
    resources: 'global',
  };
  for (let [name, layer] of layers) {
    if (layer?.modes) {
      allowedModes = allowedModes.filter(item => layer.modes.includes(item));
      sources.modes = name;
    }
    if (layer?.resources) {
      allowedResources = allowedResources.filter(item => layer.resources.includes(item));
      sources.resources = name;
    }
  }
  if (!allowedModes.length) return refusal('consultation_mode_not_allowed', `No consultation mode is allowed (modes narrowed to none on the ${sources.modes} layer).`);

  let chosen;
  if (mode !== null && mode !== undefined && mode !== '') {
    if (!CONSULTATION_MODES.includes(String(mode))) {
      return refusal('unknown_consultation_mode', `Unknown consultation mode "${mode}"; use ${CONSULTATION_MODES.join(', ')}.`);
    }
    if (!allowedModes.includes(String(mode))) {
      return refusal('consultation_mode_not_allowed', `Consultation mode "${mode}" is not allowed here (the ${sources.modes} layer allows ${allowedModes.join(', ')}).`);
    }
    chosen = String(mode);
    sources.mode = 'request';
  } else {
    let fallback = [...layers].reverse().find(([, layer]) => layer?.mode && allowedModes.includes(layer.mode));
    chosen = fallback ? fallback[1].mode : allowedModes[0];
    sources.mode = fallback ? fallback[0] : sources.modes;
  }
  let allowed = {
    modes: allowedModes,
    resources: allowedResources,
  };
  if (chosen === 'advisory') {
    return {
      ok: true,
      mode: chosen,
      resources: [],
      allowed,
      sources,
    };
  }

  let granted = allowedResources;
  if (Array.isArray(resources)) {
    let unknown = resources.filter(item => !CONSULTATION_RESOURCES.includes(item));
    if (unknown.length) return refusal('unknown_consultation_resource', `Unknown consultation resource ${unknown.map(item => `"${item}"`).join(', ')}; use ${CONSULTATION_RESOURCES.join(', ')}.`);
    let denied = resources.filter(item => !allowedResources.includes(item));
    if (denied.length) {
      return refusal('consultation_resource_not_allowed', `Resource ${denied.join(', ')} is not allowed here (the ${sources.resources} layer allows ${allowedResources.join(', ') || 'none'}).`);
    }
    granted = CONSULTATION_RESOURCES.filter(item => resources.includes(item));
    sources.resources = 'request';
  }
  return {
    ok: true,
    mode: chosen,
    resources: granted,
    allowed,
    sources,
  };
}

function layerErrors(value, label) {
  let errors = [];
  if (value === undefined) return errors;
  let next = objectOrEmpty(value);
  if (value !== next) return [`${label}: must be an object`];
  if (next.enabled !== undefined && typeof next.enabled !== 'boolean') errors.push(`${label}.enabled: must be true or false`);
  if (next.mode !== undefined && !CONSULTATION_MODES.includes(next.mode)) errors.push(`${label}.mode: must be one of ${CONSULTATION_MODES.join(', ')}`);
  for (let [key, known] of [['modes', CONSULTATION_MODES], ['resources', CONSULTATION_RESOURCES]]) {
    let list = next[key];
    if (list !== undefined && (!Array.isArray(list) || list.some(item => !known.includes(item)))) {
      errors.push(`${label}.${key}: must be a list of ${known.join(', ')}`);
    }
  }
  if (next.mode !== undefined && Array.isArray(next.modes) && !next.modes.includes(next.mode)) {
    errors.push(`${label}.mode: must be one of the layer's own modes`);
  }
  return errors;
}

function nestedErrors(value, label) {
  let next = objectOrEmpty(value);
  return [
    ...layerErrors(value, label),
    ...['roles', 'stages'].flatMap(key => Object.entries(objectOrEmpty(next[key])).flatMap(([name, layer]) => layerErrors(layer, `${label}.${key}.${name}`))),
  ];
}

/**
 * Every problem of the consultation settings of a policy document (global and project layers).
 *
 * @param {object} modelRouting
 * @returns {string[]}
 */
export function consultationPolicyErrors(modelRouting) {
  let routing = objectOrEmpty(modelRouting);
  return [
    ...nestedErrors(routing.consultations, 'modelRouting.consultations'),
    ...Object.entries(objectOrEmpty(routing.projects)).flatMap(([id, layer]) => nestedErrors(objectOrEmpty(layer).consultations, `modelRouting.projects.${id}.consultations`)),
  ];
}

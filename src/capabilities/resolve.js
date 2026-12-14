/**
 * Resolution of one capability route: which resource performs a capability for a step, under which
 * ceilings, with the layer every value came from. Layers, least to most specific: global, project,
 * workflow (its defaults), step (the workflow's step), run (the caller's request). Portal resolves it for
 * the preview and at intake; Agent Pool resolves it again before every dispatch with the same function, so
 * a route the preview shows is the route that runs.
 *
 * Rules:
 * - selection (resource, quality, priority): the most specific layer wins;
 * - ceilings (maxCost, allow, roles, effects): each layer may only narrow; a widening is ignored and noted;
 *   the installation's costCeiling is the first ceiling;
 * - a pin (`resource@model`) fixes the resource for its layer and every layer below; a later pin or
 *   resource is ignored and noted, unless that layer carries an `override` record (approvedBy, reason);
 * - a pinned resource that cannot run refuses with pinned_resource_unavailable, never a substitute, unless
 *   the pinning layer allows `fallbackOnPin`;
 * - fallback uses only the list of the layer that made the selection, and each fallback passes the same
 *   checks: a paid fallback needs its own authorization, so no paid route is ever implied;
 * - with no selection, the resources offering the capability are candidates in catalog order, paid ones
 *   excluded (a paid resource runs only when a layer names it).
 *
 * @module agent-pool/capabilities/resolve
 */
import { EFFECTS, capabilityError, contractOf, costRank } from './contract.js';

export const CAPABILITY_LAYERS = Object.freeze([
  'global',
  'project',
  'workflow',
  'step',
  'run',
]);

/**
 * @typedef {import('./policy.js').CapabilityPolicy} CapabilityPolicy
 * @typedef {import('./policy.js').CapabilityResource} CapabilityResource
 * @typedef {{available: boolean, reason?: string|null, detail?: string|null}} Availability
 */

/**
 * @typedef {object} CapabilityRequest
 * @property {string} capability
 * @property {string|null} [projectId]
 * @property {string|null} [workflowId]
 * @property {string|null} [stepId]
 * @property {{resource?: string, pin?: string, maxCost?: string, allow?: string[], fallback?: string[], quality?: string, priority?: number, override?: object}|null} [run]
 * @property {{role?: string|null, consultation?: boolean}|null} [consumer]
 */

function layerEntry(layer, capability) {
  if (!layer) return {};
  return {
    ...(layer['*'] ?? {}),
    ...(layer[capability] ?? {}),
  };
}

function validOverride(entry) {
  return Boolean(entry.override?.approvedBy && entry.override?.reason);
}

/**
 * @param {CapabilityResource} resource
 * @returns {boolean}
 */
export function paidAuthorized(resource) {
  let authorization = resource.authorization;
  return Boolean(authorization
    && authorization.approvedBy
    && !Number.isNaN(Date.parse(authorization.approvedAt))
    && authorization.maxUsdPerDay > 0
    && authorization.maxUsdPerRequest > 0
    && resource.priceUsdPerRequest > 0);
}

function parsePin(pin) {
  let [resource, model = null] = String(pin).split('@');
  return {
    resource,
    model,
  };
}

/**
 * The layer entries of a request, least specific first.
 *
 * @param {CapabilityRequest} request
 * @param {CapabilityPolicy} policy
 * @returns {Array<[string, Record<string, any>]>}
 */
export function layerEntries(request, policy) {
  let capability = request.capability;
  let workflow = request.workflowId ? policy.workflows[request.workflowId] : null;
  return [
    [
      'global',
      layerEntry(policy.global, capability),
    ],
    [
      'project',
      layerEntry(request.projectId ? policy.projects[request.projectId] : null, capability),
    ],
    [
      'workflow',
      layerEntry(workflow?.defaults, capability),
    ],
    [
      'step',
      layerEntry(workflow && request.stepId ? workflow.steps[request.stepId] : null, capability),
    ],
    [
      'run',
      request.run ?? {},
    ],
  ];
}

function narrowList(current, next) {
  if (!current) return [...next];
  return current.filter(item => next.includes(item));
}

/**
 * Ceilings after every layer: each may narrow, none may widen.
 *
 * @param {Array<[string, Record<string, any>]>} entries
 * @param {CapabilityPolicy} policy
 * @param {object[]} notes
 */
function resolveCeilings(entries, policy, notes) {
  let ceilings = {
    maxCost: policy.costCeiling,
    allow: null,
    roles: null,
    effects: [...EFFECTS],
  };
  let sources = {
    maxCost: 'installation',
    allow: null,
    roles: null,
    effects: 'contract',
  };
  for (let [layer, entry] of entries) {
    if (entry.maxCost !== undefined) {
      if (costRank(entry.maxCost) >= 0 && costRank(entry.maxCost) <= costRank(ceilings.maxCost)) {
        ceilings.maxCost = entry.maxCost;
        sources.maxCost = layer;
      } else {
        notes.push({
          layer,
          setting: 'maxCost',
          reason: 'ceiling_kept',
          message: `${layer} asks for ${entry.maxCost}; the ${sources.maxCost} ceiling ${ceilings.maxCost} stays`,
        });
      }
    }
    for (let field of ['allow', 'roles', 'effects']) {
      if (!Array.isArray(entry[field])) continue;
      let widened = ceilings[field] ? entry[field].filter(item => !ceilings[field].includes(item)) : [];
      ceilings[field] = narrowList(ceilings[field], entry[field]);
      sources[field] = layer;
      if (widened.length) {
        notes.push({
          layer,
          setting: field,
          reason: 'grant_narrowed_only',
          message: `${layer} lists ${widened.join(', ')}, outside the grant of an earlier layer; not granted`,
        });
      }
    }
  }
  return {
    ceilings,
    sources,
  };
}

/**
 * Selection after every layer: pins first, then the most specific resource.
 *
 * @param {Array<[string, Record<string, any>]>} entries
 * @param {object[]} notes
 */
function resolveSelection(entries, notes) {
  let pin = null;
  let selected = null;
  let override = null;
  let quality = null;
  let priority = null;
  for (let [layer, entry] of entries) {
    if (entry.pin) {
      let next = parsePin(entry.pin);
      if (!pin || (pin.resource === next.resource && pin.model === next.model)) {
        pin ??= {
          ...next,
          layer,
        };
      } else if (validOverride(entry)) {
        override = {
          layer,
          replaced: `${pin.resource}@${pin.model ?? ''}`,
          ...entry.override,
        };
        pin = {
          ...next,
          layer,
        };
      } else {
        notes.push({
          layer,
          setting: 'pin',
          reason: 'pin_kept',
          message: `${layer} pins ${entry.pin}; the ${pin.layer} pin ${pin.resource}@${pin.model ?? ''} stays (no override record)`,
        });
      }
    }
    if (entry.resource) {
      if (pin && entry.resource !== pin.resource) {
        if (validOverride(entry)) {
          override = {
            layer,
            replaced: `${pin.resource}@${pin.model ?? ''}`,
            ...entry.override,
          };
          pin = null;
          selected = {
            resource: entry.resource,
            layer,
          };
        } else {
          notes.push({
            layer,
            setting: 'resource',
            reason: 'pin_kept',
            message: `${layer} selects ${entry.resource}; the ${pin.layer} pin ${pin.resource} stays (no override record)`,
          });
        }
      } else if (!pin) {
        selected = {
          resource: entry.resource,
          layer,
        };
      }
    }
    if (entry.quality !== undefined) {
      quality = {
        value: entry.quality,
        layer,
      };
    }
    if (entry.priority !== undefined) {
      priority = {
        value: entry.priority,
        layer,
      };
    }
  }
  return {
    pin,
    selected,
    override,
    quality,
    priority,
  };
}

/**
 * Why a resource cannot perform this route; empty when it can.
 *
 * @param {string} id
 * @param {object} context
 * @returns {string[]}
 */
function rejectReasons(id, { capability, policy, ceilings, availability, pinModel }) {
  let resource = policy.resources[id];
  if (!resource) return ['unknown_resource'];
  let reasons = [];
  if (!resource.capabilities.includes(capability)) reasons.push('lacks_capability');
  if (!resource.enabled) reasons.push('disabled');
  if (ceilings.allow && !ceilings.allow.includes(id)) reasons.push('not_allowed');
  if (costRank(resource.cost) > costRank(ceilings.maxCost)) reasons.push('cost_ceiling');
  if (resource.cost === 'paid' && !paidAuthorized(resource)) reasons.push('paid_not_authorized');
  if (pinModel && resource.model !== pinModel) reasons.push('pin_model_mismatch');
  if (!reasons.length) {
    let state = availability(resource);
    if (!state?.available) reasons.push(`unavailable:${state?.reason ?? 'unknown'}`);
  }
  return reasons;
}

function refusalOf(code, message, route) {
  return {
    ...route,
    ok: false,
    refusal: capabilityError(code, message, {
      candidates: route.candidates,
    }),
  };
}

/**
 * Resolve one capability route.
 *
 * @param {CapabilityRequest} request
 * @param {CapabilityPolicy} policy
 * @param {object} [options]
 * @param {(resource: CapabilityResource) => Availability} [options.availability]
 * @returns {object} the route; `ok: false` with a `refusal` when nothing may run
 */
export function resolveCapabilityRoute(request, policy, { availability = () => ({ available: true }) } = {}) {
  let capability = String(request.capability ?? '');
  let contract = contractOf(capability, policy.contracts);
  let notes = [];
  let base = {
    ok: false,
    capability,
    effect: contract?.effect ?? null,
    projectId: request.projectId ?? null,
    workflowId: request.workflowId ?? null,
    stepId: request.stepId ?? null,
    resource: null,
    provider: null,
    model: null,
    version: null,
    kind: null,
    adapter: null,
    cost: null,
    pinned: false,
    pin: null,
    override: null,
    fallbackUsed: null,
    quality: null,
    priority: null,
    sources: {},
    ceilings: {},
    candidates: [],
    notes,
    refusal: null,
  };
  if (!contract) return refusalOf('unknown_capability', `No contract names the capability "${capability}".`, base);

  let entries = layerEntries(request, policy);
  let { ceilings, sources } = resolveCeilings(entries, policy, notes);
  let { pin, selected, override, quality, priority } = resolveSelection(entries, notes);
  let entryAt = layer => entries.find(([name]) => name === layer)?.[1] ?? {};
  let selectionLayer = pin?.layer ?? selected?.layer ?? null;
  let primary = pin?.resource ?? selected?.resource ?? null;
  let fallbackAllowed = !pin || entryAt(pin.layer).fallbackOnPin === true;
  let fallback = selectionLayer && fallbackAllowed ? (entryAt(selectionLayer).fallback ?? []) : [];
  let candidates = primary
    ? [
      primary,
      ...fallback.filter(id => id !== primary),
    ]
    : Object.values(policy.resources).filter(resource => resource.capabilities.includes(capability)).map(resource => resource.id);
  let route = {
    ...base,
    pin: pin ? {
      resource: pin.resource,
      model: pin.model,
      layer: pin.layer,
    } : null,
    pinned: Boolean(pin),
    override,
    quality: quality?.value ?? null,
    priority: priority?.value ?? null,
    ceilings,
    sources: {
      ...sources,
      resource: selectionLayer ?? 'catalog',
      fallback: fallback.length ? selectionLayer : null,
      quality: quality?.layer ?? null,
      priority: priority?.layer ?? null,
    },
  };
  route.candidates = candidates.map((id, index) => {
    let role = primary ? (index === 0 ? 'primary' : 'fallback') : 'catalog';
    let reasons = rejectReasons(id, {
      capability,
      policy,
      ceilings,
      availability,
      pinModel: index === 0 && pin ? pin.model : null,
    });
    if (role === 'catalog' && policy.resources[id]?.cost === 'paid') reasons.push('paid_needs_selection');
    return {
      resource: id,
      role,
      cost: policy.resources[id]?.cost ?? null,
      accepted: reasons.length === 0,
      reasons,
    };
  });

  let chosen = route.candidates.find(candidate => candidate.accepted);
  let first = route.candidates[0];
  if (pin && !first?.accepted && !fallbackAllowed) {
    return refusalOf('pinned_resource_unavailable', `The ${pin.layer} pin ${pin.resource}@${pin.model ?? ''} cannot run (${first?.reasons.join(', ')}); no substitute is used.`, route);
  }
  if (selectionLayer === 'run' && first?.reasons.includes('not_allowed')) {
    return refusalOf('permission_denied', `The run asks for ${primary}, outside the ${sources.allow} allow-list.`, route);
  }
  if (!chosen) {
    let paidOnly = route.candidates.some(candidate => candidate.reasons.length === 1 && candidate.reasons[0] === 'paid_not_authorized');
    if (paidOnly) {
      return refusalOf('paid_not_authorized', 'The only usable route is a paid resource without an authorization record; nothing was sent.', route);
    }
    let detail = route.candidates.length ? route.candidates.map(candidate => `${candidate.resource}: ${candidate.reasons.join(', ')}`).join('; ') : 'no resource offers it';
    return refusalOf('no_capable_resource', `No resource may perform ${capability} here (${detail}).`, route);
  }

  if (!ceilings.effects.includes(contract.effect)) {
    return refusalOf('permission_denied', `The ${sources.effects} layer does not grant the ${contract.effect} effect.`, route);
  }
  let consumer = request.consumer ?? {};
  if (consumer.consultation && contract.effect === 'write') {
    return refusalOf('permission_denied', 'A consultation inherits its task scope read-only and may not run a write capability.', route);
  }
  if (ceilings.roles && !ceilings.roles.includes(String(consumer.role ?? ''))) {
    return refusalOf('permission_denied', `The ${sources.roles} layer allows only ${ceilings.roles.join(', ') || 'no role'} to invoke ${capability}.`, route);
  }

  let resource = policy.resources[chosen.resource];
  return {
    ...route,
    ok: true,
    resource: resource.id,
    provider: resource.provider,
    model: resource.model,
    version: resource.version,
    kind: resource.kind,
    adapter: resource.adapter,
    cost: resource.cost,
    credentialRef: resource.credential ? policy.credentials[resource.credential] ?? null : null,
    fallbackUsed: chosen !== first ? {
      from: first.resource,
      reasons: first.reasons,
    } : null,
  };
}

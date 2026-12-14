/**
 * The capability contract (capability/v1): the vocabulary of operations a workflow step may require, the
 * typed input of each, artifact references, cost classes and the error set. Capabilities name operations
 * (image.generate, speech.transcribe), not runner guarantees: the executor vocabulary of the resource policy
 * stays separate. Schemas follow the JSON Schema subset Agent Connectors uses (type, required, properties,
 * enum, pattern, items, bounds); media travel as artifact references, never as bytes.
 *
 * @module agent-pool/capabilities/contract
 */
import crypto from 'node:crypto';

export const CAPABILITY_CONTRACT = 'capability/v1';

/** Cost classes, cheapest first: a ceiling admits its own class and every class before it. */
export const COST_CLASSES = Object.freeze([
  'free',
  'subscription',
  'paid',
]);

/** Resource kinds: how a resource performs a capability. */
export const RESOURCE_KINDS = Object.freeze([
  'agent',
  'cli',
  'api',
  'local',
  'mock',
]);

export const EFFECTS = Object.freeze([
  'read',
  'write',
]);

/**
 * Error codes with their class: `terminal` (do not retry), `decision` (park for the owner), `wait`
 * (capacity or quota; retry later).
 */
export const CAPABILITY_ERRORS = Object.freeze({
  invalid_input: 'terminal',
  unknown_capability: 'terminal',
  no_capable_resource: 'decision',
  pinned_resource_unavailable: 'decision',
  paid_not_authorized: 'decision',
  permission_denied: 'terminal',
  quota_exhausted: 'wait',
  adapter_failed: 'terminal',
  timeout: 'terminal',
  cancelled: 'terminal',
  outcome_unknown: 'decision',
});

export const ARTIFACT_REF_PATTERN = '^art:sha256:[0-9a-f]{64}$';
const ARTIFACT_REF_RE = new RegExp(ARTIFACT_REF_PATTERN);
export const CUSTOM_CAPABILITY_RE = /^custom\.[a-z0-9-]+\.[a-z0-9-]+$/;

const ARTIFACT_REF = {
  type: 'string',
  pattern: ARTIFACT_REF_PATTERN,
};

const SIZE = {
  type: 'object',
  properties: {
    width: {
      type: 'integer',
      minimum: 16,
      maximum: 8192,
    },
    height: {
      type: 'integer',
      minimum: 16,
      maximum: 8192,
    },
  },
  additionalProperties: false,
};

const ARTIFACT_OUTPUT = {
  type: 'object',
  required: [
    'artifacts',
  ],
  properties: {
    artifacts: {
      type: 'array',
      items: ARTIFACT_REF,
    },
    result: {
      type: 'object',
    },
  },
};

/**
 * @typedef {object} CapabilityContract
 * @property {'read'|'write'} effect
 * @property {object} input JSON Schema subset
 * @property {object} output JSON Schema subset
 * @property {string} [description]
 */

/** @type {Readonly<Record<string, CapabilityContract>>} */
export const BUILT_IN_CONTRACTS = Object.freeze({
  'image.generate': {
    effect: 'write',
    description: 'Make one image from a text prompt and optional style references.',
    input: {
      type: 'object',
      required: [
        'prompt',
      ],
      properties: {
        prompt: {
          type: 'string',
          minLength: 1,
          maxLength: 8000,
        },
        references: {
          type: 'array',
          items: ARTIFACT_REF,
        },
        size: SIZE,
        background: {
          enum: [
            'transparent',
            'opaque',
          ],
        },
      },
      additionalProperties: false,
    },
    output: ARTIFACT_OUTPUT,
  },
  'image.edit': {
    effect: 'write',
    description: 'Change one source image by an instruction.',
    input: {
      type: 'object',
      required: [
        'instruction',
        'source',
      ],
      properties: {
        instruction: {
          type: 'string',
          minLength: 1,
          maxLength: 8000,
        },
        source: ARTIFACT_REF,
        references: {
          type: 'array',
          items: ARTIFACT_REF,
        },
        size: SIZE,
        background: {
          enum: [
            'transparent',
            'opaque',
          ],
        },
      },
      additionalProperties: false,
    },
    output: ARTIFACT_OUTPUT,
  },
  'image.inspect': {
    effect: 'read',
    description: 'Read size, alpha and digest of an image without a model.',
    input: {
      type: 'object',
      required: [
        'image',
      ],
      properties: {
        image: ARTIFACT_REF,
      },
      additionalProperties: false,
    },
    output: ARTIFACT_OUTPUT,
  },
  'speech.synthesize': {
    effect: 'write',
    description: 'Speak a text with a voice.',
    input: {
      type: 'object',
      required: [
        'text',
      ],
      properties: {
        text: {
          type: 'string',
          minLength: 1,
          maxLength: 20000,
        },
        voice: {
          type: 'string',
          maxLength: 80,
        },
        style: {
          type: 'string',
          maxLength: 2000,
        },
      },
      additionalProperties: false,
    },
    output: ARTIFACT_OUTPUT,
  },
  'speech.transcribe': {
    effect: 'read',
    description: 'Transcribe audio with word timings.',
    input: {
      type: 'object',
      required: [
        'audio',
      ],
      properties: {
        audio: ARTIFACT_REF,
        language: {
          type: 'string',
          pattern: '^[a-z]{2}(-[A-Z]{2})?$',
        },
      },
      additionalProperties: false,
    },
    output: ARTIFACT_OUTPUT,
  },
  'vision.analyze': {
    effect: 'read',
    description: 'Look at an image and answer a question or checklist.',
    input: {
      type: 'object',
      required: [
        'image',
        'question',
      ],
      properties: {
        image: ARTIFACT_REF,
        question: {
          type: 'string',
          minLength: 1,
          maxLength: 8000,
        },
      },
      additionalProperties: false,
    },
    output: ARTIFACT_OUTPUT,
  },
  'browser.capture': {
    effect: 'read',
    description: 'Capture a page of a browser as an image.',
    input: {
      type: 'object',
      required: [
        'url',
      ],
      properties: {
        url: {
          type: 'string',
          pattern: '^(https?|file)://',
          maxLength: 2000,
        },
        viewport: SIZE,
      },
      additionalProperties: false,
    },
    output: ARTIFACT_OUTPUT,
  },
  'video.generate': {
    effect: 'write',
    description: 'Make a short video from a prompt.',
    input: {
      type: 'object',
      required: [
        'prompt',
      ],
      properties: {
        prompt: {
          type: 'string',
          minLength: 1,
          maxLength: 8000,
        },
        durationS: {
          type: 'number',
          minimum: 1,
          maximum: 600,
        },
      },
      additionalProperties: false,
    },
    output: ARTIFACT_OUTPUT,
  },
});

/**
 * @param {string} cost
 * @returns {number} -1 for an unknown class
 */
export function costRank(cost) {
  return COST_CLASSES.indexOf(cost);
}

/**
 * @param {unknown} value
 * @returns {boolean}
 */
export function isArtifactRef(value) {
  return typeof value === 'string' && ARTIFACT_REF_RE.test(value);
}

/**
 * @param {string} hex sha256 digest
 * @returns {string}
 */
export function artifactRef(hex) {
  return `art:sha256:${hex}`;
}

/**
 * @param {string} code one of CAPABILITY_ERRORS
 * @param {string} message
 * @param {object} [details]
 * @returns {{code: string, class: string, message: string, details: object}}
 */
export function capabilityError(code, message, details = {}) {
  return {
    code,
    class: CAPABILITY_ERRORS[code] ?? 'terminal',
    message,
    details,
  };
}

/**
 * The contract of a capability: built-in, or a custom one declared in the policy.
 *
 * @param {string} capability
 * @param {Record<string, CapabilityContract>} [custom]
 * @returns {CapabilityContract|null}
 */
export function contractOf(capability, custom = {}) {
  if (Object.hasOwn(BUILT_IN_CONTRACTS, capability)) return BUILT_IN_CONTRACTS[capability];
  if (CUSTOM_CAPABILITY_RE.test(capability) && Object.hasOwn(custom, capability)) return custom[capability];
  return null;
}

const TYPE_CHECKS = {
  object: value => Boolean(value) && typeof value === 'object' && !Array.isArray(value),
  array: value => Array.isArray(value),
  string: value => typeof value === 'string',
  integer: value => Number.isInteger(value),
  number: value => typeof value === 'number' && Number.isFinite(value),
  boolean: value => typeof value === 'boolean',
};

/**
 * Validate a value against the JSON Schema subset of the contracts.
 *
 * @param {object} schema
 * @param {unknown} value
 * @param {string} [at]
 * @returns {string[]} problems, empty when valid
 */
export function schemaErrors(schema, value, at = 'input') {
  if (!schema || typeof schema !== 'object') return [];
  let errors = [];
  if (schema.type && !TYPE_CHECKS[schema.type]?.(value)) return [`${at}: must be ${schema.type}`];
  if (schema.enum && !schema.enum.includes(value)) errors.push(`${at}: must be one of ${schema.enum.join(', ')}`);
  if (typeof value === 'string') {
    if (Number.isFinite(schema.minLength) && value.length < schema.minLength) errors.push(`${at}: too short`);
    if (Number.isFinite(schema.maxLength) && value.length > schema.maxLength) errors.push(`${at}: longer than ${schema.maxLength}`);
    if (schema.pattern && !new RegExp(schema.pattern).test(value)) errors.push(`${at}: does not match ${schema.pattern}`);
  }
  if (typeof value === 'number') {
    if (Number.isFinite(schema.minimum) && value < schema.minimum) errors.push(`${at}: below ${schema.minimum}`);
    if (Number.isFinite(schema.maximum) && value > schema.maximum) errors.push(`${at}: above ${schema.maximum}`);
  }
  if (Array.isArray(value) && schema.items) {
    value.forEach((item, index) => errors.push(...schemaErrors(schema.items, item, `${at}[${index}]`)));
  }
  if (TYPE_CHECKS.object(value)) {
    let record = /** @type {Record<string, unknown>} */ (value);
    for (let name of schema.required ?? []) {
      if (record[name] === undefined) errors.push(`${at}.${name}: required`);
    }
    let properties = schema.properties ?? {};
    for (let [name, item] of Object.entries(record)) {
      if (Object.hasOwn(properties, name)) errors.push(...schemaErrors(properties[name], item, `${at}.${name}`));
      else if (schema.additionalProperties === false) errors.push(`${at}.${name}: not allowed`);
    }
  }
  return errors;
}

/**
 * Artifact references of an input, in a stable order (the inputs a record and a manifest name).
 *
 * @param {unknown} input
 * @returns {string[]}
 */
export function inputArtifactRefs(input) {
  let refs = [];
  let visit = (value) => {
    if (isArtifactRef(value)) refs.push(value);
    else if (Array.isArray(value)) value.forEach(visit);
    else if (TYPE_CHECKS.object(value)) Object.keys(value).sort().forEach(key => visit(value[key]));
  };
  visit(input);
  return refs;
}

/**
 * JSON with sorted keys, so equal inputs hash equally.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (TYPE_CHECKS.object(value)) {
    return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * @param {unknown} value
 * @returns {string} sha256 hex
 */
export function sha256Of(value) {
  return crypto.createHash('sha256').update(typeof value === 'string' || Buffer.isBuffer(value) ? value : canonicalJson(value)).digest('hex');
}

/**
 * The idempotency key of an invocation: the caller's request id, or a digest of what decides its result
 * (capability, resource, model and version, normalized input, task and step). A provider swap or a new
 * pin gives a new key; the same request on the same route gives the same key.
 *
 * @param {object} parts
 * @param {string} parts.capability
 * @param {string} parts.resource
 * @param {string|null} [parts.model]
 * @param {string|null} [parts.version]
 * @param {unknown} parts.input
 * @param {string|null} [parts.taskId]
 * @param {string|null} [parts.stepId]
 * @param {string|null} [parts.requestId]
 * @returns {string}
 */
export function idempotencyKey(parts) {
  if (parts.requestId) return `request:${sha256Of(String(parts.requestId))}`;
  return `sha256:${sha256Of({
    capability: parts.capability,
    resource: parts.resource,
    model: parts.model ?? null,
    version: parts.version ?? null,
    input: parts.input,
    taskId: parts.taskId ?? null,
    stepId: parts.stepId ?? null,
  })}`;
}

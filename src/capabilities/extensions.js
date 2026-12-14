/**
 * Capability extensions: a capability that is not built in plugs in through a descriptor and an adapter,
 * with no change to this core. The policy lists descriptor files (`agentPortal.capabilities.extensions`,
 * absolute paths); a descriptor (capability-extension/v1) declares custom contracts, the adapters that
 * perform them and the sha256 of every file it ships:
 *
 *   {
 *     "schema": "capability-extension/v1",
 *     "id": "<namespace>",
 *     "contracts": { "custom.<namespace>.<name>": { "effect", "input", "output", "description" } },
 *     "adapters": { "<adapter name>": { "module": "adapter.js" } },
 *     "files": { "adapter.js": "<sha256>", "<helper>.js": "<sha256>" }
 *   }
 *
 * Resources stay in the policy and name the adapter like a built-in one, so cost, limits, pins, grants and
 * admission apply unchanged. A file whose digest differs, a path outside the descriptor's folder (also
 * through a symlink) or a name that shadows a built-in adapter is refused; the resource then reports its
 * adapter as unknown and never runs. The module is imported only after its digest matched.
 *
 * @module agent-pool/capabilities/extensions
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { canonicalPath, isInside } from '../isolation/path-guard.js';
import { ADAPTERS } from './adapters/index.js';
import { CUSTOM_CAPABILITY_RE } from './contract.js';

export const EXTENSION_SCHEMA = 'capability-extension/v1';
const EXTENSION_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const ADAPTER_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

/**
 * @typedef {object} ExtensionAdapterRef
 * @property {string} extension descriptor id
 * @property {string} file absolute module path
 * @property {string} sha256
 */

/**
 * @typedef {object} ExtensionSet
 * @property {Record<string, import('./contract.js').CapabilityContract>} contracts
 * @property {Record<string, ExtensionAdapterRef>} adapters
 * @property {string[]} problems
 */

function isObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/**
 * A file of a descriptor's folder; null when the name leaves the folder or the file is missing.
 *
 * @param {string} dir
 * @param {string} name
 * @returns {string|null}
 */
function shippedFile(dir, name) {
  let file = path.resolve(dir, String(name));
  if (!isInside(file, dir) || !fs.existsSync(file)) return null;
  return isInside(canonicalPath(file), canonicalPath(dir)) ? file : null;
}

/**
 * @param {string} descriptorPath
 * @param {ExtensionSet} set
 */
function readDescriptor(descriptorPath, set) {
  let at = `capabilities.extensions: ${path.basename(descriptorPath)}`;
  if (!path.isAbsolute(descriptorPath)) {
    set.problems.push(`${at}: descriptor paths are absolute`);
    return;
  }
  let descriptor;
  try {
    descriptor = JSON.parse(fs.readFileSync(descriptorPath, 'utf8'));
  } catch (error) {
    set.problems.push(`${at}: unreadable (${error.code ?? error.name})`);
    return;
  }
  if (!isObject(descriptor) || descriptor.schema !== EXTENSION_SCHEMA) {
    set.problems.push(`${at}: schema must be ${EXTENSION_SCHEMA}`);
    return;
  }
  if (!EXTENSION_ID_RE.test(String(descriptor.id ?? ''))) {
    set.problems.push(`${at}: id must be lowercase letters, digits and dashes`);
    return;
  }
  let dir = path.dirname(descriptorPath);
  let digests = isObject(descriptor.files) ? descriptor.files : {};
  let mismatched = Object.entries(digests).filter(([name, sha256]) => {
    let file = shippedFile(dir, name);
    return !file || !SHA256_RE.test(String(sha256)) || sha256File(file) !== sha256;
  }).map(([name]) => name);
  if (mismatched.length) {
    set.problems.push(`${at}: ${mismatched.join(', ')} missing, outside the folder or not matching its sha256; the extension is not loaded`);
    return;
  }
  for (let [name, contract] of Object.entries(isObject(descriptor.contracts) ? descriptor.contracts : {})) {
    if (!CUSTOM_CAPABILITY_RE.test(name) || !name.startsWith(`custom.${descriptor.id}.`)) {
      set.problems.push(`${at}: contract ${name} must be named custom.${descriptor.id}.<name>`);
    } else if (Object.hasOwn(set.contracts, name) || !isObject(contract)) {
      set.problems.push(`${at}: contract ${name} is declared twice or is not an object`);
    } else {
      set.contracts[name] = {
        effect: contract.effect === 'write' ? 'write' : 'read',
        input: isObject(contract.input) ? contract.input : { type: 'object' },
        output: isObject(contract.output) ? contract.output : { type: 'object' },
        description: contract.description ? String(contract.description) : '',
      };
    }
  }
  for (let [name, entry] of Object.entries(isObject(descriptor.adapters) ? descriptor.adapters : {})) {
    let module = String(entry?.module ?? '');
    let file = shippedFile(dir, module);
    if (!ADAPTER_NAME_RE.test(name) || Object.hasOwn(ADAPTERS, name) || Object.hasOwn(set.adapters, name)) {
      set.problems.push(`${at}: adapter ${name} is invalid or shadows another adapter`);
    } else if (!file || !Object.hasOwn(digests, module)) {
      set.problems.push(`${at}: adapter ${name} names a module that is missing or has no sha256 in files`);
    } else {
      set.adapters[name] = {
        extension: descriptor.id,
        file,
        sha256: digests[module],
      };
    }
  }
}

/**
 * Read the descriptors a policy lists (synchronous: contracts are part of the policy).
 *
 * @param {unknown} paths
 * @returns {ExtensionSet}
 */
export function readExtensions(paths) {
  /** @type {ExtensionSet} */
  let set = {
    contracts: {},
    adapters: {},
    problems: [],
  };
  if (paths === undefined || paths === null) return set;
  if (!Array.isArray(paths)) {
    set.problems.push('capabilities.extensions: must be a list of descriptor paths');
    return set;
  }
  for (let item of paths) readDescriptor(String(item ?? ''), set);
  return set;
}

const loaded = new Map();

function adapterProblem(adapter) {
  if (!isObject(adapter) || typeof adapter.availability !== 'function') return 'exports no availability()';
  if (adapter.mode === 'inline' && typeof adapter.run === 'function') return null;
  if (adapter.mode === 'process' && typeof adapter.command === 'function') return null;
  return 'needs mode inline with run() or mode process with command()';
}

/**
 * The built-in adapters plus the policy's extension adapters. Each module is imported once per digest,
 * after its file was hashed again; one that fails is left out (its resources report adapter_unknown).
 *
 * @param {{extensions?: ExtensionSet}} policy
 * @returns {Promise<Record<string, import('./adapters/index.js').CapabilityAdapter>>}
 */
export async function adaptersFor(policy) {
  /** @type {Record<string, any>} */
  let adapters = {
    ...ADAPTERS,
  };
  for (let [name, ref] of Object.entries(policy.extensions?.adapters ?? {})) {
    let key = `${ref.file}#${ref.sha256}`;
    if (!loaded.has(key)) {
      loaded.set(key, (async () => {
        if (sha256File(ref.file) !== ref.sha256) throw new Error(`${name}: module changed after its descriptor was read`);
        let module = await import(`${pathToFileURL(ref.file).href}?sha256=${ref.sha256}`);
        let adapter = module.default ?? module.adapter;
        let problem = adapterProblem(adapter);
        if (problem) throw new Error(`${name}: ${problem}`);
        return adapter;
      })());
    }
    try {
      adapters[name] = await loaded.get(key);
    } catch (error) {
      loaded.delete(key);
      process.emitWarning(`capability extension adapter not loaded: ${error.message}`);
    }
  }
  return adapters;
}

/**
 * @param {{extensions?: ExtensionSet}} policy
 * @returns {string[]} built-in and extension adapter names
 */
export function adapterNamesOf(policy) {
  return [
    ...Object.keys(ADAPTERS),
    ...Object.keys(policy.extensions?.adapters ?? {}),
  ];
}

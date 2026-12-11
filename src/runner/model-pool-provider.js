// Model pool gateway as an OpenCode provider.
//
// The Agent Portal model-pool plugin writes `<settings dir>/model-pool/provider.json` from the local
// gateway's model list. It names the gateway URL, the env var that carries the tenant token, and the pool
// virtual models with their tool support and limits; it never contains a token. OpenCode reaches the pools
// as the custom provider `model-pool`, so `model-pool/pool/free` is the pool `free`. OpenCode owns the tool
// loop; the gateway routes each turn to a route that supports tool calling.

import fs from 'node:fs';
import path from 'node:path';

import { getPortalConfigPath } from '../runtime/paths.js';

export const MODEL_POOL_PROVIDER_ID = 'model-pool';
const TOKEN_ENV_PATTERN = /^[A-Z_][A-Z0-9_]*$/;

/**
 * @typedef {{ name: string, tool_call?: boolean, limit?: { context: number, output: number } }} ModelPoolModel
 * @typedef {{ baseURL: string, tokenEnv: string, models: Record<string, ModelPoolModel> }} ModelPoolDescriptor
 */

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function modelPoolDir(env = process.env) {
  return path.join(path.dirname(getPortalConfigPath(env)), 'model-pool');
}

/**
 * @param {string} model
 * @returns {boolean}
 */
export function isModelPoolModel(model) {
  return typeof model === 'string' && model.startsWith(`${MODEL_POOL_PROVIDER_ID}/`);
}

/**
 * Read the provider descriptor; null when the plugin has not written one or it is malformed.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {ModelPoolDescriptor|null}
 */
export function readModelPoolDescriptor(env = process.env) {
  let descriptor;
  try {
    descriptor = JSON.parse(fs.readFileSync(path.join(modelPoolDir(env), 'provider.json'), 'utf8'));
  } catch {
    return null;
  }
  let loopback = /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\//.test(String(descriptor?.baseURL ?? ''));
  if (!loopback || !TOKEN_ENV_PATTERN.test(String(descriptor.tokenEnv ?? ''))) return null;
  if (!descriptor.models || typeof descriptor.models !== 'object') return null;
  return descriptor;
}

/**
 * OpenCode models (`model-pool/<virtual model>`) the descriptor offers.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {Array<{ id: string, name: string, toolCall: boolean }>}
 */
export function modelPoolModels(env = process.env) {
  let descriptor = readModelPoolDescriptor(env);
  if (!descriptor) return [];
  return Object.entries(descriptor.models).map(([id, model]) => ({
    id: `${MODEL_POOL_PROVIDER_ID}/${id}`,
    name: typeof model?.name === 'string' ? model.name : id,
    toolCall: model?.tool_call === true,
  }));
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string[]}
 */
export function modelPoolModelIds(env = process.env) {
  return modelPoolModels(env).map((model) => model.id);
}

/**
 * The OpenCode `provider` entry. The key is an `{env:...}` reference that OpenCode resolves from the child
 * environment, so the config file never holds it.
 * @param {ModelPoolDescriptor} descriptor
 */
export function openCodeProviderEntry(descriptor) {
  return {
    npm: '@ai-sdk/openai-compatible',
    name: 'Model Pool',
    options: {
      baseURL: descriptor.baseURL,
      apiKey: `{env:${descriptor.tokenEnv}}`,
    },
    models: descriptor.models,
  };
}

/**
 * The tenant token for the child environment: the env var the descriptor names, else the plugin's token
 * file. Null when neither exists.
 * @param {ModelPoolDescriptor} descriptor
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string|null}
 */
export function readModelPoolToken(descriptor, env = process.env) {
  if (env[descriptor.tokenEnv]) return env[descriptor.tokenEnv];
  try {
    return fs.readFileSync(path.join(modelPoolDir(env), 'tenant-token'), 'utf8').trim() || null;
  } catch {
    return null;
  }
}

/**
 * Everything the OpenCode runner needs for a `model-pool/...` model, or an error to fail closed with.
 * @param {string} model
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{ provider: Record<string, object>, childEnv: Record<string, string>, error: null }|{ error: string }}
 */
export function prepareModelPoolRun(model, env = process.env) {
  let descriptor = readModelPoolDescriptor(env);
  if (!descriptor) {
    return { error: 'Model pool provider is not configured: enable the Agent Portal model-pool plugin.' };
  }
  let virtualModel = model.slice(MODEL_POOL_PROVIDER_ID.length + 1);
  if (!Object.hasOwn(descriptor.models, virtualModel)) {
    return { error: `Model pool has no model "${virtualModel}".` };
  }
  let token = readModelPoolToken(descriptor, env);
  if (!token) {
    return { error: `Model pool tenant token is missing (${descriptor.tokenEnv} or the plugin token file).` };
  }
  return {
    provider: {
      [MODEL_POOL_PROVIDER_ID]: openCodeProviderEntry(descriptor),
    },
    childEnv: {
      [descriptor.tokenEnv]: token,
    },
    error: null,
  };
}

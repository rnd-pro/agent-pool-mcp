/**
 * Adapter registry of capability resources. An adapter is either `inline` (runs in the invoking process:
 * mock, agent-native, local code, HTTP API) or `process` (a command run under an operation lease with its
 * own process group, timeout and cleanup). Each one can check its availability without a paid call.
 *
 * @module agent-pool/capabilities/adapters
 */
import { agentVisionAdapter } from './agent-vision.js';
import { browserCaptureAdapter } from './browser-capture.js';
import { codexImageCliAdapter } from './codex-image-cli.js';
import { mockAdapter } from './mock.js';
import { openrouterSpeechAdapter } from './openrouter-speech.js';
import { pngInspectAdapter } from './png-inspect.js';

/**
 * @typedef {object} AdapterContext
 * @property {string} invocationId
 * @property {string} capability
 * @property {Record<string, any>} input
 * @property {import('../policy.js').CapabilityResource} resource
 * @property {string} workDir the invocation's private directory; outputs are written here
 * @property {(ref: string) => string} artifactPath the stored file of an input artifact
 * @property {AbortSignal} signal cancel and execution timeout
 * @property {() => Promise<string>} credential the resource's credential, resolved by reference
 */

/**
 * @typedef {object} AdapterOutput
 * @property {Array<{path: string, mime?: string}>} files
 * @property {object} [result] small JSON facts (no input text, no credential)
 */

/**
 * @typedef {object} CapabilityAdapter
 * @property {'inline'|'process'} mode
 * @property {boolean} [externalCli] a process adapter that runs a real provider CLI (Sandbox in tests)
 * @property {(resource: import('../policy.js').CapabilityResource, options?: object) => import('../resolve.js').Availability|Promise<import('../resolve.js').Availability>} availability
 * @property {(ctx: AdapterContext) => Promise<AdapterOutput>} [run] inline adapters
 * @property {(ctx: AdapterContext) => {argv: string[], env?: NodeJS.ProcessEnv, outputs: Array<{path: string, mime?: string}>}} [command] process adapters
 */

/** @type {Readonly<Record<string, CapabilityAdapter>>} */
export const ADAPTERS = Object.freeze({
  mock: mockAdapter,
  'png-inspect': pngInspectAdapter,
  'agent-vision': agentVisionAdapter,
  'codex-image-cli': codexImageCliAdapter,
  'browser-capture': browserCaptureAdapter,
  'openrouter-speech': openrouterSpeechAdapter,
});

export const ADAPTER_NAMES = Object.freeze(Object.keys(ADAPTERS));

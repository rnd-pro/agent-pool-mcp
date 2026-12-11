/**
 * Provider allow-list shared by every spawn path (delegate, resource groups,
 * scheduler, pipelines). Anything outside it is rejected before a slot, board
 * node or child process exists. `mock` is the built-in no-spawn test runner.
 *
 * @module agent-pool/runner/provider-registry
 */

/** Provider id -> CLI binary it runs (null: nothing is spawned). */
export const PROVIDER_BINARIES = Object.freeze({
  codex: 'codex',
  antigravity: 'agy',
  opencode: 'opencode',
  claude: 'claude',
  kimi: 'kimi',
  mock: null,
});

export const VALID_PROVIDERS = new Set(Object.keys(PROVIDER_BINARIES));

export function isValidProvider(value) {
  return VALID_PROVIDERS.has(String(value));
}

/**
 * The binary a provider runs. Throws for an unknown provider, so a stored
 * schedule or pipeline step can never spawn an arbitrary command name.
 *
 * @param {string} provider
 * @returns {string}
 */
export function providerBinary(provider) {
  if (!isValidProvider(provider) || !PROVIDER_BINARIES[provider]) {
    throw new Error(`Unknown provider "${provider}". Allowed providers: ${[...VALID_PROVIDERS].filter((id) => PROVIDER_BINARIES[id]).join(', ')}`);
  }
  return PROVIDER_BINARIES[provider];
}

export function unknownProviderMessage(value, source = 'provider') {
  return `❌ Unknown provider "${value}" from ${source}. Allowed providers: ${[...VALID_PROVIDERS].join(', ')}. No task, slot or process was created.`;
}

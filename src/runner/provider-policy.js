/**
 * Enabled-provider policy: the one configuration of which agent providers may run on this
 * installation, and which one runs when a caller names none. Every launch path asks it before any
 * side effect (delegate, groups and their fallback profiles, consult_peer, schedules, pipeline steps,
 * host admission, and the Portal's direct adapters).
 *
 * Source, first match wins:
 *   1. AGENT_POOL_PROVIDERS: comma-separated enabled ids, the first is the default unless
 *      AGENT_POOL_DEFAULT_PROVIDER names another enabled one (tests, headless hosts);
 *   2. the Portal config (agent-portal.json): `agentPortal.providers = { enabled: [...], default }`;
 *   3. built in: Claude Code only.
 *
 * A provider that is not enabled is refused, never replaced: there is no fallback to it and no
 * silent substitution of an explicitly named one. The default is always an enabled provider (or
 * none when nothing is enabled). `mock` (no process, no model) is always permitted for tests.
 *
 * @module agent-pool/runner/provider-policy
 */

import { readPortalConfig } from '../runtime/paths.js';

export const BUILT_IN_PROVIDER_SETTINGS = Object.freeze({
  enabled: Object.freeze(['claude']),
  default: 'claude',
});

const ALWAYS_PERMITTED = new Set(['mock']);

/**
 * @typedef {object} ProviderSettings
 * @property {string[]} enabled
 * @property {string|null} default
 * @property {'env'|'portal-config'|'built-in'} source
 */

/**
 * @typedef {object} ProviderRefusal
 * @property {'provider_disabled'|'no_enabled_provider'} reason
 * @property {string|null} provider
 * @property {string} message
 * @property {string[]} enabled
 */

function idList(value) {
  let list = Array.isArray(value) ? value : String(value ?? '').split(',');
  return [...new Set(list.map(item => String(item ?? '').trim().toLowerCase()).filter(Boolean))];
}

function settingsFrom(enabled, preferredDefault, source) {
  let preferred = String(preferredDefault ?? '').trim().toLowerCase();
  return {
    enabled,
    default: enabled.includes(preferred) ? preferred : enabled[0] ?? null,
    source,
  };
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {ProviderSettings}
 */
export function readProviderSettings(env = process.env) {
  if (env.AGENT_POOL_PROVIDERS !== undefined) {
    return settingsFrom(idList(env.AGENT_POOL_PROVIDERS), env.AGENT_POOL_DEFAULT_PROVIDER, 'env');
  }
  return providerSettingsOf(readPortalConfig(env)?.agentPortal?.providers);
}

/**
 * The provider settings of an `agentPortal.providers` value (the saved one or an editor draft).
 *
 * @param {unknown} configured
 * @returns {ProviderSettings}
 */
export function providerSettingsOf(configured) {
  let value = /** @type {{enabled?: unknown, default?: unknown}|null} */ (configured && typeof configured === 'object' ? configured : null);
  if (value && Array.isArray(value.enabled)) {
    return settingsFrom(idList(value.enabled), value.default, 'portal-config');
  }
  return settingsFrom([...BUILT_IN_PROVIDER_SETTINGS.enabled], BUILT_IN_PROVIDER_SETTINGS.default, 'built-in');
}

/**
 * @param {string|null|undefined} provider
 * @param {ProviderSettings} [settings]
 * @returns {boolean}
 */
export function isProviderEnabled(provider, settings = readProviderSettings()) {
  let id = String(provider ?? '').trim().toLowerCase();
  return ALWAYS_PERMITTED.has(id) || settings.enabled.includes(id);
}

/**
 * @param {ProviderSettings} [settings]
 * @returns {string|null}
 */
export function defaultProvider(settings = readProviderSettings()) {
  return settings.default;
}

/**
 * The provider a run uses: the requested one when it is enabled, the configured default when none
 * is requested, else a refusal. Never substitutes a disabled request.
 *
 * @param {string|null|undefined} requested
 * @param {object} [options]
 * @param {string} [options.source] where the request came from, for the message
 * @param {ProviderSettings} [options.settings]
 * @returns {{ok: true, provider: string} | ({ok: false} & ProviderRefusal)}
 */
export function resolveProvider(requested, {
  source = 'provider',
  settings = readProviderSettings(),
} = {}) {
  let id = String(requested ?? '').trim().toLowerCase();
  if (!id) {
    if (settings.default) {
      return {
        ok: true,
        provider: settings.default,
      };
    }
    return {
      ok: false,
      ...providerRefusal('no_enabled_provider', null, source, settings),
    };
  }
  if (isProviderEnabled(id, settings)) {
    return {
      ok: true,
      provider: id,
    };
  }
  return {
    ok: false,
    ...providerRefusal('provider_disabled', id, source, settings),
  };
}

/**
 * @param {ProviderRefusal['reason']} reason
 * @param {string|null} provider
 * @param {string} source
 * @param {ProviderSettings} settings
 * @returns {ProviderRefusal}
 */
function providerRefusal(reason, provider, source, settings) {
  let enabled = settings.enabled.length ? settings.enabled.join(', ') : 'none';
  let message = reason === 'no_enabled_provider'
    ? `❌ No agent provider is enabled on this installation (${source}). Nothing was started.`
    : `❌ Provider "${provider}" from ${source} is disabled on this installation (enabled: ${enabled}). Nothing was started; disabled providers are never used as a fallback.`;
  return {
    reason,
    provider,
    message,
    enabled: [...settings.enabled],
  };
}

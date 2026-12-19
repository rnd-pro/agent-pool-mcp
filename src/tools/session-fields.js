// Tool arguments and results may contain CLI environment names or HTTP header names.
// Match singular credential fields while preserving token-usage counters such as stats.tokens.
const PRIVATE_FIELD = /(?:sessionid|sessionhandle|consultationgrant|authorization|cookie|password|passphrase|apikey|token|secret|credentials?|privatekey)$/i;

/**
 * @param {string} key Field name in a provider response or stored history.
 * @returns {boolean} Whether to omit the field from a public projection.
 */
export function privateSessionField(key) {
  return PRIVATE_FIELD.test(key.replace(/[-_]/g, ''));
}

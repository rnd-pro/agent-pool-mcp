/**
 * A portable secret store for capability credentials. Policy and records hold references only
 * (`keychain:<item>`, `file:<name>`, `env:<NAME>`), one per media provider; the value is resolved at
 * dispatch, handed to the adapter and never written to a config, record, manifest or log.
 *
 * Backends:
 * - `keychain`: the macOS login Keychain (generic password item, service = item name), read with
 *   /usr/bin/security only when a dispatch needs it;
 * - `file`: a JSON file of name -> value (AGENT_POOL_SECRET_FILE), for other hosts and isolated tests;
 * - `env`: an environment variable.
 * AGENT_POOL_SECRET_STORE=file:<path> routes every reference through that file; `none` refuses every
 * lookup. In an isolated run (tests, the isolation modes) the shared Keychain guard refuses the Keychain
 * backend before `security` starts (isolation/keychain-guard.js).
 *
 * @module agent-pool/capabilities/secret-store
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { assertKeychainAllowed, keychainDenied } from '../isolation/keychain-guard.js';

export const SECRET_STORES = Object.freeze([
  'keychain',
  'file',
  'env',
]);

const SECRET_REF_RE = /^(keychain|file|env):([A-Za-z0-9._-]{1,128})$/;
const SECURITY_BIN = '/usr/bin/security';

/**
 * @param {unknown} ref
 * @returns {boolean}
 */
export function isSecretRef(ref) {
  return typeof ref === 'string' && SECRET_REF_RE.test(ref);
}

/**
 * @param {string} ref
 * @returns {{store: string, name: string}}
 */
export function parseSecretRef(ref) {
  let match = String(ref ?? '').match(SECRET_REF_RE);
  if (!match) throw new Error('Not a secret reference (expected keychain:, file: or env: and a name).');
  return {
    store: match[1],
    name: match[2],
  };
}

/**
 * Which backend a process would use, without reading any secret (for preflight checks and views).
 *
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{mode: 'default'|'file'|'none', keychainReachable: boolean, file: string|null}}
 */
export function describeSecretStore(env = process.env) {
  let setting = String(env.AGENT_POOL_SECRET_STORE ?? '').trim();
  if (setting === 'none') {
    return {
      mode: 'none',
      keychainReachable: false,
      file: null,
    };
  }
  if (setting.startsWith('file:')) {
    return {
      mode: 'file',
      keychainReachable: false,
      file: path.resolve(setting.slice('file:'.length)),
    };
  }
  return {
    mode: 'default',
    keychainReachable: !keychainDenied(env) && process.platform === 'darwin',
    file: env.AGENT_POOL_SECRET_FILE ? path.resolve(env.AGENT_POOL_SECRET_FILE) : null,
  };
}

function readFileSecret(file, name) {
  if (!file) throw new Error('No secret file is configured (AGENT_POOL_SECRET_FILE).');
  let values = JSON.parse(fs.readFileSync(file, 'utf8'));
  let value = values?.[name];
  if (typeof value !== 'string' || !value) throw new Error(`The secret file has no value for "${name}".`);
  return value;
}

function readKeychainSecret(name) {
  return new Promise((resolve, reject) => {
    execFile(SECURITY_BIN, [
      'find-generic-password',
      '-s',
      name,
      '-w',
    ], {
      timeout: 10_000,
    }, (error, stdout) => {
      if (error) reject(new Error(`The Keychain item "${name}" is not readable.`));
      else resolve(String(stdout).trim());
    });
  });
}

/**
 * @typedef {object} SecretStore
 * @property {(ref: string) => Promise<string>} resolve the value for one dispatch
 * @property {ReturnType<typeof describeSecretStore>} description
 */

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {SecretStore}
 */
export function secretStoreFromEnv(env = process.env) {
  let description = describeSecretStore(env);
  return {
    description,
    async resolve(ref) {
      let { store, name } = parseSecretRef(ref);
      if (description.mode === 'none') throw new Error('Secret lookups are switched off (AGENT_POOL_SECRET_STORE=none).');
      if (description.mode === 'file') return readFileSecret(description.file, name);
      if (store === 'env') {
        let value = env[name];
        if (!value) throw new Error(`The environment variable ${name} is not set.`);
        return value;
      }
      if (store === 'file') return readFileSecret(description.file, name);
      assertKeychainAllowed(`capability secret ${store}:${name}`, env);
      if (!description.keychainReachable) throw new Error('The Keychain is not used here (not macOS).');
      return readKeychainSecret(name);
    },
  };
}

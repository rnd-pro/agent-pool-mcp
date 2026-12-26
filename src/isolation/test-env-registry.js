/**
 * Registry of isolated test environments: who created each one (owner, run identity), its paths and the
 * processes and operation leases that use it. Cleanup removes only verified disposable fixtures after the
 * last consumer is gone, also after a cancelled or killed run (the next sweep finds a dead owner), and
 * preserves everything shared, external or uncertain, recording why for review.
 *
 * Reuses the Agent Pool primitives: the slot ledger's cross-process lock and durable file for the registry
 * (slot-ledger.js, slot-ledger-sync.js), process start identities (operations/process-identity.js; a PID alone never proves a
 * consumer is alive or gone) and operation leases (operations/operation-ledger.js; a consumer may be a
 * lease that is still active).
 *
 * @module agent-pool/isolation/test-env-registry
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { identityLost } from '../operations/lease-reconcile.js';
import { ACTIVE_STATES } from '../operations/lease-scheduler.js';
import { readLedgerFile } from '../operations/operation-records.js';
import { identityOf, identityState, processExists, readProcessTable } from '../operations/process-identity.js';
import { readStateJson } from './state-file.js';
import { SlotLedger } from '../runner/slot-ledger.js';
import { transactionSync } from '../runner/slot-ledger-sync.js';
import { ISOLATION_ENV, canonicalPath, isInside, protectedHit, validateIsolationRoot } from './path-guard.js';

export const ROOT_MARKER = '.test-isolation.json';

/**
 * @typedef {object} Consumer
 * @property {import('../operations/process-identity.js').ProcessIdentity} [identity]
 * @property {number} [localPid] process-owned fixture, released by its creator without a host scan
 * @property {string} [leaseId] an operation lease (operation-ledger.js) that uses the environment
 * @property {string} [leaseDir] the ledger directory of that lease
 * @property {number} [attachedAt] set by the registry
 */

/**
 * @typedef {object} EnvironmentPath
 * @property {string} path
 * @property {'disposable'|'shared'|'external'} kind only `disposable` paths inside the root are ever removed
 */

/**
 * The default registry folder: per account, in the system temp folder (never a real profile).
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function defaultRegistryDir(env = process.env) {
  if (env[ISOLATION_ENV.registry]) return path.resolve(env[ISOLATION_ENV.registry]);
  let uid = typeof process.getuid === 'function' ? process.getuid() : 'user';
  return path.join(os.tmpdir(), `test-isolation-registry-${uid}`);
}

/**
 * @param {import('../operations/process-identity.js').ProcessTable} table
 * @param {number} [pid]
 * @returns {import('../operations/process-identity.js').ProcessIdentity|null}
 */
export function identityFromTable(table, pid = process.pid) {
  let row = table.rows.get(pid);
  return row ? identityOf(row) : null;
}

export class TestEnvironmentRegistry {
  /**
   * @param {object} options
   * @param {string[]} options.profiles real-profile folders (path-guard.js); nothing inside is ever removed
   * @param {string} [options.dir]
   * @param {() => import('../operations/process-identity.js').ProcessTable} [options.readTable]
   * @param {string} [options.host]
   */
  constructor({ profiles, dir = defaultRegistryDir(), readTable = () => readProcessTable(), host = os.hostname() }) {
    this.profiles = profiles;
    this.dir = dir;
    this.ledger = new SlotLedger({ dir });
    this._readTable = readTable;
    this.host = host;
  }

  /**
   * Register a fresh environment. The root must be a valid isolation root (path-guard.js); a marker file in
   * it binds the folder to this entry, so cleanup can verify it created what it removes.
   * @param {object} options
   * @param {string} options.owner who runs it (a suite or tool name, no personal data)
   * @param {string} options.runId
   * @param {string} options.root
   * @param {EnvironmentPath[]} [options.paths] further paths; the root itself is disposable
   * @param {Consumer} [options.consumer] the first consumer; defaults to this process
   * @returns {Promise<{id: string, root: string}>}
   */
  async register({ owner, runId, root, paths = [], consumer }) {
    let realRoot = validateIsolationRoot(root, this.profiles);
    let id = `env-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
    let first = consumer ?? { identity: identityFromTable(this._readTable()) };
    fs.writeFileSync(path.join(realRoot, ROOT_MARKER), JSON.stringify({
      id,
      owner,
      runId,
      createdAt: new Date().toISOString(),
    }), {
      mode: 0o600,
      flag: 'wx',
    });
    await this.ledger.transaction((data) => {
      data.testEnvironments ??= {};
      data.testEnvironments[id] = {
        id,
        owner,
        runId,
        host: this.host,
        root: realRoot,
        paths: [{ path: realRoot, kind: 'disposable' }, ...paths],
        consumers: [{ ...first, attachedAt: Date.now() }],
        state: 'active',
        createdAt: Date.now(),
      };
    });
    return {
      id,
      root: realRoot,
    };
  }

  /**
   * @param {string} id
   * @param {Consumer} consumer
   * @returns {Promise<boolean>} false when the environment is not registered (or no longer active)
   */
  async attach(id, consumer) {
    return this.ledger.transaction((data) => {
      let entry = data.testEnvironments?.[id];
      if (!entry || entry.state !== 'active') return false;
      entry.consumers.push({ ...consumer, attachedAt: Date.now() });
      return true;
    });
  }

  /** @returns {Record<string, any>} */
  list() {
    let ledger = readStateJson(path.join(this.dir, 'slots.json'), {
      empty: () => ({}),
      valid: value => value !== null && typeof value === 'object' && !Array.isArray(value),
      label: 'test environment registry',
    });
    return ledger.testEnvironments ?? {};
  }

  /**
   * Is a consumer still using the environment? `uncertain` when neither its process nor its lease can be
   * confirmed either way: also when it came after the table was read, before the ledger lock.
   * @param {Consumer} consumer
   * @param {import('../operations/process-identity.js').ProcessTable} table
   * @returns {'live'|'gone'|'uncertain'}
   */
  consumerState(consumer, table) {
    if (consumer.leaseId) {
      let lease = consumer.leaseDir ? readLedgerFile(consumer.leaseDir).operations?.[consumer.leaseId] : null;
      if (lease && ACTIVE_STATES.includes(lease.state)) return 'live';
      if (!consumer.leaseDir) return 'uncertain';
    }
    if (consumer.localPid !== undefined) {
      // No birth identity. Even PID reuse must keep this fixture until a later sweep proves absence.
      let pid = consumer.localPid;
      if (!Number.isSafeInteger(pid) || pid <= 0 || !consumer.attachedAt || consumer.attachedAt >= table.readAt) return 'uncertain';
      return table.rows.has(pid) || processExists(pid) ? 'uncertain' : 'gone';
    }
    if (!consumer.identity) return consumer.leaseId ? 'gone' : 'uncertain';
    if (identityLost(consumer.identity, consumer.attachedAt ?? 0, { table, pidExists: processExists })) return 'gone';
    return identityState(consumer.identity, table) === 'alive' ? 'live' : 'uncertain';
  }

  /**
   * Release only our own fixture. Leave other holders for normal lease and identity reconciliation.
   * Keep the last holder during cleanup so concurrent sweeps also preserve the in-flight root.
   * @param {string} id
   * @param {string} root
   * @returns {ReturnType<TestEnvironmentRegistry['_cleanSync']>|null}
   */
  releaseOwnedSync(id, root) {
    let entry = transactionSync(this.ledger, data => {
      let current = data.testEnvironments?.[id];
      if (current?.state !== 'active' || current.host !== this.host || current.root !== root) return null;
      let index = current.consumers.findIndex(holder => holder.localPid === process.pid && !holder.leaseId && !holder.identity);
      if (index < 0) return null;
      if (current.consumers.length > 1) {
        current.consumers.splice(index, 1);
        return null;
      }
      current.state = 'cleaning';
      current.cleaningAt = Date.now();
      return structuredClone(current);
    });
    return entry ? this._cleanSync(entry) : null;
  }

  /**
   * Remove this process (or the given PID) from an environment's consumers and clean it when it was the
   * last one. Synchronous, for exit handlers.
   * @param {string} id
   * @param {number} [pid]
   * @returns {ReturnType<TestEnvironmentRegistry['_cleanSync']>|null}
   */
  releaseSync(id, pid = process.pid) {
    let table = this._readTable();
    let entry = transactionSync(this.ledger, (data) => {
      let current = data.testEnvironments?.[id];
      if (!current) return null;
      current.consumers = current.consumers.filter(consumer => consumer.identity?.pid !== pid);
      if (current.state !== 'active' || current.consumers.some(consumer => this.consumerState(consumer, table) !== 'gone')) return null;
      current.state = 'cleaning';
      current.cleaner = identityFromTable(table);
      current.cleaningAt = Date.now();
      return structuredClone(current);
    });
    return entry ? this._cleanSync(entry) : null;
  }

  /**
   * Clean every environment of this host whose consumers are all gone (dead owners after a cancellation,
   * crash or restart). In-use and uncertain environments are kept.
   * @param {{dryRun?: boolean}} [options]
   * @returns {Promise<{cleaned: object[], kept: {id: string, reason: string}[]}>}
   */
  async sweep({ dryRun = false } = {}) {
    let table = this._readTable();
    let kept = [];
    let selected = await this.ledger.transaction((data) => {
      let chosen = [];
      for (let entry of Object.values(data.testEnvironments ?? {})) {
        if (entry.host !== this.host) {
          kept.push({ id: entry.id, reason: 'other-host' });
          continue;
        }
        if (entry.state === 'preserved') {
          kept.push({ id: entry.id, reason: 'preserved-for-review' });
          continue;
        }
        if (entry.state === 'cleaning' && entry.cleaner
          && this.consumerState({ identity: entry.cleaner, attachedAt: entry.cleaningAt }, table) !== 'gone') {
          kept.push({ id: entry.id, reason: 'being-cleaned' });
          continue;
        }
        let states = entry.consumers.map(consumer => this.consumerState(consumer, table));
        if (states.includes('live')) {
          kept.push({ id: entry.id, reason: 'in-use' });
          continue;
        }
        if (states.includes('uncertain')) {
          kept.push({ id: entry.id, reason: 'uncertain-consumer' });
          continue;
        }
        if (dryRun) {
          kept.push({ id: entry.id, reason: 'would-clean' });
          continue;
        }
        entry.state = 'cleaning';
        entry.cleaner = identityFromTable(table);
        entry.cleaningAt = Date.now();
        chosen.push(structuredClone(entry));
      }
      return chosen;
    });
    return {
      cleaned: selected.map(entry => this._cleanSync(entry)),
      kept,
    };
  }

  /**
   * Is this path a disposable fixture of the entry that may be removed now?
   * @param {Record<string, any>} entry
   * @param {EnvironmentPath} item
   * @returns {string|null} the reason to preserve it, or null
   */
  _preserveReason(entry, item) {
    if (item.kind !== 'disposable') return item.kind;
    let real = canonicalPath(item.path);
    if (protectedHit(item.path, this.profiles)) return 'real-profile';
    if (!isInside(real, entry.root) || !isInside(path.resolve(item.path), entry.root)) return 'outside-root';
    try {
      if (fs.lstatSync(entry.root).isSymbolicLink()) return 'root-is-symlink';
      validateIsolationRoot(entry.root, this.profiles);
      let marker = JSON.parse(fs.readFileSync(path.join(entry.root, ROOT_MARKER), 'utf8'));
      if (marker.id !== entry.id) return 'marker-mismatch';
    } catch (error) {
      return error.code === 'ENOENT' ? 'marker-missing' : `unverified: ${error.code ?? error.message}`;
    }
    return null;
  }

  /**
   * Remove an entry's verified disposable paths (the root last) and drop the entry; anything unverified
   * keeps the entry as `preserved` with the reasons.
   * @param {Record<string, any>} entry
   * @returns {{id: string, removed: string[], preserved: {path: string, reason: string}[]}}
   */
  _cleanSync(entry) {
    let removed = [];
    let preserved = [];
    let rootGone = !fs.existsSync(entry.root);
    let ordered = [...entry.paths].sort((a, b) => b.path.length - a.path.length);
    for (let item of ordered) {
      if (!fs.existsSync(item.path)) continue;
      let reason = rootGone ? 'marker-missing' : this._preserveReason(entry, item);
      if (reason) {
        preserved.push({ path: item.path, reason });
        continue;
      }
      if (item.path === entry.root && preserved.some(kept => isInside(path.resolve(kept.path), entry.root))) {
        preserved.push({ path: item.path, reason: 'holds-preserved-paths' });
        continue;
      }
      fs.rmSync(item.path, {
        recursive: true,
        force: true,
      });
      removed.push(item.path);
    }
    transactionSync(this.ledger, (data) => {
      let current = data.testEnvironments?.[entry.id];
      if (!current) return;
      if (preserved.some(item => !['shared', 'external'].includes(item.reason))) {
        current.state = 'preserved';
        current.preserved = preserved;
        delete current.cleaner;
        delete current.cleaningAt;
      } else {
        delete data.testEnvironments[entry.id];
      }
    });
    return {
      id: entry.id,
      removed,
      preserved,
    };
  }
}

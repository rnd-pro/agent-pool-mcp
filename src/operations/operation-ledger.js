/**
 * Operation leases in the Agent Pool slot ledger: the same file and the same cross-process lock as agent
 * slots (slot-ledger.js), so one host has one admission authority for agents and their operations.
 *
 * - A request is a durable waiter (`ledger.operations[leaseId]`, state `waiting`) keyed by an idempotency
 *   key; a repeated request with the same key gets the existing lease, adopts it when its holder is gone,
 *   or gets the recorded result of a finished one (no duplicate execution).
 * - Every transaction sweeps, then grants (lease-scheduler.js) with the caller's current host signals, so
 *   a release by any process admits the next waiters at once; a wake file tells waiting processes to look.
 * - The holder (the `agent-pool op run` process) heartbeats. A lease whose holder is gone (PID, start time
 *   and name, never the PID alone) or missed three heartbeats is released, unless its process tree still
 *   runs: then it is `orphaned` and keeps its resources until that tree ends.
 * - On release a bounded, sanitized history entry is written: times, exit reason, peak usage, sampling gaps;
 *   never a command line, an argument or an environment value.
 *
 * @module agent-pool/operations/operation-ledger
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { getSlotLedger } from '../runner/slot-ledger.js';
import { hostSignalReader } from './host-signals.js';
import { planGrants, ACTIVE_STATES } from './lease-scheduler.js';
import { readHostResourcesPolicy } from './profiles.js';
import { identityState, processExists, readProcessTable, START_TOLERANCE_MS } from './process-identity.js';
import { appendHistory, historyEntry, keyHash, portList, publicLease, readHistory, readLedgerFile, sanitizeLabel } from './operation-records.js';

export { HISTORY_FILE, keyHash, publicLease, sanitizeLabel } from './operation-records.js';

export const WAKE_FILE = 'operations.wake';
/** Missed heartbeats after which a lease expires. */
export const HEARTBEAT_EXPIRY_PERIODS = 3;
/** A waiter whose holder is gone stays this long for a request with the same key to adopt it. */
export const ADOPTION_WINDOW_MS = 10 * 60_000;
/** A finished request with an explicit key returns its recorded result for this long. */
export const DEDUPE_WINDOW_MS = 10 * 60_000;
const CACHE_MS = 2000;

/**
 * Leases and history of one ledger directory, with the host signals and policy every decision uses.
 */
export class OperationLedger {
  /**
   * @param {object} [options]
   * @param {import('../runner/slot-ledger.js').SlotLedger} [options.ledger]
   * @param {() => import('./host-signals.js').HostSignals} [options.readSignals]
   * @param {() => import('./process-identity.js').ProcessTable} [options.readTable]
   * @param {() => import('./profiles.js').HostResourcesPolicy} [options.readPolicy]
   * @param {(pid: number) => boolean} [options.pidExists] a confirmation that a PID missing from the table is gone
   * @param {() => number} [options.now]
   * @param {string} [options.host]
   */
  constructor({
    ledger = getSlotLedger(),
    readSignals,
    readTable = () => readProcessTable(),
    readPolicy = () => readHostResourcesPolicy(),
    pidExists = processExists,
    now = Date.now,
    host = os.hostname(),
  } = {}) {
    this.ledger = ledger;
    this.dir = ledger.dir;
    this._readSignals = readSignals ?? hostSignalReader(ledger.dir);
    this._readTable = readTable;
    this._readPolicy = readPolicy;
    this._pidExists = pidExists;
    this._now = now;
    this.host = host;
    this._signalsCache = null;
    this._policyCache = null;
  }

  /** @returns {import('./profiles.js').HostResourcesPolicy} */
  policy() {
    let now = this._now();
    if (!this._policyCache || now - this._policyCache.at > CACHE_MS) this._policyCache = { at: now, value: this._readPolicy() };
    return this._policyCache.value;
  }

  /** @returns {import('./host-signals.js').HostSignals} */
  signals() {
    let now = this._now();
    if (!this._signalsCache || now - this._signalsCache.at > CACHE_MS) this._signalsCache = { at: now, value: this._readSignals() };
    return this._signalsCache.value;
  }

  /** Drop the cached signals and policy (tests that change injected metrics). */
  invalidate() {
    this._signalsCache = null;
    this._policyCache = null;
  }

  /**
   * One locked step: sweep, run `fn`, grant what fits, persist, wake waiters.
   * @template T
   * @param {(operations: Record<string, object>, context: {now: number, policy: object, table: object, history: object[]}) => T} fn
   * @returns {Promise<{value: T, grants: string[], released: object[]}>}
   */
  async transact(fn) {
    let signals = this.signals();
    let policy = this.policy();
    let table = this._readTable();
    let outcome = await this.ledger.transaction((data) => {
      let now = this._now();
      data.operations ??= {};
      let operations = data.operations;
      let history = [];
      let released = this._sweep(operations, table, policy, now, history);
      let value = fn(operations, {
        now,
        policy,
        table,
        history,
      });
      let plan = planGrants(Object.values(operations), signals, policy, now);
      for (let { leaseId, lane } of plan.grants) {
        let lease = operations[leaseId];
        lease.state = 'granted';
        lease.lane = lane;
        lease.grantedAt = now;
        lease.heartbeatAt = Math.max(lease.heartbeatAt ?? 0, now);
        lease.wait = null;
      }
      for (let [leaseId, wait] of Object.entries(plan.waits)) {
        let lease = operations[leaseId];
        lease.wait = {
          ...wait,
          updatedAt: now,
        };
        let code = wait.reason === 'metric_unknown' ? `metric_unknown:${wait.dimension}` : wait.reason;
        if (!(lease.waitReasons ?? []).includes(code)) lease.waitReasons = [...(lease.waitReasons ?? []), code].slice(-8);
      }
      if (history.length) appendHistory(this.dir, history, policy.historyLimit);
      return {
        value,
        grants: plan.grants.map(item => item.leaseId),
        released: [...released, ...history],
      };
    });
    if (outcome.grants.length || outcome.released.length) this.wake();
    return outcome;
  }

  /** Tell waiting processes that leases changed. */
  wake() {
    try {
      fs.writeFileSync(path.join(this.dir, WAKE_FILE), String(this._now()));
    } catch {
      // the re-check still finds the change
    }
  }

  _holderLost(lease, table, policy, now) {
    let expired = now - (lease.heartbeatAt ?? lease.requestedAt) > policy.heartbeatMs * HEARTBEAT_EXPIRY_PERIODS;
    if (expired) return 'heartbeat expired';
    if (lease.host && lease.host !== this.host) return null;
    return this._identityLost(lease.holder, lease.updatedAt ?? lease.requestedAt, table);
  }

  // A record written after the table was read cannot be judged by it.
  _identityLost(holder, writtenAt, table) {
    if (writtenAt >= table.readAt) return null;
    let state = identityState(holder, table);
    if (state === 'reused') return 'holder PID reused by another process';
    if (state === 'gone' && !this._pidExists(holder.pid)) return 'holder process gone';
    return null;
  }

  _treeAlive(lease, table) {
    let tree = lease.process;
    if (!tree) return false;
    if (identityState(tree.identity, table) === 'alive') return true;
    let earliest = tree.startedAt - START_TOLERANCE_MS;
    for (let row of table.rows.values()) {
      if (row.pgid === tree.pgid && row.startedAt >= earliest) return true;
    }
    return (tree.descendants ?? []).some(identity => identityState(identity, table) === 'alive');
  }

  _sweep(operations, table, policy, now, history) {
    let changed = [];
    for (let lease of Object.values(operations)) {
      if (lease.state === 'waiting') {
        if (lease.holderLost) {
          if (now - lease.holderLost.at > ADOPTION_WINDOW_MS) {
            delete operations[lease.leaseId];
            history.push(historyEntry(lease, { exitReason: 'abandoned_waiting' }, now));
          }
          continue;
        }
        let lost = this._holderLost(lease, table, policy, now);
        if (lost) {
          lease.holderLost = {
            at: now,
            reason: lost,
          };
          changed.push(lease);
        }
        continue;
      }
      if (lease.state === 'orphaned') {
        if (!this._treeAlive(lease, table)) {
          delete operations[lease.leaseId];
          history.push(historyEntry(lease, { exitReason: 'orphan_ended' }, now));
        }
        continue;
      }
      if (!ACTIVE_STATES.includes(lease.state)) continue;
      if (lease.consumers?.length) {
        lease.consumers = lease.consumers.filter(consumer => !this._identityLost(consumer.holder, consumer.updatedAt, table));
      }
      let lost = this._holderLost(lease, table, policy, now);
      if (!lost) continue;
      if (this._treeAlive(lease, table)) {
        lease.state = 'orphaned';
        lease.holderLost = {
          at: now,
          reason: lost,
        };
        changed.push(lease);
        continue;
      }
      delete operations[lease.leaseId];
      history.push(historyEntry(lease, {
        exitReason: lease.state === 'granted' ? 'abandoned_granted' : 'holder_lost',
      }, now));
    }
    return changed;
  }

  /**
   * Ask for a lease. Idempotent on `key`.
   *
   * @param {object} request
   * @param {string} request.key idempotency key (explicit, or a fresh one per call)
   * @param {boolean} [request.explicitKey] the caller named the key: a recent result is reused
   * @param {string} request.profile
   * @param {import('./profiles.js').ResourceVector} request.vector
   * @param {boolean} request.light
   * @param {{pid: number, startedAt: number, name: string, token?: string}} request.holder identity and a per-request token
   * @param {string|null} [request.project]
   * @param {string|null} [request.taskId]
   * @param {string|null} [request.agentId]
   * @param {string|null} [request.runId]
   * @param {string|null} [request.label]
   * @param {string|null} [request.command] program basename
   * @param {number} [request.priority]
   * @param {boolean} [request.nested]
   * @param {number[]} [request.ports]
   * @param {string|null} [request.share] share key of a service other tasks attach to
   * @param {'task'|'manual'} [request.lifetime]
   * @param {number|null} [request.idleTimeoutMs]
   * @param {import('../isolation/isolation-modes.js').IsolationDecision|null} [request.isolation] required and effective mode
   * @returns {Promise<{lease: object|null, duplicate: object|null, adopted: boolean}>}
   */
  async request(request) {
    let hash = keyHash(request.key);
    if (request.explicitKey) {
      let recent = this.history().reverse().find(entry => entry.keyHash === hash && entry.explicitKey
        && this._now() - entry.endedAt <= DEDUPE_WINDOW_MS && ['success', 'failed'].includes(entry.exitReason));
      if (recent) {
        return {
          lease: null,
          duplicate: {
            finished: recent,
          },
          adopted: false,
        };
      }
    }
    let { value } = await this.transact((operations, { now }) => {
      let shared = request.share ? Object.values(operations).find(lease => lease.share === request.share) : null;
      if (shared) {
        return {
          lease: null,
          duplicate: {
            active: publicLease(shared),
            shared: true,
          },
          adopted: false,
        };
      }
      let existing = Object.values(operations).find(lease => lease.keyHash === hash);
      if (existing && !(existing.state === 'waiting' && existing.holderLost)) {
        let sameHolder = existing.holder?.pid === request.holder.pid && existing.holder?.startedAt === request.holder.startedAt
          && existing.holder?.token === request.holder.token;
        if (!sameHolder) {
          return {
            lease: null,
            duplicate: {
              active: publicLease(existing),
            },
            adopted: false,
          };
        }
        return {
          leaseId: existing.leaseId,
          duplicate: null,
          adopted: false,
        };
      }
      if (existing) {
        existing.holder = request.holder;
        existing.holderLost = null;
        existing.heartbeatAt = now;
        existing.updatedAt = now;
        return {
          leaseId: existing.leaseId,
          duplicate: null,
          adopted: true,
        };
      }
      let leaseId = `op-${now.toString(36)}-${crypto.randomBytes(3).toString('hex')}`;
      operations[leaseId] = {
        leaseId,
        keyHash: hash,
        explicitKey: Boolean(request.explicitKey),
        profile: request.profile,
        vector: request.vector,
        light: Boolean(request.light),
        lane: null,
        state: 'waiting',
        project: request.project ?? null,
        taskId: request.taskId ?? null,
        agentId: request.agentId ?? null,
        runId: request.runId ?? null,
        label: sanitizeLabel(request.label),
        command: sanitizeLabel(request.command),
        priority: Number.isFinite(request.priority) ? request.priority : 1,
        nested: Boolean(request.nested),
        host: this.host,
        holder: request.holder,
        holderLost: null,
        process: null,
        ports: portList(request.ports),
        share: sanitizeLabel(request.share),
        lifetime: request.lifetime === 'manual' ? 'manual' : 'task',
        idleTimeoutMs: Number.isFinite(request.idleTimeoutMs) && request.idleTimeoutMs > 0 ? request.idleTimeoutMs : null,
        consumers: [],
        requestedAt: now,
        heartbeatAt: now,
        updatedAt: now,
        wait: null,
        waitReasons: [],
        cancelRequestedAt: null,
        isolation: request.isolation ?? null,
      };
      return {
        leaseId,
        duplicate: null,
        adopted: false,
      };
    });
    if (value.duplicate) return value;
    return {
      lease: await this.get(value.leaseId),
      duplicate: null,
      adopted: value.adopted,
    };
  }

  /**
   * Heartbeat and re-decide; returns the lease as it is now (null when it is gone).
   * @param {string} leaseId
   * @param {{usage?: object, descendants?: object[]}} [update]
   * @returns {Promise<object|null>}
   */
  async heartbeat(leaseId, update = {}) {
    let { value } = await this.transact((operations, { now }) => {
      let lease = operations[leaseId];
      if (!lease) return null;
      lease.heartbeatAt = now;
      lease.updatedAt = now;
      // A holder that missed heartbeats but is alive takes its tree back.
      if (lease.state === 'orphaned' && lease.process) {
        lease.state = lease.exitedAt ? 'cleanup' : 'running';
        lease.holderLost = null;
      }
      if (update.usage) lease.usage = update.usage;
      if (update.descendants && lease.process) lease.process.descendants = update.descendants;
      return true;
    });
    // Read after the step: its grants are applied after `fn`.
    return value ? this.get(leaseId) : null;
  }

  /**
   * The holder started the granted operation's process tree.
   * @param {string} leaseId
   * @param {{rootPid: number, pgid: number, startedAt: number, name: string, identity: object}} tree
   * @returns {Promise<object|null>}
   */
  async markRunning(leaseId, tree) {
    let { value } = await this.transact((operations, { now }) => {
      let lease = operations[leaseId];
      if (!lease) return null;
      lease.state = 'running';
      lease.startedAt = now;
      lease.process = {
        ...tree,
        descendants: [],
      };
      lease.heartbeatAt = now;
      lease.updatedAt = now;
      return structuredClone(lease);
    });
    return value;
  }

  /**
   * The root process exited; cleanup of what is left of the tree starts.
   * @param {string} leaseId
   * @returns {Promise<void>}
   */
  async markCleanup(leaseId) {
    await this.transact((operations, { now }) => {
      let lease = operations[leaseId];
      if (!lease) return;
      lease.state = 'cleanup';
      lease.exitedAt = now;
      lease.heartbeatAt = now;
      lease.updatedAt = now;
    });
  }

  /**
   * Release a lease and record its history entry.
   * @param {string} leaseId
   * @param {{exitReason: string, exitCode?: number|null, signal?: string|null, exitedAt?: number|null, cleanedAt?: number|null, usage?: object|null, cleanup?: object|null}} result
   * @returns {Promise<object|null>} the history entry
   */
  async release(leaseId, result) {
    let { value } = await this.transact((operations, { now, history }) => {
      let lease = operations[leaseId];
      if (!lease) return null;
      delete operations[leaseId];
      let entry = historyEntry(lease, result, now);
      history.push(entry);
      return entry;
    });
    return value;
  }

  /**
   * Ask for a cancel: a waiting lease leaves the queue at once; a running one is stopped by its holder.
   * @param {string} leaseIdOrKeyHash
   * @param {string} [reason]
   * @returns {Promise<{found: boolean, state?: string, lease?: object}>}
   */
  async cancel(leaseIdOrKeyHash, reason = 'cancelled') {
    let { value } = await this.transact((operations, { now, history }) => {
      let lease = operations[leaseIdOrKeyHash]
        ?? Object.values(operations).find(item => item.keyHash === leaseIdOrKeyHash);
      if (!lease) {
        return {
          found: false,
        };
      }
      lease.cancelRequestedAt ??= now;
      lease.cancelReason = sanitizeLabel(reason);
      lease.updatedAt = now;
      if (lease.state === 'waiting' && lease.holderLost) {
        delete operations[lease.leaseId];
        history.push(historyEntry(lease, { exitReason: 'cancelled_waiting' }, now));
      }
      return {
        found: true,
        state: lease.state,
        lease: structuredClone(lease),
      };
    });
    if (value.found) this.wake();
    return value;
  }

  /**
   * The lease as stored (lock-free read).
   * @param {string} leaseId
   * @returns {Promise<object|null>}
   */
  async get(leaseId) {
    return this.read().operations[leaseId] ?? null;
  }

  /** @returns {ReturnType<typeof readLedgerFile>} lock-free read for views */
  read() {
    return readLedgerFile(this.dir);
  }

  /** @returns {object[]} oldest first */
  history() {
    return readHistory(this.dir);
  }
}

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

import { continueCapacityWait, endCapacityWait, guardRecord, signalReadings } from '../runner/capacity-wait.js';
import { getSlotLedger } from '../runner/slot-ledger.js';
import { hostSignalReader } from './host-signals.js';
import { leaseWithin, nestedDecision, parentLease, settleReservation } from './nested-lease.js';
import { planGrants } from './lease-scheduler.js';
import { readHostResourcesPolicy } from './profiles.js';
import { processExists, readProcessTable } from './process-identity.js';
import { sweepLeases } from './lease-reconcile.js';
import { appendHistory, historyEntry, keyHash, portList, publicLease, readHistory, readLedgerFile, readWaitHistory, sanitizeLabel } from './operation-records.js';

export { HISTORY_FILE, keyHash, publicLease, sanitizeLabel } from './operation-records.js';

export { ADOPTION_WINDOW_MS, HEARTBEAT_EXPIRY_PERIODS } from './lease-reconcile.js';

export const WAKE_FILE = 'operations.wake';
/** A finished request with an explicit key returns its recorded result for this long. */
export const DEDUPE_WINDOW_MS = 10 * 60_000;
const CACHE_MS = 2000;

/** One request of one process: the token tells two requests of a process apart. */
function isSameHolder(a, b) {
  return a?.pid === b?.pid && a?.startedAt === b?.startedAt && a?.token === b?.token;
}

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
  }

  /** @returns {import('./profiles.js').HostResourcesPolicy} */
  policy() {
    return this._readPolicy();
  }

  /** @returns {import('./host-signals.js').HostSignals} */
  signals() {
    let now = this._now();
    if (!this._signalsCache || now - this._signalsCache.at > CACHE_MS) this._signalsCache = { at: now, value: this._readSignals() };
    return this._signalsCache.value;
  }

  /** Drop the cached signals (tests that change injected metrics). */
  invalidate() {
    this._signalsCache = null;
  }

  /**
   * One locked step: sweep, run `fn`, grant what fits, persist, wake waiters.
   * @template T
   * @param {(operations: Record<string, object>, context: {now: number, policy: object, table: object, history: object[]}) => T} fn
   * @returns {Promise<{value: T, grants: string[], released: object[]}>}
   */
  async transact(fn) {
    let signals = this.signals();
    let table = this._readTable();
    let outcome = await this.ledger.transaction((data) => {
      // A budget reduction saved while waiting for the lock applies to this decision.
      let policy = this.policy();
      let now = this._now();
      data.operations ??= {};
      let operations = data.operations;
      let history = [];
      let released = sweepLeases(operations, {
        table,
        policy,
        now,
        history,
        host: this.host,
        pidExists: this._pidExists,
      });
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
        lease.capacityWait = endCapacityWait(lease.capacityWait, now);
      }
      let readings = guardRecord('readings', () => signalReadings(signals), {});
      for (let [leaseId, wait] of Object.entries(plan.waits)) {
        let lease = operations[leaseId];
        lease.wait = {
          ...wait,
          updatedAt: now,
        };
        let code = wait.reason === 'metric_unknown' ? `metric_unknown:${wait.dimension}` : wait.reason;
        if (!(lease.waitReasons ?? []).includes(code)) lease.waitReasons = [...(lease.waitReasons ?? []), code].slice(-8);
        lease.capacityWait = continueCapacityWait(lease.capacityWait, {
          reason: code,
          limit: wait.limit,
          readings,
        }, now, {
          kind: 'operation',
          profile: lease.profile,
        });
      }
      if (history.length) appendHistory(this.dir, history, policy.historyLimit, now);
      return {
        value,
        grants: plan.grants.map(item => item.leaseId),
        released: [...released, ...history],
      };
    });
    if (outcome.grants.length || outcome.released.length) this.wake();
    return outcome;
  }

  /**
   * Sweep and grant without another change: leases of crashed holders become orphaned or end with their
   * terminal time and reason (lease-reconcile.js).
   * @returns {Promise<object[]>} what changed or ended
   */
  async reconcile() {
    let { released } = await this.transact(() => null);
    return released;
  }

  /** Tell waiting processes that leases changed. */
  wake() {
    try {
      fs.writeFileSync(path.join(this.dir, WAKE_FILE), String(this._now()));
    } catch {
      // the re-check still finds the change
    }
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
   * @param {boolean} [request.insideParent] use the lease of the operation whose process tree the holder runs in
   *   (nested-lease.js); an operation that would wait for that one is refused with code `nested_lease`
   * @param {number[]} [request.ports]
   * @param {string|null} [request.share] share key of a service other tasks attach to
   * @param {'task'|'manual'} [request.lifetime]
   * @param {number|null} [request.idleTimeoutMs]
   * @param {import('../isolation/isolation-modes.js').IsolationDecision|null} [request.isolation] required and effective mode
   * @returns {Promise<{lease: object|null, duplicate: object|null, adopted: boolean, starting?: boolean}>} `starting`:
   *   the parent's tree is not recorded yet; ask again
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
    let signals = this.signals();
    let { value } = await this.transact((operations, { now, policy, table }) => {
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
      let { parent, starting, around } = request.insideParent
        ? parentLease(operations, request.holder, { table, host: this.host }) : { parent: null, starting: false, around: [] };
      if (starting) return { starting };
      let inside = parent ? nestedDecision(parent, request, existing, { signals, policy, now, around }) : null;
      if (inside?.refusal) return { refusal: inside.refusal };
      // It waits beside its parent, which may wait for it: the runner limits this wait.
      let waitsBeside = inside && !inside.reuse ? {
        leaseId: parent.leaseId,
        profile: parent.profile,
        since: now,
      } : null;
      if (existing && !(existing.state === 'waiting' && existing.holderLost)) {
        if (!isSameHolder(existing.holder, request.holder)) {
          existing.duplicates = (existing.duplicates ?? 0) + 1;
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
        existing.waitsBeside = waitsBeside;
        if (inside?.reuse) Object.assign(existing, leaseWithin(parent, request.vector, now));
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
        waitsBeside,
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
        ...(inside?.reuse ? leaseWithin(parent, request.vector, now) : {}),
      };
      return {
        leaseId,
        duplicate: null,
        adopted: false,
      };
    });
    if (value.refusal) throw Object.assign(new Error(value.refusal), { code: 'nested_lease' });
    if (value.duplicate || value.starting) return value;
    return {
      lease: await this.get(value.leaseId),
      duplicate: null,
      adopted: value.adopted,
    };
  }

  /**
   * Heartbeat and re-decide; returns the lease as it is now (null when it is gone). A waiter names itself as
   * `holder`: it keeps its place after missed heartbeats, and gets null when another request adopted the lease.
   * @param {string} leaseId
   * @param {{usage?: object, descendants?: object[], groupMembers?: object[], holder?: object}} [update]
   * @returns {Promise<object|null>}
   */
  async heartbeat(leaseId, update = {}) {
    let { value } = await this.transact((operations, { now }) => {
      let lease = operations[leaseId];
      if (!lease || (update.holder && !isSameHolder(lease.holder, update.holder))) return null;
      lease.heartbeatAt = now;
      lease.updatedAt = now;
      if (update.holder) lease.holderLost = null;
      // A holder that missed heartbeats but is alive takes its tree back.
      if (lease.state === 'orphaned' && lease.process) {
        lease.state = lease.exitedAt ? 'cleanup' : 'running';
        lease.holderLost = null;
      }
      if (update.usage) lease.usage = update.usage;
      if (update.descendants && lease.process) lease.process.descendants = update.descendants;
      if (update.groupMembers && lease.process) lease.process.groupMembers = update.groupMembers;
      return true;
    });
    // Read after the step: its grants are applied after `fn`.
    return value ? this.get(leaseId) : null;
  }

  /**
   * The holder started the granted operation.
   * @param {string} leaseId
   * @param {{rootPid: number, pgid: number, startedAt: number, name: string, identity: object}|null} tree
   * @param {number} [spawnedAt] when the root was spawned (the run time starts here)
   * @param {{holder?: object, heldUntil?: number}} [run] a run inside the holder's own process has no tree; missed
   *   heartbeats do not end its lease before `heldUntil` while that process lives
   * @returns {Promise<object|null>} null when the holder has no such lease: the run has no reservation
   */
  async markRunning(leaseId, tree, spawnedAt, { holder, heldUntil } = {}) {
    let { value } = await this.transact((operations, { now }) => {
      let lease = operations[leaseId];
      if (!lease || (holder && !isSameHolder(lease.holder, holder))) return null;
      lease.state = 'running';
      lease.startedAt = spawnedAt ?? now;
      lease.process = tree ? {
        ...tree,
        descendants: [],
      } : null;
      if (heldUntil) lease.heldUntil = heldUntil;
      lease.heartbeatAt = now;
      lease.updatedAt = now;
      return structuredClone(lease);
    });
    return value;
  }

  /**
   * The root process exited; cleanup of what is left of the tree starts.
   * @param {string} leaseId
   * @param {number} [exitedAt] when the root exited
   * @returns {Promise<void>}
   */
  async markCleanup(leaseId, exitedAt) {
    await this.transact((operations, { now }) => {
      let lease = operations[leaseId];
      if (!lease) return;
      lease.state = 'cleanup';
      lease.exitedAt = exitedAt ?? now;
      lease.heartbeatAt = now;
      lease.updatedAt = now;
    });
  }

  /**
   * Release a lease and record its history entry.
   * @param {string} leaseId
   * @param {{exitReason: string, exitCode?: number|null, signal?: string|null, exitedAt?: number|null, cleanedAt?: number|null, usage?: object|null, cleanup?: object|null, commit?: string|null, startCommit?: string|null, commandHash?: string|null}} result
   * @param {object} [holder] release only a lease this holder still has: another request may have adopted it
   * @returns {Promise<object|null>} the history entry, or null when there was nothing to release
   */
  async release(leaseId, result, holder) {
    let { value } = await this.transact((operations, { now, history }) => {
      let lease = operations[leaseId];
      if (!lease || (holder && !isSameHolder(lease.holder, holder))) return null;
      delete operations[leaseId];
      settleReservation(operations, lease);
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

  /** The waits of the finished operations, for the list of waits only. */
  waitHistory() {
    return readWaitHistory(this.dir, this.policy().historyLimit);
  }
}

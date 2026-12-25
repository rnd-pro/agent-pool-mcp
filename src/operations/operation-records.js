/**
 * Records of operation leases: idempotency key hashes, sanitized labels, the view of a lease, and the
 * bounded history file beside the ledger. Nothing here stores a command line, an argument or an
 * environment value; a finished operation keeps a hash of its command and the commit it ran on.
 *
 * @module agent-pool/operations/operation-records
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { readStateJson } from '../isolation/state-file.js';
import { cleanCapacityWait, endCapacityWait } from '../runner/capacity-wait.js';

export const HISTORY_FILE = 'operation-history.json';
/** The wait of an entry that left the history is kept this long. */
const WAIT_HISTORY_MS = 24 * 60 * 60_000;
/** Most waits kept with their records, whatever the history limit is. */
export const WAIT_LIMIT = 400;

/**
 * @param {string} key
 * @returns {string}
 */
export function keyHash(key) {
  return crypto.createHash('sha256').update(String(key)).digest('hex').slice(0, 16);
}

/**
 * A label safe to store and show: short, printable, long opaque tokens and assignments removed.
 * @param {unknown} value
 * @returns {string|null}
 */
export function sanitizeLabel(value) {
  let text = String(value ?? '')
    .replace(/\S*=\S*/g, '[redacted]')
    .replace(/[^\w .:/@+#()[\]-]/g, ' ')
    .replace(/[A-Za-z0-9_-]{24,}/g, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim();
  return text ? text.slice(0, 80) : null;
}

/**
 * @param {unknown} value
 * @returns {number[]}
 */
export function portList(value) {
  return [...new Set((Array.isArray(value) ? value : []).map(Number).filter(port => Number.isInteger(port) && port > 0 && port < 65536))];
}

/**
 * Lease fields a view may show (no holder internals beyond identity, no secrets).
 * @param {object} lease
 * @returns {object}
 */
export function publicLease(lease) {
  return {
    leaseId: lease.leaseId,
    keyHash: lease.keyHash,
    profile: lease.profile,
    vector: lease.vector,
    light: lease.light,
    lane: lease.lane ?? null,
    state: lease.state,
    project: lease.project,
    taskId: lease.taskId,
    agentId: lease.agentId,
    runId: lease.runId,
    label: lease.label,
    command: lease.command,
    priority: lease.priority,
    nested: lease.nested,
    within: lease.within ?? null,
    host: lease.host,
    holder: lease.holder ? {
      pid: lease.holder.pid,
      name: lease.holder.name,
      startedAt: lease.holder.startedAt,
    } : null,
    holderLost: lease.holderLost ? {
      at: lease.holderLost.at,
      reason: lease.holderLost.reason,
    } : null,
    process: lease.process ? {
      rootPid: lease.process.rootPid,
      pgid: lease.process.pgid,
      name: lease.process.name,
      startedAt: lease.process.startedAt,
      descendants: (lease.process.descendants ?? []).length,
    } : null,
    ports: lease.ports ?? [],
    share: lease.share ?? null,
    lifetime: lease.lifetime ?? 'task',
    idleTimeoutMs: lease.idleTimeoutMs ?? null,
    consumers: (lease.consumers ?? []).map(consumer => ({
      consumerId: consumer.consumerId,
      taskId: consumer.taskId,
      project: consumer.project,
      pid: consumer.holder?.pid ?? null,
      since: consumer.since,
    })),
    requestedAt: lease.requestedAt,
    grantedAt: lease.grantedAt ?? null,
    startedAt: lease.startedAt ?? null,
    exitedAt: lease.exitedAt ?? null,
    heartbeatAt: lease.heartbeatAt,
    wait: lease.wait ?? null,
    waitReasons: lease.waitReasons ?? [],
    capacityWait: lease.capacityWait ?? null,
    cancelRequestedAt: lease.cancelRequestedAt ?? null,
    usage: lease.usage ?? null,
    isolation: lease.isolation ?? null,
    duplicates: lease.duplicates ?? 0,
  };
}

/**
 * @param {object} lease
 * @param {object} result
 * @param {number} now
 * @returns {object}
 */
export function historyEntry(lease, result, now) {
  let startedAt = lease.startedAt ?? null;
  let exitedAt = result.exitedAt ?? lease.exitedAt ?? null;
  let cleanedAt = result.cleanedAt ?? null;
  let queueEnd = lease.grantedAt ?? (result.exitReason === 'cancelled_waiting' ? now : null);
  return {
    leaseId: lease.leaseId,
    keyHash: lease.keyHash,
    explicitKey: Boolean(lease.explicitKey),
    profile: lease.profile,
    vector: lease.vector,
    lane: lease.lane ?? null,
    project: lease.project,
    taskId: lease.taskId,
    agentId: lease.agentId,
    runId: lease.runId,
    label: lease.label,
    command: lease.command,
    priority: lease.priority,
    within: lease.within ?? lease.inheritedFrom ?? null,
    host: lease.host,
    ports: lease.ports ?? [],
    share: lease.share ?? null,
    requestedAt: lease.requestedAt,
    grantedAt: lease.grantedAt ?? null,
    startedAt,
    exitedAt,
    cleanedAt,
    endedAt: now,
    queueMs: queueEnd === null ? null : queueEnd - lease.requestedAt,
    execMs: startedAt !== null && exitedAt !== null ? exitedAt - startedAt : null,
    cleanupMs: exitedAt !== null && cleanedAt !== null ? cleanedAt - exitedAt : null,
    exitCode: Number.isInteger(result.exitCode) ? result.exitCode : null,
    signal: result.signal ?? null,
    exitReason: result.exitReason,
    cancelRequested: Boolean(lease.cancelRequestedAt),
    commit: result.commit ?? null,
    startCommit: result.startCommit ?? null,
    commandHash: result.commandHash ?? null,
    waitReasons: lease.waitReasons ?? [],
    // A waiter whose holder is gone waits no longer, although its lease is kept for adoption.
    capacityWait: endCapacityWait(lease.capacityWait, lease.holderLost?.at ?? now),
    usage: result.usage ?? lease.usage ?? null,
    cleanup: result.cleanup ?? null,
    isolation: result.isolation ?? lease.isolation ?? null,
    lost: result.lost ? {
      at: result.lost.at,
      reason: result.lost.reason,
    } : null,
    duplicates: lease.duplicates ?? 0,
  };
}

/**
 * The wait of a finished operation without anything that says how it ended: no proof can be read from it.
 * @typedef {object} HistoryWait
 * @property {string} leaseId
 * @property {number} startedAt
 * @property {number|null} endedAt null when an older version did not record it
 * @property {import('../runner/capacity-wait.js').CapacityWait|null} capacityWait null for an older version
 */

/**
 * @param {string} dir ledger directory
 * @returns {{entries: object[], waits?: HistoryWait[], waitsCompleteFrom?: number|null}} a damaged history throws
 *   (CorruptStateError) instead of reading as empty
 */
function readHistoryFile(dir) {
  return readStateJson(path.join(dir, HISTORY_FILE), {
    empty: () => ({ entries: [] }),
    valid: data => Array.isArray(data?.entries),
    label: 'operation history',
  });
}

/**
 * @param {string} dir ledger directory
 * @returns {object[]} the newest entries without a gap, oldest first
 */
export function readHistory(dir) {
  return readHistoryFile(dir).entries;
}

/**
 * @param {any} entry
 * @returns {HistoryWait[]} none when the operation did not wait
 */
function waitOf(entry) {
  let capacityWait = cleanCapacityWait(entry?.capacityWait);
  if (!capacityWait && !entry?.waitReasons?.length) return [];
  let startedAt = capacityWait?.startedAt ?? entry.requestedAt;
  let queueEnd = entry.grantedAt ?? (entry.queueMs ? entry.requestedAt + entry.queueMs : null);
  let endedAt = capacityWait ? capacityWait.endedAt : queueEnd;
  return Number.isFinite(startedAt) && endedAt !== startedAt ? [{
    leaseId: entry.leaseId,
    startedAt,
    endedAt,
    capacityWait,
  }] : [];
}

/**
 * The time that decides how long a wait is kept.
 * @param {HistoryWait} wait
 * @returns {number}
 */
function waitTime(wait) {
  return wait.endedAt ?? wait.startedAt;
}

/**
 * The waits kept beside the entries, and from when all of them are there. A full history of a version that did not
 * note its cuts is complete from its oldest entry at most.
 * @param {{entries: object[], waits?: HistoryWait[], waitsCompleteFrom?: number|null}} file
 * @param {number} limit
 * @returns {{waits: HistoryWait[], completeFrom: number|null}}
 */
function keptWaits({ entries, waits, waitsCompleteFrom }, limit) {
  let noted = waitsCompleteFrom === undefined && entries.length >= limit ? entries[0]?.endedAt : waitsCompleteFrom;
  return {
    waits: Array.isArray(waits) ? waits.filter(wait => Number.isFinite(wait?.startedAt)) : [],
    completeFrom: Number.isFinite(noted) ? noted : null,
  };
}

/**
 * The waits of entries that have none beside them: written by an older version, or cut.
 * @param {object[]} entries
 * @param {HistoryWait[]} waits
 * @returns {HistoryWait[]}
 */
function waitsWithoutRecord(entries, waits) {
  let kept = new Set(waits.map(wait => wait.leaseId));
  return entries.flatMap(waitOf).filter(wait => !kept.has(wait.leaseId));
}

/**
 * The waits of the finished operations, for the list of waits only.
 * @param {string} dir ledger directory
 * @param {number} limit the entries the history keeps
 * @returns {{waits: HistoryWait[], completeFrom: number|null}} null when no wait was cut
 */
export function readWaitHistory(dir, limit) {
  let file = readHistoryFile(dir);
  let { waits, completeFrom } = keptWaits(file, limit);
  return {
    waits: [...waitsWithoutRecord(file.entries, waits), ...waits],
    completeFrom,
  };
}

/**
 * Append entries and keep the newest `limit` (call under the ledger lock). A repeated request and the proof of a
 * commit's tests take the newest matching entry, so the entries have no gaps. The waits are kept beside them: those
 * of the kept entries and of the last WAIT_HISTORY_MS, at most WAIT_LIMIT; the end of the last one cut is noted.
 * @param {string} dir
 * @param {object[]} entries
 * @param {number} limit
 * @param {number} [now]
 */
export function appendHistory(dir, entries, limit, now = Date.now()) {
  let stored = readHistoryFile(dir);
  let newest = [...stored.entries, ...entries].slice(-limit);
  let { waits, completeFrom } = keptWaits(stored, limit);
  let left = waitsWithoutRecord(stored.entries, waits).filter(wait => waitTime(wait) > (completeFrom ?? -Infinity));
  let all = [...waits, ...left, ...entries.flatMap(waitOf)];
  let ids = new Set(newest.map(entry => entry.leaseId));
  let isKept = wait => ids.has(wait.leaseId) || waitTime(wait) >= now - WAIT_HISTORY_MS;
  let kept = all.filter(isKept);
  let cut = [...all.filter(wait => !isKept(wait)), ...kept.slice(0, -WAIT_LIMIT)];
  let file = path.join(dir, HISTORY_FILE);
  let tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify({
    entries: newest.map(({ capacityWait: _record, ...entry }) => entry),
    waits: kept.slice(-WAIT_LIMIT),
    waitsCompleteFrom: cut.reduce((latest, wait) => Math.max(latest ?? -Infinity, waitTime(wait)), completeFrom),
  }), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

/**
 * Lock-free read of the ledger file (views only; never written from this read). A damaged ledger throws
 * (CorruptStateError), so a view reports it instead of showing an empty host.
 * @param {string} dir
 * @returns {{operations: Record<string, object>, slots: Record<string, object>, waiters: Record<string, object>}}
 */
export function readLedgerFile(dir) {
  let data = readStateJson(path.join(dir, 'slots.json'), {
    empty: () => ({}),
    label: 'slot ledger',
  });
  return {
    operations: data.operations ?? {},
    slots: data.slots ?? {},
    waiters: data.waiters ?? {},
  };
}

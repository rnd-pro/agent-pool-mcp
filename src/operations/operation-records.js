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
import { endCapacityWait } from '../runner/capacity-wait.js';

export const HISTORY_FILE = 'operation-history.json';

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
 * @param {string} dir ledger directory
 * @returns {object[]} oldest first; a damaged history throws (CorruptStateError) instead of reading as empty
 */
export function readHistory(dir) {
  return readStateJson(path.join(dir, HISTORY_FILE), {
    empty: () => ({ entries: [] }),
    valid: data => Array.isArray(data?.entries),
    label: 'operation history',
  }).entries;
}

/**
 * Append entries and keep the newest `limit` (call under the ledger lock).
 * @param {string} dir
 * @param {object[]} entries
 * @param {number} limit
 */
export function appendHistory(dir, entries, limit) {
  let all = [...readHistory(dir), ...entries].slice(-limit);
  let file = path.join(dir, HISTORY_FILE);
  let tmp = `${file}.tmp.${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify({
    entries: all,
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

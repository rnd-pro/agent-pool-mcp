/**
 * Reconciliation of operation leases with the processes behind them, run at the start of every ledger
 * transaction (operation-ledger.js):
 *
 * - a holder is the same process only while its PID, start time and name match (process-identity.js), so a
 *   crashed holder whose PID another process took is lost, not alive;
 * - a lease whose holder is lost while its process tree still runs becomes `orphaned` and keeps its
 *   resources; it ends (`orphan_ended`) once no member of the tree is left;
 * - operations inside a lease that ends keep its reservation until the last of them ends (nested-lease.js);
 * - every lease that leaves this way gets a history entry with its terminal time (`endedAt`) and why the
 *   holder was lost (`lost.reason`, `lost.at`).
 *
 * @module agent-pool/operations/lease-reconcile
 */
import { ACTIVE_STATES } from './lease-scheduler.js';
import { passReservationOn } from './nested-lease.js';
import { historyEntry } from './operation-records.js';
import { identityState, rootReused, START_TOLERANCE_MS } from './process-identity.js';

/** Missed heartbeats after which a lease expires. */
export const HEARTBEAT_EXPIRY_PERIODS = 3;
/** A waiter whose holder is gone stays this long for a request with the same key to adopt it. */
export const ADOPTION_WINDOW_MS = 10 * 60_000;

/**
 * @typedef {object} SweepContext
 * @property {import('./process-identity.js').ProcessTable} table read before the transaction
 * @property {{heartbeatMs: number}} policy
 * @property {number} now
 * @property {object[]} history entries to append
 * @property {string} host this host
 * @property {(pid: number) => boolean} pidExists a confirmation that a PID missing from the table is gone
 */

/**
 * Why a holder no longer holds its record, or null while it does. A record written after the table was read
 * cannot be judged by it.
 * @param {{pid: number, startedAt: number, name: string}} holder
 * @param {number} writtenAt
 * @param {SweepContext} context
 * @returns {string|null}
 */
export function identityLost(holder, writtenAt, { table, pidExists }) {
  if (writtenAt >= table.readAt) return null;
  let state = identityState(holder, table);
  if (state === 'reused') return 'holder PID reused by another process';
  if (state === 'gone' && !pidExists(holder.pid)) return 'holder process gone';
  return null;
}

/**
 * @param {object} lease
 * @param {SweepContext} context
 * @returns {string|null}
 */
function holderLost(lease, context) {
  // A run inside a busy holder may miss heartbeats; the process itself still answers for it.
  let held = context.now < (lease.heldUntil ?? 0);
  let expired = !held && context.now - (lease.heartbeatAt ?? lease.requestedAt) > context.policy.heartbeatMs * HEARTBEAT_EXPIRY_PERIODS;
  if (expired) return 'heartbeat expired';
  if (lease.host && lease.host !== context.host) return null;
  return identityLost(lease.holder, lease.updatedAt ?? lease.requestedAt, context);
}

/**
 * Does any member of the lease's process tree still run? Members of the root's group count only while the
 * root's PID is not reused by another process.
 * @param {object} lease
 * @param {import('./process-identity.js').ProcessTable} table
 * @returns {boolean}
 */
export function treeAlive(lease, table) {
  let tree = lease.process;
  if (!tree) return false;
  if (identityState(tree.identity, table) === 'alive') return true;
  if (!rootReused(tree, table)) {
    let earliest = tree.startedAt - START_TOLERANCE_MS;
    for (let row of table.rows.values()) {
      if (row.pgid === tree.pgid && row.startedAt >= earliest) return true;
    }
  }
  return (tree.descendants ?? []).some(identity => identityState(identity, table) === 'alive');
}

/**
 * @param {Record<string, object>} operations changed in place
 * @param {object} lease
 * @param {string} exitReason
 * @param {SweepContext} context
 */
function end(operations, lease, exitReason, context) {
  delete operations[lease.leaseId];
  passReservationOn(operations, lease);
  context.history.push(historyEntry(lease, {
    exitReason,
    lost: lease.holderLost ?? null,
  }, context.now));
}

/**
 * Sweep the leases of one transaction: mark lost holders, orphan the trees that still run, end the rest.
 * @param {Record<string, object>} operations changed in place
 * @param {SweepContext} context
 * @returns {object[]} leases whose state changed without ending
 */
export function sweepLeases(operations, context) {
  let { table, now } = context;
  let changed = [];
  for (let lease of Object.values(operations)) {
    if (lease.state === 'waiting') {
      if (lease.holderLost) {
        if (now - lease.holderLost.at > ADOPTION_WINDOW_MS) {
          end(operations, lease, 'abandoned_waiting', context);
        }
        continue;
      }
      let lost = holderLost(lease, context);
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
      if (!treeAlive(lease, table)) {
        end(operations, lease, 'orphan_ended', context);
      }
      continue;
    }
    if (!ACTIVE_STATES.includes(lease.state)) continue;
    if (lease.consumers?.length) {
      lease.consumers = lease.consumers.filter(consumer => !identityLost(consumer.holder, consumer.updatedAt, context));
    }
    let lost = holderLost(lease, context);
    if (!lost) continue;
    lease.holderLost = {
      at: now,
      reason: lost,
    };
    if (treeAlive(lease, table)) {
      lease.state = 'orphaned';
      changed.push(lease);
      continue;
    }
    end(operations, lease, lease.state === 'granted' ? 'abandoned_granted' : 'holder_lost', context);
  }
  return changed;
}

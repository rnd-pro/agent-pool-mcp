/**
 * Capacity ledger lifecycle of a task slot: redeem on start, release on terminal state.
 *
 * @module agent-pool/tools/task-ledger
 */

import { getSlotLedger } from '../runner/slot-ledger.js';
import { releaseAgent } from '../runner/admission-queue.js';
import { readProcessIdentity } from '../operations/process-identity.js';

// ── Capacity ledger lifecycle (best-effort; the dead-pid sweep is the safety net) ──

// Upgrade a reserved slot to running and record the task's liveness pid with its start identity, so a
// reader after a restart can tell the same agent process from a later one that reuses the PID.
export function ledgerRedeem(entry, taskId, pid) {
  if (!entry || !entry.admissionId) return;
  try {
    let identity = readProcessIdentity(pid);
    getSlotLedger().redeem({ admissionId: entry.admissionId, taskId, pid, identity }).catch(() => {});
  } catch { /* ledger unavailable — sweep will reclaim by liveness */ }
}

// Release a slot on task terminal (idempotent) and wake the tasks waiting for one.
export function ledgerRelease(entry) {
  if (!entry || !entry.admissionId) return Promise.resolve(null);
  return releaseAgent(entry.admissionId).catch(() => ({ released: false }));
}

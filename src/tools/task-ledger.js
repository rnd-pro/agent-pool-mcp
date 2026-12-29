/**
 * Capacity ledger lifecycle of a task slot (redeem on start, release on terminal state) and the durable record of its end.
 *
 * @module agent-pool/tools/task-ledger
 */

import { persistTaskResult, recordSlotRelease } from '../runner/result-store.js';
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

// The slot release is observed after the task's record is written; its time is added to that record.
export function noteSlotRelease(taskId, entry) {
  ledgerRelease(entry).then((released) => {
    if (!released?.releasedAt) return;
    try {
      recordSlotRelease(taskId, released.releasedAt);
    } catch (error) {
      console.error(`[agent-pool] Could not record the slot release of ${taskId}: ${error.message}`);
    }
  });
}

// The result is on disk before the caller is notified (persist, then notify).
export function persistEntry(taskId, entry) {
  try {
    persistTaskResult({
      taskId,
      ...(entry.admissionId && entry.admissionId !== taskId ? { admissionId: entry.admissionId } : {}),
      status: entry.status,
      result: entry.result ?? null,
      error: entry.error ?? null,
      completedAt: entry.completedAt,
    });
  } catch (error) {
    console.error(`[agent-pool] Could not persist the result of ${taskId}: ${error.message}`);
  }
}

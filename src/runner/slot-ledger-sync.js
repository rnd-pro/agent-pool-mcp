/**
 * Synchronous transaction on a SlotLedger, for callers that cannot await (process exit handlers). Same
 * steps as `SlotLedger.transaction`: lock, dead-slot sweep, `fn`, durable write; waits by blocking the thread.
 *
 * @module agent-pool/runner/slot-ledger-sync
 */

/**
 * @template T
 * @param {import('./slot-ledger.js').SlotLedger} ledger
 * @param {Parameters<import('./slot-ledger.js').SlotLedger['transaction']>[0]} fn
 * @returns {T}
 */
export function transactionSync(ledger, fn) {
  return ledger._withLockSync((data) => {
    ledger._sweepInto(data);
    let result = fn(data, {
      pid: ledger._selfPid,
      host: ledger._host,
      generation: ledger._generation,
      now: ledger._now(),
      isAlive: (pid, host) => ledger._isAlive(pid, host || ledger._host),
    });
    ledger._writeLedger(data);
    return result;
  });
}

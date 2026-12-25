/**
 * Stop the processes an operation leaves behind: only what process-identity.js proves to be its own.
 *
 * @module agent-pool/operations/tree-cleanup
 */
import { setTimeout as delay } from 'node:timers/promises';

import { ownedProcessCount, signalOwnedTree, treeMembers } from './process-identity.js';

/**
 * Stop what is left of an owned tree: wait for it to end by itself until the grace from `since` passes,
 * SIGTERM it, then SIGKILL what still runs after a second short grace.
 * @param {object} tree
 * @param {() => import('./process-identity.js').ProcessTable} readTable
 * @param {number} graceMs
 * @param {number} since
 * @param {{stopped?: boolean}} [options] `stopped`: the operation was told to stop, so recorded descendants that left
 *   its group end too. After a normal exit they may go on: an operation inside this one has a lease of its own.
 * @returns {Promise<{remainingAtExit: number, signalled: boolean, forced: boolean, remaining: number}>}
 */
export async function cleanupTree(tree, readTable, graceMs, since, { stopped = false } = {}) {
  let members = () => (stopped ? ownedProcessCount(tree, readTable()) : treeMembers(tree, readTable()).length);
  let remainingAtExit = members();
  let result = {
    remainingAtExit,
    signalled: false,
    forced: false,
    remaining: remainingAtExit,
  };
  if (!remainingAtExit) return result;
  let sent = signalOwnedTree(tree, 'SIGTERM', readTable());
  result.signalled = sent.group || sent.descendants.length > 0;
  let deadline = Math.max(Date.now() + 200, since + graceMs);
  while (Date.now() < deadline) {
    result.remaining = members();
    if (!result.remaining) return result;
    await delay(100);
  }
  let sentKill = signalOwnedTree(tree, 'SIGKILL', readTable());
  result.forced = sentKill.group || sentKill.descendants.length > 0;
  await delay(100);
  result.remaining = members();
  return result;
}

/**
 * Stop the tree of an orphaned lease (its holder is gone) for an explicit cancel: only while the recorded
 * root or group is still the same process tree (start identity), never by PID alone.
 * @param {object} lease the lease as stored
 * @param {() => import('./process-identity.js').ProcessTable} readTable
 * @param {number} [graceMs]
 * @returns {Promise<{stopped: boolean, cleanup?: object}>}
 */
export async function stopOrphanedTree(lease, readTable, graceMs = 5000) {
  let tree = lease?.process;
  if (lease?.state !== 'orphaned' || !tree) return { stopped: false };
  let table = readTable();
  if (!ownedProcessCount(tree, table)) return { stopped: false };
  let cleanup = await cleanupTree(tree, readTable, graceMs, Date.now(), { stopped: true });
  return {
    stopped: true,
    cleanup,
  };
}

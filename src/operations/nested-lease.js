/**
 * An operation started inside the process tree of a running operation. Its parent already reserved capacity, so it
 * uses that reservation and never waits for the parent, which waits for it. The parent is proven by the ledger and
 * the process table: the requester is a live member of the tree a lease records. No environment value is trusted.
 *
 * Operations of one parent share its reservation. Nothing limits how many run at once: that is up to the parent.
 * What they asked for stays reserved when the parent ends before them (settleReservation).
 *
 * @module agent-pool/operations/nested-lease
 */
import { ACTIVE_STATES, computeCapacity } from './lease-scheduler.js';
import { identityState, treeMembers } from './process-identity.js';

const DIMENSIONS = {
  cpu: 'cores',
  ramMb: 'MB of memory',
  gpu: 'GPU',
  diskMb: 'MB of disk',
};

/**
 * @param {number} pid
 * @param {import('./process-identity.js').ProcessTable} table
 * @returns {Set<number>} the processes above it
 */
function processesAbove(pid, table) {
  let above = new Set();
  let row = table.rows.get(table.rows.get(pid)?.ppid);
  while (row && !above.has(row.pid)) {
    above.add(row.pid);
    row = table.rows.get(row.ppid);
  }
  return above;
}

/**
 * @param {Record<string, object>} operations
 * @param {{pid: number}} holder the requester
 * @param {{table: import('./process-identity.js').ProcessTable, host: string}} context
 * @returns {{parent: object|null, starting: boolean, around: object[]}} `parent`: the holder of the reservation of the
 *   nearest operation `around` it; `starting`: a process above it was granted a lease whose tree is not recorded yet, so
 *   the parent is not known for another moment
 */
export function parentLease(operations, holder, { table, host }) {
  let above = processesAbove(holder.pid, table);
  let leases = Object.values(operations).filter(lease => ACTIVE_STATES.includes(lease.state) && lease.host === host);
  let around = leases.filter(lease => lease.process
    && (treeMembers(lease.process, table).some(row => row.pid === holder.pid)
      || (lease.process.descendants ?? []).some(identity => above.has(identity.pid) && identityState(identity, table) === 'alive')));
  // An operation starts after every operation around it.
  let nearest = around.reduce((last, lease) => (last && last.startedAt > lease.startedAt ? last : lease), null);
  return {
    parent: operations[nearest?.within] ?? nearest,
    around,
    starting: leases.some(lease => lease.state === 'granted' && !lease.heldUntil
      && above.has(lease.holder.pid) && identityState(lease.holder, table) === 'alive'),
  };
}

/**
 * @param {object} parent
 * @param {import('./profiles.js').ResourceVector} vector
 * @returns {string|null} what the parent did not reserve, or null when it covers the vector
 */
function missingFrom(parent, vector) {
  let short = Object.keys(DIMENSIONS).find(name => vector[name] > (parent.vector[name] ?? 0));
  if (short) return `${vector[short]} ${DIMENSIONS[short]} needed, ${parent.vector[short] ?? 0} reserved`;
  let key = vector.exclusive.find(name => !parent.vector.exclusive.includes(name));
  return key ? `${key} is not reserved` : null;
}

/**
 * How an operation inside `parent` runs.
 *
 * @param {object} parent
 * @param {{vector: import('./profiles.js').ResourceVector, nested?: boolean}} request `nested` asks for capacity beside the parent
 * @param {object|undefined} equal the active lease with the same key
 * @param {{signals: import('./host-signals.js').HostSignals, policy: import('./profiles.js').HostResourcesPolicy, now: number, around?: object[]}} context
 * @returns {{reuse: boolean, refusal: string|null}} without either it queues for its own lease
 */
export function nestedDecision(parent, { vector, nested }, equal, { signals, policy, now, around = [] }) {
  let refuse = reason => ({
    reuse: false,
    refusal: `This runs inside operation ${parent.leaseId} (${parent.profile}) and would wait for it: ${reason}.`,
  });
  if (equal && [parent, ...around].includes(equal)) return refuse('both have the same key');
  if (equal?.state === 'waiting' && !equal.holderLost) return refuse('an equal operation is still in the queue');
  let missing = missingFrom(parent, vector);
  if (!missing) {
    return {
      reuse: true,
      refusal: null,
    };
  }
  let { budget } = computeCapacity(signals, policy, [], now);
  let fitsBeside = Object.keys(DIMENSIONS).every(name => vector[name] + (parent.vector[name] ?? 0) <= budget[name])
    && !vector.exclusive.some(key => parent.vector.exclusive.includes(key));
  if (nested && fitsBeside) {
    return {
      reuse: false,
      refusal: null,
    };
  }
  return refuse(`${missing}. Reserve it for the outer operation, ${fitsBeside
    ? 'ask for it beside the outer one with --nested, ' : ''}or run this one on its own`);
}

/**
 * The fields of a lease that uses the reservation of its parent: it adds nothing to the host's reservations.
 *
 * @param {object} parent
 * @param {import('./profiles.js').ResourceVector} asked
 * @param {number} now
 * @returns {object}
 */
export function leaseWithin(parent, asked, now) {
  return {
    within: parent.leaseId,
    asked,
    vector: {
      cpu: 0,
      ramMb: 0,
      gpu: 0,
      diskMb: 0,
      exclusive: [],
    },
    lane: parent.lane,
    state: 'granted',
    grantedAt: now,
    wait: null,
  };
}

/**
 * Settle the reservation that `ended` held or used. When its holder ended before the operations inside it, one of them
 * holds it from now on and the others use it there. Then it covers only what those that still run asked for, together
 * and never more than before; the last one that ends gives it back.
 *
 * @param {Record<string, object>} operations changed in place; `ended` is no longer in it
 * @param {object} ended
 */
export function settleReservation(operations, ended) {
  let inside = id => Object.values(operations).filter(lease => lease.within === id && ACTIVE_STATES.includes(lease.state));
  let holder = operations[ended.within];
  if (!ended.within) {
    let others;
    [holder, ...others] = inside(ended.leaseId);
    if (!holder) return;
    holder.vector = ended.vector;
    holder.lane = ended.lane;
    holder.inheritedFrom = ended.leaseId;
    delete holder.within;
    for (let lease of others) lease.within = holder.leaseId;
  }
  // A parent that still runs keeps all it reserved.
  if (holder?.inheritedFrom) holder.vector = neededOf(holder.vector, [holder, ...inside(holder.leaseId)]);
}

/**
 * @param {import('./profiles.js').ResourceVector} held
 * @param {object[]} users the operations that share it
 * @returns {import('./profiles.js').ResourceVector}
 */
function neededOf(held, users) {
  let asked = users.map(lease => lease.asked);
  if (asked.includes(undefined)) return held;
  return {
    ...held,
    ...Object.fromEntries(Object.keys(DIMENSIONS)
      .map(name => [name, Math.min(held[name] ?? 0, asked.reduce((sum, vector) => sum + (vector[name] ?? 0), 0))])),
    exclusive: held.exclusive.filter(key => asked.some(vector => vector.exclusive.includes(key))),
  };
}

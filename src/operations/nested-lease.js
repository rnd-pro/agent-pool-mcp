/**
 * An operation started inside the process tree of a running operation. Its parent already reserved capacity, so it
 * uses that reservation and never waits for the parent, which waits for it. The parent is proven by the ledger and
 * the process table: the requester is a live member of the tree a lease records. No environment value is trusted.
 *
 * Operations of one parent share its reservation. Nothing limits how many run at once: that is up to the parent.
 * The reservation outlives the parent while one of them still runs (passReservationOn).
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
 * @returns {{parent: object|null, starting: boolean}} `starting`: a process above it was granted a lease whose tree is
 *   not recorded yet, so the parent is not known for another moment
 */
export function parentLease(operations, holder, { table, host }) {
  let above = processesAbove(holder.pid, table);
  let leases = Object.values(operations).filter(lease => ACTIVE_STATES.includes(lease.state) && lease.host === host);
  let around = leases.filter(lease => lease.process
    && (treeMembers(lease.process, table).some(row => row.pid === holder.pid)
      || (lease.process.descendants ?? []).some(identity => above.has(identity.pid) && identityState(identity, table) === 'alive')));
  // An operation inside a nested one uses the reservation that one uses.
  let parent = around.find(lease => !lease.within) ?? operations[around[0]?.within];
  return {
    parent: parent ?? null,
    starting: !parent && leases.some(lease => lease.state === 'granted' && !lease.heldUntil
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
 * @param {{signals: import('./host-signals.js').HostSignals, policy: import('./profiles.js').HostResourcesPolicy, now: number}} context
 * @returns {{reuse: boolean, refusal: string|null}} without either it queues for its own lease
 */
export function nestedDecision(parent, { vector, nested }, equal, { signals, policy, now }) {
  let refuse = reason => ({
    reuse: false,
    refusal: `This runs inside operation ${parent.leaseId} (${parent.profile}) and would wait for it: ${reason}.`,
  });
  if (equal?.leaseId === parent.leaseId) return refuse('both have the same key');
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
 * @param {number} now
 * @returns {object}
 */
export function leaseWithin(parent, now) {
  return {
    within: parent.leaseId,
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
 * Keep the reservation of an operation that ended while operations inside it still run: one of them holds it from now
 * on, and the others use it there. The last one that ends gives it back.
 *
 * @param {Record<string, object>} operations changed in place; `ended` is no longer in it
 * @param {object} ended
 */
export function passReservationOn(operations, ended) {
  let [heir, ...others] = Object.values(operations)
    .filter(lease => lease.within === ended.leaseId && ACTIVE_STATES.includes(lease.state));
  if (!heir) return;
  heir.vector = ended.vector;
  heir.lane = ended.lane;
  heir.inheritedFrom = ended.leaseId;
  delete heir.within;
  for (let lease of others) lease.within = heir.leaseId;
}

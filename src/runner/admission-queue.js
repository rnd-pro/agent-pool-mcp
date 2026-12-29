/**
 * Durable, fair admission of agent processes: the one queue and limiter every Agent Pool launch path
 * reserves through. It lives in the slot ledger (slot-ledger.js), so the decision and the reservation
 * happen in one step under the ledger's cross-process lock:
 * - a slot is one agent process of any launcher; the host limit counts every live slot;
 * - host admission (host-admission.js) reads the actual CPU and memory load and the agent limit they
 *   leave, so heavy builds and other processes lower the limit; a slot reserved within the last minute
 *   counts its expected load as well, so a burst of launches cannot outrun the measurement;
 * - a refused request becomes a durable waiter; free slots go to waiters in order: priority, then the
 *   project with fewer running agents (fairness between projects), then the oldest request;
 * - a waiting task of a direct caller (no own queue) keeps its launch spec beside the ledger, so an Agent
 *   Pool restart adopts it and the task waits again instead of being lost;
 * - a caller with its own durable queue (the Portal board, `admission_id`) refreshes its waiter on each
 *   retry; a waiter not refreshed for WAITER_TTL_MS is dropped.
 *
 * @module agent-pool/runner/admission-queue
 */
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';

import { continueCapacityWait, endCapacityWait } from './capacity-wait.js';
import { ADMISSION_WAIT_CLASSES, admissionRefusal, evaluateHostAdmission } from './host-admission.js';
import { isShuttingDown } from './process-shutdown.js';
import { getSlotLedger, isLaunching } from './slot-ledger.js';
import { priorityOrdinal } from './priority.js';

export { priorityOrdinal };

/** A board waiter that was not refreshed for this long has left the queue. */
export const WAITER_TTL_MS = 5 * 60_000;

/** Event numbers of one adoption: a waiting task reports far fewer. */
const ADOPTION_EVENT_SPAN = 1_000_000;

/** Wakes in-process waiters when a slot is released, so they do not sleep until the next re-check. */
export const admissionEvents = new EventEmitter();
admissionEvents.setMaxListeners(0);

/**
 * @typedef {object} AdmissionRequest
 * @property {string} admissionId slot key (the board's admission id, or the task id)
 * @property {string|null} [project]
 * @property {unknown} [priority]
 * @property {string|null} [provider]
 * @property {string|null} [model]
 * @property {Array<{provider: string, model?: string|null}>} [fallbacks] the group's next profiles, for a limited `provider`
 * @property {number} [maxConcurrent] configured limit, 0 = off
 * @property {string|null} [groupKey] resource group of the run
 * @property {number|null} [groupLimit] its max_agents
 * @property {string|null} [taskId]
 * @property {boolean} [durable] a direct caller's task: the waiter keeps its spec and owner process
 */

function runningByProject(ledger) {
  let counts = new Map();
  for (let slot of Object.values(ledger.slots)) {
    let key = slot.project ?? null;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return counts;
}

/**
 * Order of two waiters: higher priority, then the project with fewer running agents, then the older
 * request, then the id (stable across processes and restarts).
 * @param {object} a
 * @param {object} b
 * @param {Map<string|null, number>} running
 * @returns {number}
 */
export function compareWaiters(a, b, running) {
  if (a.priority !== b.priority) return b.priority - a.priority;
  let ra = running.get(a.project ?? null) ?? 0;
  let rb = running.get(b.project ?? null) ?? 0;
  if (ra !== rb) return ra - rb;
  if (a.enqueuedAt !== b.enqueuedAt) return a.enqueuedAt - b.enqueuedAt;
  return a.admissionId < b.admissionId ? -1 : a.admissionId > b.admissionId ? 1 : 0;
}

// Drop board waiters that stopped refreshing. A durable task waiter whose owner process is gone stays
// for adoption, but it does not hold a place until a live process adopts it.
function liveWaiters(ledger, holder) {
  let live = [];
  for (let [id, waiter] of Object.entries(ledger.waiters)) {
    if (!waiter.durable) {
      if (holder.now - waiter.refreshedAt > WAITER_TTL_MS) delete ledger.waiters[id];
      else live.push(waiter);
      continue;
    }
    if (holder.isAlive(waiter.ownerPid, waiter.ownerHost)) live.push(waiter);
  }
  // Only waiters held back by capacity hold a place; one waiting for its provider window does not.
  return live.filter(waiter => ADMISSION_WAIT_CLASSES[waiter.reason] === 'resource');
}

function upsertWaiter(ledger, request, refusal, holder) {
  let previous = ledger.waiters[request.admissionId];
  let waiter = {
    admissionId: request.admissionId,
    project: request.project ?? null,
    priority: priorityOrdinal(request.priority),
    provider: request.provider ?? null,
    taskId: request.taskId ?? previous?.taskId ?? null,
    durable: Boolean(request.durable),
    ownerPid: request.durable ? holder.pid : null,
    ownerHost: request.durable ? holder.host : null,
    enqueuedAt: previous?.enqueuedAt ?? holder.now,
    refreshedAt: holder.now,
    reason: refusal.reason,
    message: refusal.message,
    attempts: (previous?.attempts ?? 0) + 1,
    ...(previous?.adoptions ? { adoptions: previous.adoptions } : {}),
    // A caller with its own durable queue keeps the record there.
    ...(request.durable ? {
      capacityWait: continueCapacityWait(previous?.capacityWait, refusal, holder.now, { kind: 'agent' }),
    } : {}),
  };
  ledger.waiters[request.admissionId] = waiter;
  return waiter;
}

/**
 * Decide and reserve in one step (call inside a ledger transaction).
 * @param {{slots: object, waiters: object}} ledger
 * @param {AdmissionRequest} request
 * @param {{pid: number, host: string, generation: string, now: number, isAlive: Function}} holder
 * @param {(runningTaskCount: number, launchingTaskCount: number) => ReturnType<typeof evaluateHostAdmission>} evaluate
 * @returns {{admitted: true, slot: object, load: object|null, capacityWait?: import('./capacity-wait.js').CapacityWait} | ({admitted: false, position?: number, existingTaskId?: string, capacityWait?: import('./capacity-wait.js').CapacityWait} & import('./host-admission.js').AdmissionRefusal)}
 */
export function decideAdmission(ledger, request, holder, evaluate) {
  let existing = ledger.slots[request.admissionId];
  if (existing) {
    // A board retry has a fresh proposed task id. Only the original task owns the slot.
    if (request.taskId && existing.taskId !== request.taskId) {
      let sameProject = (existing.project ?? null) === (request.project ?? null);
      return {
        admitted: false,
        ...admissionRefusal('queued', 'This admission is already in use. Task not started.', { now: holder.now }),
        ...(sameProject && existing.taskId ? { existingTaskId: existing.taskId } : {}),
      };
    }
    delete ledger.waiters[request.admissionId];
    return {
      admitted: true,
      slot: existing,
      load: null,
    };
  }
  let waiters = liveWaiters(ledger, holder);
  let slots = Object.values(ledger.slots);
  let running = slots.length;
  let launching = slots.filter(slot => isLaunching(slot.reservedAt, holder.now)).length;
  let ended = endCapacityWait(ledger.waiters[request.admissionId]?.capacityWait, holder.now);
  let refuse = (refusal) => {
    let capacityWait = ended;
    if (refusal.terminal) delete ledger.waiters[request.admissionId];
    else capacityWait = upsertWaiter(ledger, request, refusal, holder).capacityWait;
    return {
      admitted: false,
      ...refusal,
      ...(capacityWait ? { capacityWait } : {}),
    };
  };
  if (request.groupKey && Number.isFinite(request.groupLimit) && request.groupLimit >= 0) {
    let inGroup = slots.filter(slot => slot.groupKey === request.groupKey).length;
    if (inGroup >= request.groupLimit) {
      return refuse(admissionRefusal('group_capacity',
        `⚠️ Resource group \`${request.groupKey}\` is at capacity (${inGroup}/${request.groupLimit} active tasks). Task not started; it can start when a task in the group ends.`,
        {
          limit: {
            metric: 'group_agents',
            actual: inGroup,
            limit: request.groupLimit,
          },
          now: holder.now,
        }));
    }
  }
  // The shutdown can begin while this request waits for the ledger: it stays a waiter for the next start.
  if (isShuttingDown()) {
    return refuse(admissionRefusal('queued', '⏸️ Agent Pool is shutting down. Task not started; it waits for the next start.', {
      now: holder.now,
    }));
  }
  let decision = evaluate(running, launching);
  if (!decision.admitted) return refuse(decision);
  let limits = [
    decision.load?.parallelLimit,
    request.maxConcurrent > 0 ? request.maxConcurrent : null,
  ].filter(Number.isFinite);
  let free = limits.length ? Math.min(...limits) - running : Infinity;
  let self = {
    admissionId: request.admissionId,
    project: request.project ?? null,
    priority: priorityOrdinal(request.priority),
    enqueuedAt: ledger.waiters[request.admissionId]?.enqueuedAt ?? holder.now,
  };
  let projects = runningByProject(ledger);
  let ahead = waiters.filter(waiter => waiter.admissionId !== request.admissionId
    && compareWaiters(waiter, self, projects) < 0);
  if (ahead.length >= free) {
    return {
      ...refuse(admissionRefusal('queued',
        `⏸️ ${ahead.length} waiting ${ahead.length === 1 ? 'request is' : 'requests are'} ahead in the admission order (priority, then the project with fewer running agents, then the oldest). Task not started; it starts when its turn comes.`,
        {
          load: decision.load,
          limit: {
            metric: 'requests_ahead',
            actual: ahead.length,
            limit: free,
          },
          now: holder.now,
        })),
      position: ahead.length + 1,
    };
  }
  let slot = {
    admissionId: request.admissionId,
    groupKey: request.groupKey ?? null,
    project: request.project ?? null,
    priority: self.priority,
    leaseEpoch: 0,
    status: 'reserved',
    pid: holder.pid,
    host: holder.host,
    generation: holder.generation,
    taskId: request.taskId ?? null,
    reservedAt: holder.now,
    updatedAt: holder.now,
  };
  ledger.slots[request.admissionId] = slot;
  delete ledger.waiters[request.admissionId];
  return {
    admitted: true,
    slot,
    load: decision.load,
    ...(ended ? { capacityWait: ended } : {}),
  };
}

/**
 * The decision for the first profile whose provider has no limit: a used-up one passes the start on to the
 * next. While every one waits, the refusal of the one that resets first.
 *
 * @param {Array<{provider: string|null}>} profiles in the group's order
 * @param {(profile: {provider: string|null}) => ReturnType<typeof evaluateHostAdmission>} decide
 * @returns {ReturnType<typeof evaluateHostAdmission>}
 */
function firstAvailable([primary, ...fallbacks], decide) {
  let decision = decide(primary);
  for (let profile of fallbacks) {
    if (decision.admitted || decision.waitClass !== 'quota') return decision;
    let next = decide(profile);
    if (!next.terminal && (next.admitted || next.waitClass !== 'quota' || next.until < decision.until)) decision = next;
  }
  return decision;
}

/**
 * Ask for one agent slot now. Admitted: the slot is reserved (redeemed at spawn, released at the task's
 * end). Refused: the request is a waiter, ordered against every other launcher's waiters.
 * @param {AdmissionRequest} request
 * @param {object} [options]
 * @param {import('./slot-ledger.js').SlotLedger} [options.ledger]
 * @param {(options: object) => ReturnType<typeof evaluateHostAdmission>} [options.evaluate] injectable for tests
 * @returns {Promise<ReturnType<typeof decideAdmission>>}
 */
export async function admitAgent(request, { ledger = getSlotLedger(), evaluate = evaluateHostAdmission } = {}) {
  try {
    return await ledger.transaction((data, holder) => decideAdmission(data, request, holder,
      (runningTaskCount, launchingTaskCount) => firstAvailable([request, ...(request.fallbacks ?? [])], profile => evaluate({
        runningTaskCount,
        launchingTaskCount,
        maxConcurrent: request.maxConcurrent ?? 0,
        provider: profile.provider ?? null,
        model: profile.model ?? null,
        now: holder.now,
      }))));
  } catch (error) {
    // Lock contention is a short resource wait, never a failure.
    return {
      admitted: false,
      ...admissionRefusal('queued', `⏸️ The admission ledger is busy (${error.code ?? error.message}). Task not started; it retries shortly.`),
    };
  }
}

/**
 * @param {string} admissionId
 * @param {string} taskId
 * @returns {Promise<void>}
 */
export async function releaseUnstarted(admissionId, taskId) {
  let ledger = getSlotLedger();
  let released = await ledger.transaction((data, holder) => {
    let slot = data.slots[admissionId];
    let waiter = data.waiters[admissionId];
    if (slot?.status === 'reserved' && slot.taskId === taskId
      && slot.generation === holder.generation) {
      delete data.slots[admissionId];
    } else if (waiter?.taskId === taskId && (!waiter.durable
      || (waiter.ownerPid === holder.pid && waiter.ownerHost === holder.host))) {
      delete data.waiters[admissionId];
    } else {
      return false;
    }
    removeWaiterSpec(admissionId, { ledger });
    return true;
  });
  if (released) admissionEvents.emit('released', admissionId);
}

/**
 * @param {string} admissionId
 * @param {string} taskId
 * @param {() => void} register
 * @returns {Promise<void>}
 */
export async function registerAdmission(admissionId, taskId, register) {
  try {
    register();
  } catch (error) {
    await releaseUnstarted(admissionId, taskId);
    throw error;
  }
}

/**
 * Release an admitted slot and wake in-process waiters.
 * @param {string} admissionId
 * @param {{ledger?: import('./slot-ledger.js').SlotLedger}} [options]
 */
export async function releaseAgent(admissionId, { ledger = getSlotLedger() } = {}) {
  let result = await ledger.release({ admissionId }).catch(() => ({ released: false }));
  admissionEvents.emit('released', admissionId);
  return result;
}

/**
 * Leave the queue (a cancelled waiting task).
 * @param {string} admissionId
 * @param {{ledger?: import('./slot-ledger.js').SlotLedger}} [options]
 */
export async function withdrawWaiter(admissionId, { ledger = getSlotLedger() } = {}) {
  await ledger.transaction((data) => {
    delete data.waiters[admissionId];
  }).catch(() => {});
  removeWaiterSpec(admissionId, { ledger });
}

function specPath(ledger, admissionId) {
  return path.join(ledger.dir, 'waiting-tasks', `${encodeURIComponent(admissionId)}.json`);
}

/**
 * Keep the launch spec of a direct caller's waiting task beside the ledger.
 * @param {string} admissionId
 * @param {{tool: string, args: object, taskId: string}} spec
 * @param {{ledger?: import('./slot-ledger.js').SlotLedger}} [options]
 */
export function writeWaiterSpec(admissionId, spec, { ledger = getSlotLedger() } = {}) {
  let file = specPath(ledger, admissionId);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(`${file}.tmp`, JSON.stringify(spec), { mode: 0o600 });
  fs.renameSync(`${file}.tmp`, file);
}

/**
 * @param {string} admissionId
 * @param {{ledger?: import('./slot-ledger.js').SlotLedger}} [options]
 */
export function removeWaiterSpec(admissionId, { ledger = getSlotLedger() } = {}) {
  fs.rmSync(specPath(ledger, admissionId), { force: true });
}

/**
 * After a restart: take over the durable waiters whose owner process is gone and hand each spec to
 * `resume` once (the adopting process becomes the owner in the same ledger step). `eventSeq` is where the task's
 * event numbers go on: above those of every earlier process, so a consumer that drops repeated events takes them.
 * @param {(spec: {tool: string, args: object, taskId: string}, adoption: {eventSeq: number}) => Promise<unknown>|unknown} resume
 * @param {{ledger?: import('./slot-ledger.js').SlotLedger}} [options]
 * @returns {Promise<string[]>} adopted admission ids
 */
export async function adoptOrphanWaiters(resume, { ledger = getSlotLedger() } = {}) {
  // Without a kept launch spec there is nothing to adopt: a start does not touch the ledger then.
  if (!fs.existsSync(path.join(ledger.dir, 'waiting-tasks'))) return [];
  let adopted = await ledger.transaction((data, holder) => {
    let ids = new Map();
    for (let waiter of Object.values(data.waiters)) {
      if (!waiter.durable || holder.isAlive(waiter.ownerPid, waiter.ownerHost)) continue;
      waiter.ownerPid = holder.pid;
      waiter.ownerHost = holder.host;
      waiter.adoptions = (waiter.adoptions ?? 0) + 1;
      ids.set(waiter.admissionId, waiter.adoptions * ADOPTION_EVENT_SPAN);
    }
    return ids;
  });
  for (let [admissionId, eventSeq] of adopted) {
    let spec;
    try {
      spec = JSON.parse(fs.readFileSync(specPath(ledger, admissionId), 'utf8'));
    } catch {
      await withdrawWaiter(admissionId, { ledger });
      continue;
    }
    await resume(spec, {
      eventSeq,
    });
  }
  return [...adopted.keys()];
}

/**
 * The queue as Agent Pool sees it: running slots per project and the waiters in admission order.
 * @param {{ledger?: import('./slot-ledger.js').SlotLedger}} [options]
 */
export async function admissionQueueSnapshot({ ledger = getSlotLedger() } = {}) {
  return ledger.transaction((data, holder) => {
    let projects = runningByProject(data);
    let waiters = Object.values(data.waiters)
      .filter(waiter => waiter.durable || holder.now - waiter.refreshedAt <= WAITER_TTL_MS)
      .sort((a, b) => compareWaiters(a, b, projects))
      .map((waiter, index) => ({
        position: index + 1,
        admissionId: waiter.admissionId,
        taskId: waiter.taskId,
        project: waiter.project,
        priority: waiter.priority,
        reason: waiter.reason,
        waitClass: ADMISSION_WAIT_CLASSES[waiter.reason] ?? null,
        since: waiter.enqueuedAt,
        attempts: waiter.attempts,
        orphaned: waiter.durable && !holder.isAlive(waiter.ownerPid, waiter.ownerHost),
      }));
    return {
      running: Object.keys(data.slots).length,
      runningByProject: Object.fromEntries([...projects].map(([key, count]) => [key ?? '', count])),
      waiters,
    };
  });
}

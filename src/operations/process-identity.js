/**
 * Process start identity and owned process trees. A recorded process is "the same process" only while its
 * PID, start time (within START_TOLERANCE_MS) and program name all match: a PID alone never proves
 * ownership, because the system reuses PIDs. The start time comes from `ps -o lstart=`, which works on macOS
 * and Linux without root. It is absolute: an elapsed time would shift by the time a loaded host needs for `ps`,
 * and a live process would look like another one.
 *
 * Only names, sizes and times are read from the process table, never command lines or environments.
 *
 * @module agent-pool/operations/process-identity
 */
import { execFileSync } from 'node:child_process';
import path from 'node:path';

import { createSeatbeltProbe } from '../isolation/sandbox/seatbelt-probe.js';

/** Start times have a 1 s resolution, and Linux derives them from the uptime. */
export const START_TOLERANCE_MS = 3000;

/**
 * @typedef {object} ProcessRow
 * @property {number} pid
 * @property {number} ppid
 * @property {number} pgid
 * @property {number} startedAt epoch ms
 * @property {number} rssKb
 * @property {number} cpuPct
 * @property {number} cpuSeconds
 * @property {string} name program basename
 */

/**
 * @typedef {object} ProcessIdentity
 * @property {number} pid
 * @property {number} startedAt
 * @property {string} name
 */

/**
 * @typedef {object} ProcessTable
 * @property {number} readAt when the read began; a process recorded later may be missing
 * @property {Map<number, ProcessRow>} rows
 */

/**
 * `[[dd-]hh:]mm:ss.cc` cumulative CPU time to seconds.
 * @param {string} text
 * @returns {number}
 */
function parseCpuTime(text) {
  let [days, clock] = text.includes('-') ? text.split('-') : ['0', text];
  let seconds = clock.split(':').map(Number).reduce((total, part) => total * 60 + part, 0);
  return seconds + Number(days) * 86400;
}

const COLUMNS = 'pid=,ppid=,pgid=,lstart=,rss=,pcpu=,time=,comm=';

const START_REFUSED = new Set(['EPERM', 'EACCES']);
const probeSandbox = createSeatbeltProbe();

function insideSandbox() {
  try {
    return probeSandbox().reason === 'already-sandboxed';
  } catch {
    return false;
  }
}

function refusedStart(cause, sandboxed) {
  let reason = sandboxed
    ? 'the sandbox of this run does not allow `ps`'
    : `the operating system refused to start \`ps\` (${cause.code})`;
  return Object.assign(new Error(`The process list cannot be read: ${reason}. A repeat gives the same result. `
    + `Report this step as not performed and hand it to the orchestrator${sandboxed ? ' or to a run outside the sandbox' : ''}.`, { cause }), {
    code: cause.code,
  });
}

/**
 * Run `ps`. A start that the system refuses throws an error that names the refusing layer and keeps the code.
 * @param {string} command
 * @param {string[]} args
 * @param {object} [options]
 * @param {number} [options.timeout]
 * @param {(command: string, args: string[], options: object) => string} [options.exec]
 * @param {() => boolean} [options.sandboxed] whether this process is known to run in a sandbox
 * @returns {string}
 */
export function runPs(command, args, {
  timeout = 5000,
  exec = execFileSync,
  sandboxed = insideSandbox,
} = {}) {
  try {
    return exec(command, args, {
      encoding: 'utf8',
      timeout,
      // A `ps` that hangs can also ignore SIGTERM, and this call blocks the caller until it has ended.
      killSignal: 'SIGKILL',
      maxBuffer: 16 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'ignore'],
      // `lstart` is local time in the words of the locale: fix both for the parser.
      env: {
        ...process.env,
        LC_ALL: 'C',
        TZ: 'UTC0',
      },
    });
  } catch (error) {
    throw START_REFUSED.has(error.code) ? refusedStart(error, sandboxed()) : error;
  }
}

/**
 * Parse the COLUMNS of `ps`, with start times such as `Wed Dec 16 11:08:27 2026` in UTC.
 * @param {string} text
 * @param {number} readAt
 * @returns {ProcessTable}
 */
export function parseProcessTable(text, readAt) {
  let rows = new Map();
  for (let line of String(text).split('\n')) {
    let match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+\w{3}\s+(\w{3}\s+\d+\s+[\d:]+\s+\d{4})\s+(\d+)\s+([\d.]+)\s+(\S+)\s+(.+?)\s*$/.exec(line);
    if (!match) continue;
    let pid = Number(match[1]);
    rows.set(pid, {
      pid,
      ppid: Number(match[2]),
      pgid: Number(match[3]),
      startedAt: Date.parse(`${match[4]} UTC`),
      rssKb: Number(match[5]),
      cpuPct: Number(match[6]),
      cpuSeconds: parseCpuTime(match[7]),
      name: path.basename(match[8]),
    });
  }
  return {
    readAt,
    rows,
  };
}

/**
 * Count instances of this executable outside the reporting process, for display only.
 * Neither count proves ownership.
 * @param {string} program basename of the executable
 * @param {{has: (pid: number) => boolean}} tracked locally tracked children
 * @param {{run?: (command: string, args: string[]) => string}} [options]
 * @returns {{total: number, external: number}}
 */
export function readProgramCounts(program, tracked, { run = runPs } = {}) {
  let pids = new Set();
  for (let line of run('ps', ['-axo', 'pid=,comm=']).split('\n')) {
    let match = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
    if (match && path.basename(match[2]) === program) pids.add(Number(match[1]));
  }
  pids.delete(process.pid);
  let external = 0;
  for (let pid of pids) if (!tracked.has(pid)) external++;
  return { total: pids.size, external };
}

/**
 * Read the host process table once (names only).
 * @param {{now?: () => number, run?: (command: string, args: string[]) => string}} [options]
 * @returns {ProcessTable}
 */
export function readProcessTable({
  now = Date.now,
  run = runPs,
} = {}) {
  let readAt = now();
  return parseProcessTable(run('ps', ['-axo', COLUMNS]), readAt);
}

/**
 * The start identity of one process, read from the process table, or null when no such process runs.
 * @param {number} pid
 * @param {{now?: () => number, run?: (command: string, args: string[]) => string}} [options]
 * @returns {ProcessIdentity|null}
 */
export function readProcessIdentity(pid, {
  now = Date.now,
  run = runPs,
} = {}) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  let readAt = now();
  let text;
  try {
    text = run('ps', ['-o', COLUMNS, '-p', String(pid)]);
  } catch {
    return null;
  }
  let row = parseProcessTable(text, readAt).rows.get(pid);
  return row ? identityOf(row) : null;
}

/**
 * Does a process with this PID exist (any owner)? Used only to confirm that a PID missing from a process
 * table read a moment ago is really gone; never as proof of identity.
 * @param {number} pid
 * @returns {boolean}
 */
export function processExists(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/**
 * Has this process ended while its parent has not collected it yet? Its PID still exists then, for as long as
 * the parent is busy. Read from the process state, not from the name, which a running process can choose.
 * @param {number} pid
 * @returns {boolean} false also when the state cannot be read
 */
export function isDefunct(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    let [, shown, state] = /^\s*(\d+)\s+(\S)/.exec(runPs('ps', ['-o', 'pid=,stat=', '-p', String(pid)], { timeout: 1000 })) ?? [];
    return Number(shown) === pid && state === 'Z';
  } catch {
    return false;
  }
}

/**
 * @param {ProcessRow} row
 * @returns {ProcessIdentity}
 */
export function identityOf(row) {
  return {
    pid: row.pid,
    startedAt: row.startedAt,
    name: row.name,
  };
}

/**
 * Is the recorded identity the process now in the table?
 * - `alive`: same PID, start time and name;
 * - `gone`: no process with that PID;
 * - `reused`: a different process holds the PID now (never signal it).
 *
 * @param {ProcessIdentity|null|undefined} identity
 * @param {ProcessTable} table
 * @returns {'alive'|'gone'|'reused'|'unknown'}
 */
export function identityState(identity, table) {
  if (!identity || !Number.isInteger(identity.pid)) return 'unknown';
  let row = table.rows.get(identity.pid);
  if (!row) return 'gone';
  if (Math.abs(row.startedAt - identity.startedAt) > START_TOLERANCE_MS || row.name !== identity.name) return 'reused';
  return 'alive';
}

/**
 * Was the root's PID (which is also its group ID) taken by another process after the root ended? The system
 * frees a group ID only when no member is left, so a different leader under that ID means none of the
 * group's current rows and none of that PID's children belong to the operation. A root may rename itself after
 * it was recorded (`npm` does as it starts), so with the exact start time it is the same process under any name.
 *
 * @param {{rootPid: number, pgid: number, startedAt: number, name: string}} tree
 * @param {ProcessTable} table
 * @returns {boolean}
 */
export function rootReused(tree, table) {
  let row = table.rows.get(tree.rootPid);
  if (!row || row.startedAt === tree.startedAt) return false;
  return Math.abs(row.startedAt - tree.startedAt) > START_TOLERANCE_MS || row.name !== tree.name;
}

/**
 * The live members of an operation's tree: the root's process group and every descendant of the root
 * (descendants may move to their own group, as a browser launcher does). A row counts only when it started
 * after the root (minus the tolerance), so an unrelated older process is never included, and nothing counts
 * through a root PID that another process reuses.
 *
 * @param {{rootPid: number, pgid: number, startedAt: number, name: string}} tree
 * @param {ProcessTable} table
 * @returns {ProcessRow[]}
 */
export function treeMembers(tree, table) {
  let earliest = tree.startedAt - START_TOLERANCE_MS;
  let members = new Map();
  if (rootReused(tree, table)) return [];
  for (let row of table.rows.values()) {
    if (row.pgid === tree.pgid && row.startedAt >= earliest) members.set(row.pid, row);
  }
  let children = new Map();
  for (let row of table.rows.values()) {
    if (!children.has(row.ppid)) children.set(row.ppid, []);
    children.get(row.ppid).push(row);
  }
  let queue = [tree.rootPid, ...members.keys()];
  while (queue.length) {
    let pid = queue.shift();
    for (let child of children.get(pid) ?? []) {
      if (members.has(child.pid) || child.startedAt < earliest) continue;
      members.set(child.pid, child);
      queue.push(child.pid);
    }
  }
  return [...members.values()];
}

/**
 * What `signalOwnedTree` reaches: the live members, and the recorded descendants in groups of their own that still run
 * after the root ended.
 * @param {{rootPid: number, pgid: number, startedAt: number, name: string, descendants?: ProcessIdentity[]}} tree
 * @param {ProcessTable} table
 * @returns {number}
 */
export function ownedProcessCount(tree, table) {
  let pids = new Set(treeMembers(tree, table).map(row => row.pid));
  for (let identity of tree.descendants ?? []) {
    if (identityState(identity, table) === 'alive') pids.add(identity.pid);
  }
  return pids.size;
}

/**
 * Usage of a tree at one sample: summed RSS, CPU percent and CPU seconds of its live members.
 * @param {ProcessRow[]} members
 * @returns {{processes: number, rssMb: number, cpuPct: number, cpuSeconds: number}}
 */
export function treeUsage(members) {
  return {
    processes: members.length,
    rssMb: members.reduce((sum, row) => sum + row.rssKb, 0) / 1024,
    cpuPct: members.reduce((sum, row) => sum + row.cpuPct, 0),
    cpuSeconds: members.reduce((sum, row) => sum + row.cpuSeconds, 0),
  };
}

/**
 * The members of the root's group, read while the root runs or at the moment it was collected: they prove later that
 * the group is still the same one.
 * @param {{rootPid: number, pgid: number, startedAt: number, name: string}} tree
 * @param {ProcessTable} table
 * @returns {ProcessIdentity[]}
 */
export function groupMembers(tree, table) {
  return treeMembers(tree, table).filter(row => row.pgid === tree.pgid && row.pid !== tree.rootPid).map(identityOf);
}

/**
 * Is the group under the root's PID proven to be the operation's own? By the root itself, or by a recorded member that
 * is still in it: the system gives a group ID to another group only when no member is left. Without a proof it may be
 * a stranger's group.
 * @param {{rootPid: number, pgid: number, startedAt: number, name: string, groupMembers?: ProcessIdentity[]}} tree
 * @param {ProcessTable} table
 * @returns {boolean}
 */
export function ownsGroup(tree, table) {
  if (table.rows.has(tree.rootPid)) return !rootReused(tree, table);
  return (tree.groupMembers ?? []).some(identity => identityState(identity, table) === 'alive'
    && table.rows.get(identity.pid).pgid === tree.pgid);
}

/**
 * Signal an owned tree: its process group when it is proven to be its own (ownsGroup), then each recorded descendant that is still the same process
 * (identity check) and got no signal with the group. Read `table` right before the call. Returns what was signalled; never throws.
 *
 * @param {{rootPid: number, pgid: number, startedAt: number, name: string, descendants?: ProcessIdentity[], groupMembers?: ProcessIdentity[]}} tree
 * @param {NodeJS.Signals} signal
 * @param {ProcessTable} table
 * @param {{kill?: (pid: number, signal: NodeJS.Signals) => void}} [options]
 * @returns {{group: boolean, descendants: number[]}}
 */
export function signalOwnedTree(tree, signal, table, { kill = (pid, sig) => process.kill(pid, sig) } = {}) {
  let result = {
    group: false,
    descendants: [],
  };
  let earliest = tree.startedAt - START_TOLERANCE_MS;
  let groupAlive = [...table.rows.values()].some(row => row.pgid === tree.pgid && row.startedAt >= earliest);
  if (groupAlive && ownsGroup(tree, table)) {
    try {
      kill(-tree.pgid, signal);
      result.group = true;
    } catch {
      // the group ended between the read and the signal
    }
  }
  for (let identity of tree.descendants ?? []) {
    let row = table.rows.get(identity.pid);
    if (!row || (result.group && row.pgid === tree.pgid) || identityState(identity, table) !== 'alive') continue;
    try {
      kill(row.pgid === row.pid ? -row.pid : row.pid, signal);
      result.descendants.push(identity.pid);
    } catch {
      // gone already
    }
  }
  return result;
}

/**
 * Is any member of the process group still alive? The group ID of a spawned process is its PID.
 * @param {number} pid
 * @returns {boolean}
 */
export function groupAlive(pid) {
  try {
    process.kill(-pid, 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/**
 * The end of one recorded process: ended, alive or unknown. A process that is only a zombie has ended.
 * @param {{pid: number, identity: object|null, exists: boolean}} target
 * @param {object} table
 * @param {(pid: number) => boolean} isGroupAlive
 * @returns {{pid: number, state: 'ended'|'alive'|'unknown', startedAt: number|null}}
 */
export function processEnd(target, table, isGroupAlive = groupAlive) {
  let startedAt = target.identity?.startedAt ?? null;
  let name = target.identity?.name ?? null;
  if (!target.identity) {
    return { pid: target.pid, state: target.exists ? 'unknown' : 'ended', startedAt, name };
  }
  let state = identityState(target.identity, table);
  if (state === 'unknown') return { pid: target.pid, state: 'unknown', startedAt, name };
  let rootEnded = state !== 'alive' || isDefunct(target.pid);
  if (rootEnded) return { pid: target.pid, state: isGroupAlive(target.pid) ? 'alive' : 'ended', startedAt, name };
  return { pid: target.pid, state: 'alive', startedAt, name };
}

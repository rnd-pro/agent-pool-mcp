#!/usr/bin/env node
/**
 * `agent-pool op run|status|cancel`: queue a shell operation (test suite, build, install, browser run,
 * render, dev server) for host capacity, run it in its own process group, and release on exit.
 *
 *   agent-pool op run --profile heavy-test --task T-1 --label "unit suite" --timeout 600 -- npm test
 *   agent-pool op attach <share-key> [--task <id>] [--project <name>] -- <command> [args...]
                            run a command as a consumer of a running shared service
  agent-pool op status [--json] [--history 20]
 *   agent-pool op cancel <leaseId>
 *
 * A Claude Code agent starts `op run` as a background command and ends its turn; the harness wakes it when
 * the process exits, so no model turn is spent while the operation waits or runs. The wrapper's own
 * messages go to stderr with the `[agent-pool op]` prefix; the command's output passes through.
 *
 * @module agent-pool/operations/cli
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { SlotLedger } from '../runner/slot-ledger.js';
import { getPortalStatePath } from '../runtime/paths.js';
import { priorityOrdinal } from '../runner/priority.js';
import { adoptRunHost } from '../runner/shell-environment.js';
import { commandWorkers, limitWorkers } from './command-classes.js';
import { OperationLedger } from './operation-ledger.js';
import { runOperation } from './operation-runner.js';
import { assumedCpuShare } from './profiles.js';
import { stopOrphanedTree } from './tree-cleanup.js';
import { attachOperation, EXIT_NO_SERVICE } from './shared-services.js';
import { readProcessTable } from './process-identity.js';

const PREFIX = '[agent-pool op]';

const USAGE = `Usage:
  agent-pool op run [options] -- <command> [args...]
    --profile <name>        light-test, heavy-test, cli-e2e, build, native-build, browser, install, render, dev-server (default light-test)
    --project <name>        --task <id>   --agent <id>   --run <id>   --label <text>
    --priority <p>          low, normal, high, critical or a number (default normal)
    --nested                an operation of a running parent (ranks above new work); inside the parent's own process
                            tree it uses the parent's lease, and this asks for more beside it when that is too small;
                            that wait ends with exit 2 after the aging limit (5 minutes by default)
    --key <key>             idempotency key: a repeat waits for or returns the same operation
    --retryable             the caller may retry this command; refused without a stable --key
    --parallel <n>          internal parallelism (counts as n cores); without it, what the command says
    --cpu <n> --ram-mb <n> --gpu <0|1> --disk-mb <n> --exclusive <k1,k2>   refine the profile's vector
    --ports <p1,p2>         ports the operation listens on (shown in the registry)
    --share <key>           a service other tasks attach to (op attach); started once per key
    --lifetime <task|manual>  a manual service is never stopped automatically (default task)
    --idle-timeout <s>      a task service stops after this long without consumers
    --timeout <s>           execution limit, counted from the process start (queue time excluded)
    --cleanup-grace <s>     time for leftovers of the tree to end before SIGKILL (default 10)
    --queue-notice <s>      report "still waiting" this often (default 300)
    --isolation <mode>      standard, isolated or sandbox: raises the profile's mode, never lowers it
    --real-cli              runs a real external CLI (a test with one requires sandbox)
    --risky                 a risky operation (requires sandbox)
    --ledger-dir <dir>      ledger directory (default AGENT_POOL_LEDGER_DIR or the Portal state home)
    --summary-file <file>   write the result as JSON
  agent-pool op attach <share-key> [--task <id>] [--project <name>] -- <command> [args...]
                            run a command as a consumer of a running shared service
  agent-pool op status [--json] [--history <n>] [--ledger-dir <dir>]
  agent-pool op cancel <leaseId> [--ledger-dir <dir>]`;

const VALUE_FLAGS = new Set([
  'profile',
  'project',
  'task',
  'agent',
  'run',
  'label',
  'priority',
  'key',
  'parallel',
  'cpu',
  'ram-mb',
  'gpu',
  'disk-mb',
  'exclusive',
  'ports',
  'timeout',
  'cleanup-grace',
  'queue-notice',
  'ledger-dir',
  'summary-file',
  'history',
  'share',
  'lifetime',
  'idle-timeout',
  'isolation',
]);

/**
 * @param {string[]} args
 * @returns {{flags: Record<string, string|boolean>, positional: string[], command: string[]}}
 */
export function parseOpArgs(args) {
  let flags = {};
  let positional = [];
  let command = [];
  for (let index = 0; index < args.length; index++) {
    let arg = args[index];
    if (arg === '--') {
      command = args.slice(index + 1);
      break;
    }
    if (arg.startsWith('--')) {
      let [name, inline] = arg.slice(2).split(/=(.*)/s);
      if (VALUE_FLAGS.has(name)) {
        let value = inline ?? args[index + 1];
        if (inline === undefined) index += 1;
        if (value === undefined) throw new Error(`--${name} needs a value`);
        flags[name] = value;
      } else flags[name] = true;
      continue;
    }
    positional.push(arg);
  }
  return {
    flags,
    positional,
    command,
  };
}

function numberFlag(flags, name) {
  if (flags[name] === undefined) return undefined;
  let value = Number(flags[name]);
  if (!Number.isFinite(value) || value < 0) throw new Error(`--${name} must be a non-negative number`);
  return value;
}

function listFlag(flags, name) {
  return flags[name] === undefined ? undefined : String(flags[name]).split(',').map(item => item.trim()).filter(Boolean);
}

/**
 * @param {Record<string, string|boolean>} flags
 * @returns {OperationLedger}
 */
function ledgerFrom(flags) {
  let dir = typeof flags['ledger-dir'] === 'string'
    ? path.resolve(flags['ledger-dir'])
    : process.env.AGENT_POOL_LEDGER_DIR || getPortalStatePath('agent-pool-ledger');
  return new OperationLedger({ ledger: new SlotLedger({ dir }) });
}

function say(message) {
  process.stderr.write(`${PREFIX} ${message}\n`);
}

function seconds(ms) {
  return Number.isFinite(ms) ? `${(ms / 1000).toFixed(1)}s` : '-';
}

function describeWait(wait) {
  if (!wait) return 'waiting';
  let code = wait.reason === 'metric_unknown' ? `metric_unknown:${wait.dimension}` : wait.reason;
  return `${code} (position ${wait.position}): ${wait.detail}`;
}

/**
 * How many cores the workers of a command take. A runner that is not told how many to start gets a share of the host,
 * and where it has an option for it, that number as its limit.
 *
 * @param {Record<string, string|boolean>} flags
 * @param {string[]} command
 * @param {OperationLedger} operations
 * @returns {{parallel: number|undefined, argv: string[]}}
 */
function commandParallelism(flags, command, operations) {
  let stated = numberFlag(flags, 'parallel') ?? numberFlag(flags, 'cpu');
  let { workers, assumed } = commandWorkers(command) ?? { workers: undefined, assumed: 0 };
  if (!assumed) {
    return {
      parallel: numberFlag(flags, 'parallel') ?? workers,
      argv: command,
    };
  }
  let share = Math.max(1, Math.floor(stated ?? assumedCpuShare(operations.policy(), operations.signals().cpu.count)));
  let limited = assumed > share ? limitWorkers(command, share) : null;
  if (assumed > share) {
    say(limited
      ? `the command does not state its workers: limited to ${share}`
      : `the command does not state its workers and cannot be told here: ${share} cores are reserved, it may start more`);
  }
  return {
    parallel: numberFlag(flags, 'parallel') ?? Math.max(workers, Math.min(assumed, share)),
    argv: limited ?? command,
  };
}

/**
 * @param {Record<string, string|boolean>} flags
 * @param {string[]} command
 * @param {NodeJS.ProcessEnv} env
 * @returns {Promise<number>} exit status
 */
async function runCommand(flags, command, env) {
  if (!command.length) throw new Error('op run needs a command after --');
  let operations = ledgerFrom(flags);
  let controller = new AbortController();
  let onSignal = (signal) => {
    say(`${signal} received: stopping the operation`);
    controller.abort();
  };
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);
  process.once('SIGHUP', onSignal);
  let timeout = numberFlag(flags, 'timeout');
  let grace = numberFlag(flags, 'cleanup-grace');
  let notice = numberFlag(flags, 'queue-notice');
  let idle = numberFlag(flags, 'idle-timeout');
  let { parallel, argv } = commandParallelism(flags, command, operations);
  let result = await runOperation({
    argv,
    namedArgv: command,
    env,
    profile: typeof flags.profile === 'string' ? flags.profile : 'light-test',
    overrides: {
      parallel,
      cpu: numberFlag(flags, 'cpu'),
      ramMb: numberFlag(flags, 'ram-mb'),
      gpu: numberFlag(flags, 'gpu'),
      diskMb: numberFlag(flags, 'disk-mb'),
      exclusive: listFlag(flags, 'exclusive'),
    },
    project: typeof flags.project === 'string' ? flags.project : path.basename(process.cwd()),
    taskId: typeof flags.task === 'string' ? flags.task : null,
    agentId: typeof flags.agent === 'string' ? flags.agent : null,
    runId: typeof flags.run === 'string' ? flags.run : null,
    label: typeof flags.label === 'string' ? flags.label : null,
    priority: priorityOrdinal(flags.priority),
    nested: flags.nested === true,
    insideParent: true,
    key: typeof flags.key === 'string' ? flags.key : null,
    retryable: flags.retryable === true,
    ports: listFlag(flags, 'ports')?.map(Number),
    share: typeof flags.share === 'string' ? flags.share : null,
    lifetime: flags.lifetime === 'manual' ? 'manual' : 'task',
    idleTimeoutMs: idle === undefined ? null : idle * 1000,
    timeoutMs: timeout === undefined ? null : timeout * 1000,
    cleanupGraceMs: grace === undefined ? undefined : grace * 1000,
    queueNoticeMs: notice === undefined ? undefined : notice * 1000,
    isolation: {
      mode: typeof flags.isolation === 'string' ? flags.isolation : undefined,
      externalCli: flags['real-cli'] === true,
      risky: flags.risky === true,
    },
    abort: controller.signal,
    operations,
    onEvent: (event) => {
      if (event.type === 'refused') say(`refused before launch: requires ${event.isolation.required} isolation (${event.isolation.blocked}): ${event.isolation.detail}`);
      else if (event.type === 'requested') say(`lease ${event.leaseId} requested${event.adopted ? ' (adopted a waiting request with the same key)' : ''}`);
      else if (event.type === 'waiting') say(`waiting: ${describeWait(event.wait)}`);
      else if (event.type === 'still_waiting') say(`still waiting after ${seconds(event.waitedMs)}: ${describeWait(event.wait)}`);
      else if (event.type === 'granted') say(`granted after ${seconds(event.queueMs)} (${event.lane} lane)`);
      else if (event.type === 'stopping') say(`stopping the operation tree (${event.reason})`);
      else if (event.type === 'duplicate' && event.shared) say(`the shared service runs as lease ${event.leaseId}; use op attach to use it`);
      else if (event.type === 'duplicate') say(`lease ${event.leaseId} with the same key is ${event.state}; not running it again`);
      else if (event.type === 'draining') say(`cancel waits for ${event.consumers} consumer(s) of the shared service`);
      else if (event.type === 'cancelled_waiting') say('cancelled while waiting; not started');
      else if (event.type === 'lease_lost') say('the reservation was lost; the command does not run without one');
      else if (event.type === 'spawn_error') say(`could not start: ${event.message}`);
    },
  });
  for (let signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.removeListener(signal, onSignal);
  let isolation = result.isolation ? `, isolation ${result.isolation.effective ?? 'none'} (required ${result.isolation.required})` : '';
  say(`${result.exitReason}: exit ${result.exitCode ?? '-'}, queue ${seconds(result.queueMs)}, run ${seconds(result.execMs)}, cleanup ${seconds(result.cleanupMs)}${isolation}`);
  if (typeof flags['summary-file'] === 'string') {
    fs.writeFileSync(flags['summary-file'], JSON.stringify(result, null, 2));
  }
  return Number.isInteger(result.exitCode) ? result.exitCode : 1;
}

function formatSignal(signal) {
  if (!signal) return '-';
  if (signal.missing) return `missing (${signal.missing})`;
  let value = signal.value;
  let text = Number.isInteger(value) ? String(value) : value.toFixed(2);
  return `${text}${signal.unit ? ` ${signal.unit}` : ''}`;
}

/**
 * @param {Record<string, string|boolean>} flags
 * @returns {Promise<number>}
 */
async function printStatus(flags) {
  // Not at the top: it loads the process manager, whose signal handlers end this process before `op run` stops its tree.
  let { hostResourcesSnapshot } = await import('./snapshot.js');
  let snapshot = hostResourcesSnapshot({
    operations: ledgerFrom(flags),
    historyLimit: numberFlag(flags, 'history') ?? 10,
  });
  if (flags.json) {
    process.stdout.write(`${JSON.stringify(snapshot, null, 2)}\n`);
    return 0;
  }
  let { signals } = snapshot;
  let lines = [
    `Host ${snapshot.host}, ${signals.cpu.count} CPUs`,
    `  load 1m ${formatSignal(signals.cpu.load1m)}, memory available ${formatSignal(signals.memory.availableMb)}, pressure ${formatSignal(signals.memory.pressureLevel)}`,
    `  swap used ${formatSignal(signals.swap.usedMb)} (${formatSignal(signals.swap.usedRatio)}), swap-outs ${formatSignal(signals.swap.swapOutsPerSec)}, compressor ${formatSignal(signals.memory.compressorMb)}`,
    `  GPU ${formatSignal(signals.gpu.utilizationPct)}, disk free ${formatSignal(signals.disk.freeMb)}`,
    `  free: ${snapshot.capacity.free.cpu} cores, ${snapshot.capacity.free.ramMb} MB; light lane ${snapshot.capacity.laneFree.cpu} cores`,
    `  sandbox ${snapshot.sandbox.backend}: ${snapshot.sandbox.ok ? 'available' : `unavailable (${snapshot.sandbox.reason})`}`,
    `Leases (${snapshot.leases.length}):`,
    ...snapshot.leases.map(lease => `  ${lease.leaseId} ${lease.state} ${lease.profile} ${lease.project ?? '-'} ${lease.taskId ?? '-'} ${lease.label ?? ''} pid ${lease.process?.rootPid ?? '-'} isolation ${lease.isolation?.effective ?? '-'}`),
    `Waiting (${snapshot.waiting.length}):`,
    ...snapshot.waiting.map(lease => `  ${lease.leaseId} ${lease.profile} ${lease.project ?? '-'} ${lease.taskId ?? '-'} ${describeWait(lease.wait)}`),
    `History (newest ${snapshot.history.length}):`,
    ...snapshot.history.map(entry => `  ${entry.leaseId} ${entry.exitReason} ${entry.profile} ${entry.label ?? ''} queue ${seconds(entry.queueMs)} run ${seconds(entry.execMs)} cleanup ${seconds(entry.cleanupMs)} peak ${entry.usage?.peakRssMb ?? '-'} MB${entry.isolation?.blocked ? ` refused: ${entry.isolation.blocked}${entry.isolation.sandbox?.reason ? ` (${entry.isolation.sandbox.reason})` : ''}` : ''}`),
  ];
  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

/**
 * @param {Record<string, string|boolean>} flags
 * @param {string[]} positional
 * @param {string[]} command
 * @returns {Promise<number>}
 */
async function attachCommand(flags, positional, command, env) {
  let shareKey = positional[0];
  if (!shareKey || !command.length) throw new Error('op attach needs a share key and a command after --');
  let controller = new AbortController();
  let onSignal = () => controller.abort();
  process.once('SIGTERM', onSignal);
  process.once('SIGINT', onSignal);
  let result = await attachOperation({
    shareKey,
    argv: command,
    env,
    operations: ledgerFrom(flags),
    readTable: () => readProcessTable(),
    taskId: typeof flags.task === 'string' ? flags.task : null,
    project: typeof flags.project === 'string' ? flags.project : path.basename(process.cwd()),
    abort: controller.signal,
  });
  process.removeListener('SIGTERM', onSignal);
  process.removeListener('SIGINT', onSignal);
  if (result.exitCode === EXIT_NO_SERVICE && !result.leaseId) say(`no running shared service ${shareKey}`);
  else say(`detached from ${result.leaseId}: exit ${result.exitCode}`);
  return result.exitCode;
}

/**
 * @param {Record<string, string|boolean>} flags
 * @param {string[]} positional
 * @returns {Promise<number>}
 */
async function cancelCommand(flags, positional) {
  let id = positional[0];
  if (!id) throw new Error('op cancel needs a lease id');
  let result = await ledgerFrom(flags).cancel(id, 'cancelled from the command line');
  if (!result.found) {
    say(`no active lease ${id}`);
    return 1;
  }
  if (result.state === 'orphaned') {
    let stop = await stopOrphanedTree(result.lease, () => readProcessTable());
    if (stop.cleanup?.remaining) {
      say(`${stop.cleanup.remaining} process(es) under the group of ${id} still run; a group that is not proven to belong to the operation gets no signal`);
      return 1;
    }
    say(stop.stopped ? `stopped the orphaned tree of ${id}` : `the tree of ${id} has already ended`);
    return 0;
  }
  say(`cancel requested for ${id} (${result.state}); its holder stops it`);
  return 0;
}

/**
 * @param {string[]} args the arguments after `op`
 * @returns {Promise<number>} exit status
 */
export async function runOpCli(args) {
  let [subcommand, ...rest] = args;
  // The command gets the environment of the caller, without the paths this process adopts for the ledger.
  let env = { ...process.env };
  let release = () => {};
  try {
    let { flags, positional, command } = parseOpArgs(rest);
    release = adoptRunHost();
    if (subcommand === 'run') return await runCommand(flags, command, env);
    if (subcommand === 'status') return await printStatus(flags);
    if (subcommand === 'cancel') return await cancelCommand(flags, positional);
    if (subcommand === 'attach') return await attachCommand(flags, positional, command, env);
    process.stderr.write(`${USAGE}\n`);
    return subcommand === 'help' || subcommand === '--help' ? 0 : 2;
  } catch (error) {
    say(error.message);
    return 2;
  } finally {
    release();
  }
}

if (process.argv[1] && fs.realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let args = process.argv.slice(2);
  if (args[0] === 'op') args = args.slice(1);
  runOpCli(args).then((code) => {
    process.exitCode = code;
  });
}

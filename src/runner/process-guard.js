/**
 * Process protection of agent runs: a run may stop the processes it started, never the Agent Portal's own ones (the
 * desktop app, a backend, their children, which include Agent Pool and the other runs). The run guard hook
 * (claude-run-guard.js) judges every shell command here before it starts.
 *
 * Refused: `kill` naming a protected PID or process group, `kill` whose target comes from a lookup by port or name
 * (`lsof`, `fuser`, `pgrep`, ...), and `pkill`, `killall` and `fuser -k`, which choose processes by name or port.
 *
 * It reads only the command text and the process table, so it is not a sandbox: a PID read from a file or built at
 * run time, a script or program that signals by itself, and a launch without the hook pass unseen.
 *
 * @module agent-pool/runner/process-guard
 */

import path from 'node:path';
import { readProcessTable } from '../operations/process-identity.js';
import { shellParts } from './shell-parts.js';
import { livePortalBackends } from './url-resolver.js';

const DESKTOP_PROCESS = 'agent-portal-desktop';
const DESKTOP_PID_ENV = 'SYMBIOTE_DESKTOP_PARENT_PID';
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
// Words that run the command after them, and shell keywords that may stand before a command.
const PREFIXES = new Set([
  'sudo', 'env', 'nohup', 'exec', 'command', 'builtin', 'time', 'nice', 'timeout',
  'if', 'then', 'elif', 'else', 'while', 'until', 'do', '!',
]);
const NAME_KILLERS = new Set(['pkill', 'killall']);
const LOOKUPS = new Set(['lsof', 'fuser', 'pgrep', 'pidof', 'ps', 'ss', 'netstat']);
const STOP_OWN_HINT = 'Stop only a process you started, by the PID you recorded when you started it; if a port is busy, start your server on a free port (listen on 0 and read the port).';

/**
 * @param {string} command
 * @returns {string[][]} the words of each simple command, those inside substitutions, groups and `sh -c` included
 */
function simpleCommands(command) {
  let parts = shellParts(command);
  // shellParts refuses substitutions and file redirections: split those roughly, quotes dropped.
  let commands = parts ? parts.map(({ words }) => words) : String(command)
    .split(/[;|&\n`(){}]+/)
    .map(part => part.replace(/["'\\]/g, ' ').split(/\s+/).filter(Boolean));
  return commands.flatMap((words) => {
    let named = commandWords(words);
    if (named[0] === 'eval') return simpleCommands(named.slice(1).join(' '));
    let script = SHELLS.has(named[0]) ? named.findIndex(word => /^-\w*c$/.test(word)) : -1;
    if (script === -1) return [named];
    return simpleCommands(parts ? named[script + 1] ?? '' : named.slice(script + 1).join(' '));
  });
}

/**
 * @param {string[]} words
 * @returns {string[]} the words from the program name on, without assignments and prefix commands
 */
function commandWords(words) {
  let index = 0;
  let prefixed = false;
  while (index < words.length) {
    let word = words[index];
    if (PREFIXES.has(path.basename(word))) prefixed = true;
    else if (!/^\w+=/.test(word) && !(prefixed && /^(-|\d+[smhd]?$)/.test(word))) break;
    index++;
  }
  let rest = words.slice(index);
  if (path.basename(rest[0] ?? '') === 'xargs') {
    let program = rest.findIndex(word => word !== rest[0] && ['kill', ...NAME_KILLERS].includes(path.basename(word)));
    if (program > 0) return [path.basename(rest[program]), ...rest.slice(program + 1), '$xargs'];
  }
  return rest.length ? [path.basename(rest[0]), ...rest.slice(1)] : [];
}

/**
 * @param {string[]} args the words after `kill`
 * @returns {string[]|null} its targets, or null when it only lists or probes (`-l`, `-0`)
 */
function killTargets(args) {
  let [first, second] = args;
  if (['-l', '-L', '-0'].includes(first) || (first === '-s' && second === '0')) return null;
  let skip = first === '-s' || first === '-n' ? 2 : /^-/.test(first ?? '') ? 1 : 0;
  return args.slice(skip).filter(arg => arg !== '--');
}

/**
 * The Portal's processes a run may not signal: the processes above the run, every live backend and desktop app with
 * the processes above and below them. The run's own processes are never in it.
 *
 * @param {object} input
 * @param {import('../operations/process-identity.js').ProcessTable} input.table
 * @param {number} input.pid a process of the run (the hook)
 * @param {number|null} [input.launcherPid] the process that started the run
 * @param {number[]} [input.portalPids] known backend and desktop PIDs
 * @returns {{pids: Set<number>, groups: Set<number>}}
 */
export function protectedProcesses({ table, pid, launcherPid = null, portalPids = [] }) {
  let above = (start) => {
    let chain = [];
    let row = table.rows.get(start);
    while (row && row.pid > 1 && !chain.includes(row)) {
      chain.push(row);
      row = table.rows.get(row.ppid);
    }
    return chain;
  };
  let run = above(pid);
  let rootIndex = run.findIndex(row => row.ppid === launcherPid);
  let root = run[rootIndex === -1 ? run.length - 1 : rootIndex];
  let owned = row => Boolean(root) && above(row.pid).includes(root);
  let named = [...table.rows.values()].filter(row => row.name === DESKTOP_PROCESS).map(row => row.pid);
  let seeds = [launcherPid, ...portalPids, ...named]
    .map(seed => table.rows.get(seed))
    .filter(row => row && !owned(row));
  let rows = new Set([
    ...(rootIndex === -1 ? [] : run.slice(rootIndex + 1)),
    ...seeds.flatMap(row => above(row.pid)),
  ]);
  for (let row of table.rows.values()) {
    if (!owned(row) && above(row.pid).some(parent => seeds.includes(parent))) rows.add(row);
  }
  return {
    pids: new Set([...rows].map(row => row.pid)),
    groups: new Set([...rows].map(row => row.pgid)),
  };
}

/**
 * @param {number|null} launcherPid
 * @returns {ReturnType<typeof protectedProcesses>}
 */
export function readProtectedProcesses(launcherPid) {
  return protectedProcesses({
    table: readProcessTable(),
    pid: process.pid,
    launcherPid,
    portalPids: portalPids(),
  });
}

/** @returns {number[]} the live backends and the desktop app that supervises this one */
function portalPids() {
  let desktop = Number(process.env[DESKTOP_PID_ENV]);
  return [
    ...livePortalBackends().map(backend => backend.pid),
    ...(desktop > 0 ? [desktop] : []),
  ];
}

/**
 * The same rule as command patterns, for a runner that takes permission rules instead of a hook (OpenCode). They are
 * fixed at launch, so they name the Portal's main processes and not all of their children.
 *
 * @returns {string[]}
 */
export function processStopPatterns() {
  let pids = [...new Set([process.pid, process.ppid, ...portalPids()])].filter(pid => pid > 1);
  return [
    'pkill*',
    'killall*',
    'fuser -k*',
    ...[...LOOKUPS].map(lookup => `kill *${lookup}*`),
    'xargs *kill*',
    ...pids.map(pid => `kill *${pid}*`),
  ];
}

/**
 * Why a shell command may not run because it could stop the Portal, or null.
 *
 * @param {string|undefined} command
 * @param {() => ReturnType<typeof protectedProcesses>} readProtected called only for a command that signals a process
 * @returns {string|null}
 */
export function processStopRefusal(command, readProtected) {
  let text = String(command ?? '');
  if (!/kill|fuser/.test(text)) return null;
  let commands = simpleCommands(text);
  let byName = commands.find(([name, ...args]) => (NAME_KILLERS.has(name) && !args.includes('-P'))
    || (name === 'fuser' && args.some(arg => /^-\w*k/.test(arg))));
  if (byName) {
    return `\`${byName[0]}\` picks processes by name or port and could stop the Agent Portal. ${STOP_OWN_HINT}`;
  }
  let targets = commands.flatMap(([name, ...args]) => {
    if (name === 'pkill') return args;
    if (name !== 'kill') return [];
    let named = killTargets(args);
    return named && !named.length ? ['$'] : named ?? [];
  });
  // Signals sent by an inline script: `process.kill(pid)`, `os.kill(pid)`.
  let scripted = [...text.matchAll(/\b(?:process|os)\.kill\(\s*(-?\d+)/g)].map(match => match[1]);
  if (!targets.length && !scripted.length) return null;
  if (targets.includes('-1')) return `\`kill -1\` signals every process. ${STOP_OWN_HINT}`;
  // `$!`, `$$` and a variable set from `$!` are the command's own processes; any other expansion is unknown here.
  let own = new Set([...text.matchAll(/\b(\w+)=["']?\$!/g)].map(match => match[1]));
  let unknown = targets.some(target => /\$(?![!$])/.test(target) && !own.has(target.replace(/[${}"]/g, '')));
  if (unknown && commands.some(([name]) => LOOKUPS.has(name))) {
    return `This \`kill\` takes its target from a lookup by port or name and could stop the Agent Portal. ${STOP_OWN_HINT}`;
  }
  let guarded;
  try {
    guarded = readProtected();
  } catch {
    return `The process table could not be read, so this \`kill\` is refused. ${STOP_OWN_HINT}`;
  }
  // Every number of the command counts, so a PID passed through a variable or a pipe is seen too.
  let numbers = [...targets, ...scripted, ...(text.match(/-?\b\d+\b/g) ?? [])].map(Number);
  let hit = numbers.find(number => guarded.pids.has(number) || (number < 0 && guarded.groups.has(-number)));
  return hit === undefined ? null
    : `Process ${Math.abs(hit)} belongs to the Agent Portal or another run. ${STOP_OWN_HINT}`;
}

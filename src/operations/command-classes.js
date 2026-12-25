/**
 * Which shell commands are heavy operations that should queue for host capacity through
 * `agent-pool op run`, the profile each one suggests, and how many workers it starts. Used by the operation
 * guard of pool-launched runs (claude-run-guard.js) to refuse an unwrapped heavy command with a hint, and by
 * `op run` to count the workers of the command it reserves for.
 *
 * Every simple command of the text is judged by itself (shell-commands.js), also inside `sh -c`, substitutions
 * and after `timeout`, `nice` or `xargs`: one wrapped command does not excuse the others. A package script is
 * judged by what it runs (package-scripts.js).
 *
 * The check reads only the command text and package scripts, so it is a coverage aid, not enforcement: a script
 * that starts a browser or a build inside itself, a renamed tool or an interpreter one-liner passes unseen.
 *
 * @module agent-pool/operations/command-classes
 */
import os from 'node:os';
import path from 'node:path';

import { ShellLimitError, UNKNOWN, argvCommands, shellCommands } from '../runner/shell-commands.js';
import { packageCall, packageScript, scriptAdmitsItself } from './package-scripts.js';

/** The profile of a line with several heavy commands: the first of these that one of them needs. */
const PROFILE_ORDER = ['browser', 'heavy-test', 'build', 'install', 'light-test'];

/** Tools by program name: the profile, and the workers they start when the command does not say. */
const TOOLS = {
  vitest: { profile: 'heavy-test', workers: allButOne },
  jest: { profile: 'heavy-test', workers: allButOne },
  mocha: { profile: 'heavy-test' },
  pytest: { profile: 'heavy-test' },
  playwright: { profile: 'browser' },
  puppeteer: { profile: 'browser' },
  tsc: { profile: 'build' },
  esbuild: { profile: 'build' },
  webpack: { profile: 'build' },
  rollup: { profile: 'build' },
  make: { profile: 'build' },
};
/** Tools that are heavy only with one of these words first. */
const SUBCOMMANDS = {
  vite: { build: 'build' },
  cargo: { build: 'build', test: 'heavy-test' },
  go: { build: 'build', test: 'heavy-test' },
  docker: { build: 'build' },
};
const NODE_VALUE_OPTION = /^(--import|--require|-r|--loader|--experimental-loader|--conditions|-C|--test-concurrency|--test-timeout|--test-reporter|--test-reporter-destination|--test-name-pattern|--test-skip-pattern|--test-shard|--env-file)$/;
const WORKER_OPTION = /^(?:--(?:test-concurrency|max-?workers|workers|jobs|numprocesses)|-[jnw])(?:=(.*))?$/i;
const TEST_FILE = /\.[cm]?[jt]sx?$/;
const BROWSER_PATH = /(^|\/)(browser|e2e)(\/|$)/i;
const BROWSER_NAME = /(^|[^a-z])(browser|e2e)([^a-z]|$)/i;
const HEAVY_SCRIPT_NAME = /^(test|build)/;
const MAX_SCRIPT_DEPTH = 6;

/**
 * @typedef {object} HeavyCommand
 * @property {string} profile
 * @property {string} segment the start of the command, for the hint
 * @property {number} workers processes it starts at once, as far as the command says
 *
 * @typedef {import('../runner/shell-commands.js').ShellCommand} ShellCommand
 */

function allButOne() {
  return Math.max(1, os.availableParallelism() - 1);
}

/**
 * @param {string[]} args
 * @returns {number|null} the workers the arguments name
 */
function namedWorkers(args) {
  if (args.some(arg => ['--runInBand', '--no-file-parallelism'].includes(arg))) return 1;
  for (let [index, arg] of args.entries()) {
    let option = WORKER_OPTION.exec(arg);
    // `-j4` and `-n4`.
    let value = option ? option[1] ?? args[index + 1] : /^-[jn](\d+)$/.exec(arg)?.[1];
    let [, number, percent] = /^(\d+)(%?)$/.exec(value ?? '') ?? [];
    if (number) return Math.max(1, percent ? Math.floor(os.availableParallelism() * Number(number) / 100) : Number(number));
  }
  return null;
}

/**
 * @param {string[]} args the arguments of `node`
 * @returns {{options: string[], operands: string[]}} its own options, and the script or test files after them
 */
function nodeArguments(args) {
  let index = 0;
  while (index < args.length && args[index].startsWith('-') && args[index] !== '--') {
    index += NODE_VALUE_OPTION.test(args[index]) ? 2 : 1;
  }
  return {
    options: args.slice(0, index),
    operands: args.slice(args[index] === '--' ? index + 1 : index),
  };
}

/**
 * @param {string[]} args the arguments of `node`
 * @returns {{profile: string, workers: number}|null}
 */
function nodeTest(args) {
  let { options, operands } = nodeArguments(args);
  if (!options.includes('--test')) return null;
  let named = operands.every(file => TEST_FILE.test(file) && !/[*?[{]/.test(file) && !file.includes(UNKNOWN));
  let files = operands.length && named ? operands.length : Infinity;
  let profile = files === 1 ? 'light-test' : 'heavy-test';
  return {
    profile: operands.some(file => BROWSER_PATH.test(file)) ? 'browser' : profile,
    workers: Math.min(files, namedWorkers(options) ?? allButOne()),
  };
}

/**
 * @param {string} name program name, without the package version
 * @param {string[]} args
 * @returns {{profile: string, workers: number}|null}
 */
function toolCall(name, args) {
  let program = name.replace(/@[^@]*$/, '').replace(/\.[cm]?js$/, '') || name;
  if (/^python[\d.]*$/.test(program)) return args[0] === '-m' && args[1] === 'pytest' ? toolCall('pytest', args.slice(2)) : null;
  if (/chrom(e|ium)/i.test(program) && args.some(arg => arg.startsWith('--headless'))) {
    return {
      profile: 'browser',
      workers: 1,
    };
  }
  let words = program === 'docker' && ['compose', 'buildx'].includes(args[0]) ? args.slice(1) : args;
  let tool = Object.hasOwn(TOOLS, program) ? TOOLS[program] : null;
  let profile = tool?.profile ?? (Object.hasOwn(SUBCOMMANDS, program) && Object.hasOwn(SUBCOMMANDS[program], words[0] ?? '')
    ? SUBCOMMANDS[program][words[0]] : null);
  return profile ? {
    profile,
    workers: namedWorkers(args) ?? tool?.workers?.() ?? 1,
  } : null;
}

/**
 * @param {Array<{profile: string, workers: number}>} found
 * @returns {{profile: string, workers: number}|null} what a line of them needs at most
 */
function together(found) {
  if (!found.length) return null;
  return {
    profile: PROFILE_ORDER.find(profile => found.some(item => item.profile === profile)),
    workers: Math.max(...found.map(item => item.workers)),
  };
}

/**
 * @param {ShellCommand} command
 * @param {string} home
 * @param {number} depth
 * @returns {{profile: string, workers: number}|null}
 */
function judge(command, home, depth = 0) {
  if (command.leased || depth > MAX_SCRIPT_DEPTH) return null;
  let { name, args } = command;
  let call = packageCall(command);
  if (call?.install) {
    return {
      profile: 'install',
      workers: 1,
    };
  }
  if (call?.tool) {
    return judge({
      ...command,
      name: path.basename(call.tool[0]),
      args: call.tool.slice(1),
    }, home, depth + 1);
  }
  if (call?.script) return judgeScript(call, home, depth);
  if (name !== 'node') return toolCall(name, args);
  let test = nodeTest(args);
  if (test) return test;
  let [file = '', ...rest] = nodeArguments(args).operands;
  return /(^|\/)node_modules\//.test(file) ? toolCall(path.basename(file), rest) : null;
}

/**
 * A package script by the commands it runs. When they say nothing (a script file, an unknown package), its name decides,
 * unless the file asks for a lease itself.
 *
 * @param {{script: string, args: string[], cwd: string|null}} call
 * @param {string} home
 * @param {number} depth
 * @returns {{profile: string, workers: number}|null}
 */
function judgeScript(call, home, depth) {
  let script = packageScript(call);
  let commands = script ? shellCommands(script.text, {
    cwd: script.cwd,
    home,
  }) : [];
  let verdict = together(commands.map(command => judge(command, home, depth + 1)).filter(Boolean));
  if (verdict) return verdict;
  if (!HEAVY_SCRIPT_NAME.test(call.script) || commands.some(command => command.leased || scriptAdmitsItself(command))) return null;
  let test = call.script.startsWith('test');
  return {
    profile: !test ? 'build' : BROWSER_NAME.test(call.script) ? 'browser' : 'heavy-test',
    workers: 1,
  };
}

/**
 * @param {ShellCommand[]} commands
 * @param {string} home
 * @returns {HeavyCommand|null}
 */
function heaviest(commands, home) {
  let found = commands.map(command => ({
    command,
    verdict: judge(command, home),
  })).filter(item => item.verdict);
  let verdict = together(found.map(item => item.verdict));
  if (!verdict) return null;
  let { command } = found.find(item => item.verdict.profile === verdict.profile);
  return {
    ...verdict,
    segment: [command.name, ...command.args].slice(0, 3).join(' ').replaceAll(UNKNOWN, '...'),
  };
}

/**
 * @param {string} command a shell tool command
 * @param {{cwd?: string|null, home?: string}} [options]
 * @returns {{heavy: false} | ({heavy: true} & HeavyCommand)}
 */
export function classifyCommand(command, { cwd = null, home = os.homedir() } = {}) {
  let found = null;
  try {
    found = heaviest(shellCommands(command, {
      cwd,
      home,
    }), home);
  } catch (error) {
    if (!(error instanceof ShellLimitError)) throw error;
  }
  return found ? {
    heavy: true,
    ...found,
  } : { heavy: false };
}

/**
 * The workers a command starts at once, so its reservation covers them.
 *
 * @param {string[]} argv
 * @param {{cwd?: string, home?: string}} [options]
 * @returns {number|undefined} undefined for a command that is not known as heavy
 */
export function commandWorkers(argv, { cwd = process.cwd(), home = os.homedir() } = {}) {
  try {
    return heaviest(argvCommands(argv, {
      cwd,
      home,
    }), home)?.workers;
  } catch (error) {
    if (error instanceof ShellLimitError) return undefined;
    throw error;
  }
}

/**
 * The refusal of an unwrapped heavy command, or null when the command may run.
 * @param {string} command
 * @param {string} mark prefix that identifies the guard
 * @param {string} [wrapper] how the run calls the wrapper
 * @param {string|null} [cwd] where the command runs
 * @returns {string|null}
 */
export function operationGuardRefusal(command, mark, wrapper = 'agent-pool op run', cwd = null) {
  let verdict = classifyCommand(command, { cwd });
  if (!verdict.heavy) return null;
  return `${mark} \`${verdict.segment}\` is a heavy operation and must queue for host capacity. Run it as `
    + `\`${wrapper} --profile ${verdict.profile} --label "<short label>" -- <command>\` in the background `
    + '(run_in_background) and end your turn: you are woken when it exits, and no turn is spent while it waits.'
    + (verdict.workers > 1 ? ` Its ${verdict.workers} workers count as cores; fewer workers start sooner.` : '');
}

/**
 * The same rule as command patterns, for a runner that takes permission rules instead of a hook (OpenCode). None
 * matches a wrapped command, and what a package script runs is not seen.
 *
 * @returns {string[]}
 */
export function heavyCommandPatterns() {
  let managers = ['npm', 'pnpm', 'yarn', 'bun'];
  return [
    ...managers.flatMap(manager => ['test*', 'run test*', 'build*', 'run build*', 'install*', 'ci*', 'add *'].map(words => `${manager} ${words}`)),
    'node --test*',
    'node -* --test *',
    ...Object.keys(TOOLS).flatMap(tool => [`${tool} *`, `npx ${tool}*`]),
    ...Object.entries(SUBCOMMANDS).flatMap(([tool, words]) => Object.keys(words).map(word => `${tool} ${word}*`)),
  ];
}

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
import { OPERATION_CLI, packageCall, packageScript, packageScriptNames, scriptAdmitsItself } from './package-scripts.js';

/** The profile of a line with several heavy commands: the first of these that one of them needs. */
const PROFILE_ORDER = ['browser', 'heavy-test', 'native-build', 'install', 'build', 'light-test'];

/** Tools by program name: the profile, and whether they start workers by the size of the host when nobody says how many. */
const TOOLS = {
  vitest: { profile: 'heavy-test', parallel: true },
  jest: { profile: 'heavy-test', parallel: true },
  mocha: { profile: 'heavy-test' },
  pytest: { profile: 'heavy-test' },
  playwright: { profile: 'browser' },
  puppeteer: { profile: 'browser' },
  tsc: { profile: 'build' },
  esbuild: { profile: 'build' },
  webpack: { profile: 'build' },
  rollup: { profile: 'build' },
  make: { profile: 'native-build' },
};
/** Tools that are heavy only with one of these words first. */
const SUBCOMMANDS = {
  vite: { build: 'build' },
  cargo: { build: 'native-build', test: 'heavy-test' },
  tauri: { build: 'native-build' },
  go: { build: 'native-build', test: 'heavy-test' },
  docker: { build: 'native-build' },
};
const NODE_VALUE_OPTION = /^(--import|--require|-r|--loader|--experimental-loader|--conditions|-C|--test-concurrency|--test-isolation|--experimental-test-isolation|--test-timeout|--test-reporter|--test-reporter-destination|--test-name-pattern|--test-skip-pattern|--test-shard|--env-file)$/;
const WORKER_OPTION = /^--(?:test-concurrency|max-?workers|workers|jobs|numprocesses|poolOptions\.\w+\.max(?:Threads|Forks))(?:=(.*))?$/i;
/**
 * The short form of that option, also after other flags in one word (`make -kj8`); the same letter means something else
 * to other tools (`vitest -w` watches).
 */
const SHORT_WORKER_OPTION = {
  jest: /^-[befou]*w=?(\d.*)?$/,
  pytest: /^-[hlqsvx]*n=?(\d.*|auto|logical)?$/,
  playwright: /^-j=?(\d.*)?$/,
  mocha: /^-[bcp]*j=?(\d.*)?$/,
  make: /^-[BbdeikmnpqrSstvw]*j=?(\d.*)?$/,
  cargo: /^-[qrv]*j=?(\d.*)?$/,
};
const ONE_WORKER_OPTION = /^--(?:run-?in-?band|no-file-?parallelism|file-?parallelism=false|poolOptions\.\w+\.single(?:Thread|Fork)|(?:experimental-)?test-isolation=none)(?:=true)?$/i;
/** `-i` of Jest, also together with its other flags (`-bi`). */
const JEST_IN_BAND = /^-[befou]*i[befou]*(?:=true)?$/;
const TEST_FILE = /\.[cm]?[jt]sx?$/;
const BROWSER_PATH = /(^|\/)(browser|e2e)(\/|$)/i;
const BROWSER_NAME = /(^|[^a-z])(browser|e2e)([^a-z]|$)/i;
const HEAVY_SCRIPT_NAME = /^(test|build)/;
/** What a read-only run must know about the wrapper. */
export const SINGLE_WRAPPED_CHECK = 'This run may use the wrapper only for one check as a single command: no pipe, no `cd` and nothing chained to it.';
const MANAGERS = ['npm', 'pnpm', 'yarn', 'bun'];
const MAX_SCRIPT_DEPTH = 6;

/**
 * @typedef {object} HeavyCommand
 * @property {string} profile
 * @property {string} segment the start of the command, for the hint
 * @property {number} workers processes it starts at once, as far as the command says
 * @property {number} assumed at most this many processes when a runner chooses the number itself, 0 when none does
 *
 * @typedef {Pick<HeavyCommand, 'profile'|'workers'|'assumed'>} Verdict
 *
 * @typedef {object} Reading
 * @property {string} home
 * @property {boolean} [insideLease] judge also what `op run` wraps
 *
 * @typedef {import('../runner/shell-commands.js').ShellCommand} ShellCommand
 */

/**
 * @param {string} program
 * @param {string[]} args
 * @returns {number|null} the workers the arguments name
 */
function namedWorkers(program, args) {
  if (args.some(arg => ONE_WORKER_OPTION.test(arg) || (program === 'jest' && JEST_IN_BAND.test(arg)))) return 1;
  for (let [index, arg] of args.entries()) {
    let option = workerOption(program, arg);
    let value = option && (option[1] ?? args[index + 1]);
    let [, number, percent] = /^(\d+)(%?)$/.exec(value ?? '') ?? [];
    if (number) return Math.max(1, percent ? Math.floor(os.availableParallelism() * Number(number) / 100) : Number(number));
  }
  return null;
}

/**
 * @param {string} program
 * @param {string} arg
 * @returns {RegExpExecArray|null} the option for the number of workers, with its value when they are one word
 */
function workerOption(program, arg) {
  let short = Object.hasOwn(SHORT_WORKER_OPTION, program) ? SHORT_WORKER_OPTION[program] : null;
  return WORKER_OPTION.exec(arg) ?? short?.exec(arg) ?? null;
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
 * @returns {Verdict|null}
 */
function nodeTest(args) {
  let { options, operands } = nodeArguments(args);
  if (!options.includes('--test')) return null;
  let named = operands.every(file => TEST_FILE.test(file) && !/[*?[{]/.test(file) && !file.includes(UNKNOWN));
  let files = operands.length && named ? operands.length : Infinity;
  let profile = files === 1 ? 'light-test' : 'heavy-test';
  let stated = namedWorkers('node', options);
  return {
    profile: operands.some(file => BROWSER_PATH.test(file)) ? 'browser' : profile,
    workers: Math.min(files, stated ?? 1),
    assumed: stated === null && files > 1 ? files : 0,
  };
}

/**
 * @param {string} name program name, without the package version
 * @param {string[]} args
 * @returns {Verdict|null}
 */
function toolCall(name, args) {
  let program = name.replace(/@[^@]*$/, '').replace(/\.[cm]?js$/, '') || name;
  if (/^python[\d.]*$/.test(program)) return args[0] === '-m' && args[1] === 'pytest' ? toolCall('pytest', args.slice(2)) : null;
  if (/chrom(e|ium)/i.test(program) && args.some(arg => arg.startsWith('--headless'))) {
    return {
      profile: 'browser',
      workers: 1,
      assumed: 0,
    };
  }
  let words = program === 'docker' && ['compose', 'buildx'].includes(args[0]) ? args.slice(1) : args;
  let tool = Object.hasOwn(TOOLS, program) ? TOOLS[program] : null;
  let profile = tool?.profile ?? (Object.hasOwn(SUBCOMMANDS, program) && Object.hasOwn(SUBCOMMANDS[program], words[0] ?? '')
    ? SUBCOMMANDS[program][words[0]] : null);
  let stated = namedWorkers(program, args);
  // A runner told to use workers without a number that can be read here (`-n auto`, `make -j`, `mocha --parallel`).
  let parallel = tool?.parallel
    || args.some(arg => workerOption(program, arg) || (program === 'mocha' && ['--parallel', '-p'].includes(arg)));
  return profile ? {
    profile,
    workers: stated ?? 1,
    assumed: stated === null && parallel ? Infinity : 0,
  } : null;
}

/**
 * @param {Verdict[]} found
 * @returns {Verdict|null} what a line of them needs at most
 */
function together(found) {
  if (!found.length) return null;
  return {
    profile: PROFILE_ORDER.find(profile => found.some(item => item.profile === profile)),
    workers: Math.max(...found.map(item => item.workers)),
    assumed: Math.max(...found.map(item => item.assumed)),
  };
}

/**
 * @param {string[]} args
 * @returns {boolean} the program only prints its version or usage
 */
function onlyPrints(args) {
  let end = args.indexOf('--');
  return (end === -1 ? args : args.slice(0, end)).some(arg => arg === '--version' || arg === '--help');
}

/**
 * @param {ShellCommand} command
 * @param {Reading} reading
 * @param {number} depth
 * @returns {Verdict|null}
 */
function judge(command, reading, depth = 0) {
  if ((command.leased && !reading.insideLease) || depth > MAX_SCRIPT_DEPTH) return null;
  let { name, args } = command;
  if (onlyPrints(name === 'node' ? nodeArguments(args).options : args)) return null;
  let call = packageCall(command);
  if (call?.install) {
    return {
      profile: 'install',
      workers: 1,
      assumed: 0,
    };
  }
  if (call?.tool) {
    return judge({
      ...command,
      name: path.basename(call.tool[0]),
      args: call.tool.slice(1),
    }, reading, depth + 1);
  }
  if (call?.script) return judgeScript(call, reading, depth);
  if (name !== 'node') return toolCall(name, args);
  let test = nodeTest(args);
  if (test) return test;
  let [file = '', ...rest] = nodeArguments(args).operands;
  if (/(^|\/)node_modules\//.test(file)) return onlyPrints(rest) ? null : toolCall(path.basename(file), rest);
  // A script that runs the command after `--`; the operation wrapper has its own rules.
  let start = rest.indexOf('--');
  if (start === -1 || OPERATION_CLI.test(file)) return null;
  return together(argvCommands(rest.slice(start + 1), {
    cwd: command.cwd,
    home: reading.home,
  }).map(inner => judge(inner, reading, depth + 1)).filter(Boolean));
}

/**
 * A package script by the commands it runs. When they say nothing (a script file, an unknown package), its name decides,
 * unless the file asks for a lease itself.
 *
 * @param {{script: string, args: string[], cwd: string|null}} call
 * @param {Reading} reading
 * @param {number} depth
 * @returns {Verdict|null}
 */
function judgeScript(call, reading, depth) {
  let script = packageScript(call);
  let commands = script ? shellCommands(script.text, {
    cwd: script.cwd,
    home: reading.home,
  }) : [];
  let verdict = together(commands.map(command => judge(command, reading, depth + 1)).filter(Boolean));
  if (verdict) return verdict;
  if (!HEAVY_SCRIPT_NAME.test(call.script) || commands.some(command => command.leased || scriptAdmitsItself(command))) return null;
  let test = call.script.startsWith('test');
  return {
    profile: !test ? 'build' : BROWSER_NAME.test(call.script) ? 'browser' : 'heavy-test',
    workers: 1,
    assumed: 0,
  };
}

/**
 * @param {ShellCommand[]} commands
 * @param {Reading} reading
 * @returns {HeavyCommand|null}
 */
function heaviest(commands, reading) {
  let found = commands.map(command => ({
    command,
    verdict: judge(command, reading),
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
    }), { home });
  } catch (error) {
    if (!(error instanceof ShellLimitError)) throw error;
  }
  return found ? {
    heavy: true,
    ...found,
  } : { heavy: false };
}

/**
 * The workers a command starts at once, so its reservation covers them, also inside another `op run`.
 *
 * @param {string[]} argv
 * @param {{cwd?: string, home?: string}} [options]
 * @returns {{workers: number, assumed: number}|null} null for a command that is not known as heavy
 */
export function commandWorkers(argv, { cwd = process.cwd(), home = os.homedir() } = {}) {
  try {
    let found = heaviest(argvCommands(argv, {
      cwd,
      home,
    }), {
      home,
      insideLease: true,
    });
    return found && {
      workers: found.workers,
      assumed: found.assumed,
    };
  } catch (error) {
    if (error instanceof ShellLimitError) return null;
    throw error;
  }
}

/**
 * The command with a limit for its workers, where the runner has an option for it and is named directly.
 *
 * @param {string[]} argv a command that does not state its workers
 * @param {number} workers
 * @returns {string[]|null} null when the runner cannot be told: a package script, a wrapper, an unknown tool, or a
 *   command that already has such an option, also with a value that cannot be read here
 */
export function limitWorkers(argv, workers) {
  let [program, ...args] = argv;
  if (path.basename(program) === 'node') {
    let { options } = nodeArguments(args);
    return options.includes('--test') ? [program, `--test-concurrency=${workers}`, ...args] : null;
  }
  let call = packageCall({
    name: path.basename(program),
    args,
    cwd: null,
    piped: false,
    leased: false,
  });
  let tool = path.basename(call?.tool?.[0] ?? program).replace(/@[^@]*$/, '');
  let stated = namedWorkers(tool, args) !== null || args.some(arg => workerOption(tool, arg) || /^--min-?workers\b/i.test(arg));
  return ['vitest', 'jest'].includes(tool) && !stated && !args.includes('--') ? [...argv, `--maxWorkers=${workers}`] : null;
}

/**
 * The refusal of an unwrapped heavy command, or null when the command may run.
 * @param {string} command
 * @param {string} mark prefix that identifies the guard
 * @param {{wrapper?: string, cwd?: string|null, wakes?: boolean, single?: boolean}} [options] how the run calls the
 *   wrapper, where the command runs, whether the runner starts a new turn when a background command ends, and whether
 *   the run may use the wrapper only as a single command (a read-only run)
 * @returns {string|null}
 */
export function operationGuardRefusal(command, mark, { wrapper = 'agent-pool op run', cwd = null, wakes = false, single = false } = {}) {
  let verdict = classifyCommand(command, { cwd });
  if (!verdict.heavy) return null;
  let call = `${wrapper} --profile ${verdict.profile} --label "<short label>"`;
  let workers = verdict.assumed > verdict.workers
    ? ' It does not state its workers, so it reserves a share of the host; a stated smaller number starts sooner.'
    : verdict.workers > 1 ? ` Its ${verdict.workers} workers count as cores; fewer workers start sooner.` : '';
  return `${mark} \`${verdict.segment}\` is a heavy operation and must queue for host capacity. Run it as `
    + (wakes
      ? `\`${call} -- <command>\` in the background (run_in_background) and end your turn: you are woken when it exits, and no turn is spent while it waits.`
      : `\`${call} --timeout <seconds> -- <command>\` in the foreground and wait for its end, with a tool timeout that also covers the queue: nothing wakes you later.`)
    + (single ? ` ${SINGLE_WRAPPED_CHECK}` : '')
    + workers;
}

/**
 * The same rule as permission rules, for a runner that takes patterns instead of a hook (OpenCode; the last match wins).
 * No denied pattern matches a wrapped command. A pattern cannot see what a package script runs, so the scripts of
 * the folder's package that are not heavy, such as one that queues by itself, are allowed by name.
 *
 * @param {string|null} [cwd]
 * @returns {Record<string, 'deny'|'allow'>}
 */
export function heavyCommandRules(cwd = null) {
  let denied = [
    ...MANAGERS.flatMap(manager => ['test*', 'run test*', 'build*', 'run build*', 'install*', 'ci*', 'add *'].map(words => `${manager} ${words}`)),
    'node --test*',
    'node -* --test *',
    ...Object.keys(TOOLS).flatMap(tool => [`${tool} *`, `npx ${tool}*`]),
    ...Object.entries(SUBCOMMANDS).flatMap(([tool, words]) => Object.keys(words).map(word => `${tool} ${word}*`)),
  ];
  let light = packageScriptNames(cwd).filter(name => HEAVY_SCRIPT_NAME.test(name) && /^[\w:.-]+$/.test(name)
    && !classifyCommand(`npm run ${name}`, { cwd }).heavy);
  return {
    ...Object.fromEntries(denied.map(pattern => [pattern, 'deny'])),
    ...Object.fromEntries(light.flatMap(name => MANAGERS.flatMap(manager => [`${manager} run ${name}`, `${manager} run ${name} *`]))
      .map(pattern => [pattern, 'allow'])),
  };
}

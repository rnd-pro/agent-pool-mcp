/**
 * Which shell commands only read, for the run guard's orchestrate-only and read-only runs (claude-run-guard.js) and
 * the consultation resources a read uses (consultation-modes.js). A command is split into its parts (shell-parts.js),
 * each judged by its words, its arguments (read-only-arguments.js) and its sed script (sed-script.js). The checks an
 * audit runs are judged here as well.
 *
 * @module agent-pool/runner/read-only-shell
 */

import { isProjectGraphCliRead } from './project-graph-reads.js';
import { findWrites, gitArgumentsRead, nodeTestReadOnly, relativeInsideRepository, writesThroughArguments } from './read-only-arguments.js';
import { sedReadOnly } from './sed-script.js';
import { shellParts } from './shell-parts.js';

export const BOARD_TOOL = 'workflow_board';

const GIT_HISTORY_WRITES = new Set([
  'am',
  'cherry-pick',
  'commit',
  'merge',
  'pull',
  'push',
  'rebase',
  'reset',
  'revert',
  'tag',
  'update-ref',
]);

const READ_ONLY_COMMANDS = new Set([
  'cat',
  'cd',
  'du',
  'file',
  'grep',
  'head',
  'jq',
  'ls',
  'pwd',
  'rg',
  'sort',
  'stat',
  'tail',
  'tree',
  'uniq',
  'wc',
  'which',
]);

const READ_ONLY_GIT = new Set([
  'blame',
  'branch',
  'cat-file',
  'describe',
  'diff',
  'grep',
  'log',
  'ls-files',
  'merge-base',
  'remote',
  'rev-parse',
  'shortlog',
  'show',
  'status',
]);

// Shell commands an audit may run besides reads: tests, lint, type checks and Project Graph reads.
const CHECK_SCRIPT = /^(test|lint|check|types|typecheck|audit|verify)([:._-][\w:.-]*)?$/;
// Options a check script may take after `--`: the test filters and limits of the Node test runner.
const CHECK_FORWARDED_OPTION = /^--(grep|test-name-pattern|test-skip-pattern|test-only|test-concurrency|test-timeout)(=|$)/;
// Options of the operation wrapper that a read-only run may set, with their values.
const WRAPPER_OPTIONS = {
  '--profile': /^[a-z][a-z0-9-]*$/,
  '--label': /^[\w.,:/@+#][\w .,:/@+#-]*$/,
  '--timeout': /^\d+$/,
};
const READ_ONLY_TEXT_COMMANDS = new Set([
  'basename',
  'cmp',
  'comm',
  'cut',
  'date',
  'diff',
  'dirname',
  'echo',
  'false',
  'nl',
  'printf',
  'realpath',
  'test',
  'tr',
  'true',
]);

// Commands whose arguments cannot write a file or run a program, so a parameter expansion in them is harmless.
const EXPANSION_SAFE_COMMANDS = new Set([
  'basename',
  'cat',
  'cd',
  'cmp',
  'comm',
  'cut',
  'diff',
  'dirname',
  'du',
  'echo',
  'false',
  'grep',
  'head',
  'jq',
  'ls',
  'nl',
  'printf',
  'pwd',
  'realpath',
  'stat',
  'tail',
  'test',
  'tr',
  'true',
  'wc',
  'which',
]);

const BOARD_CLI_SCRIPT = /(^|\/)mcp-agent-portal\.js$/;
const FAIL_AT_BASE_SCRIPT = /^(packages\/agent-pool-mcp\/)?scripts\/fail-at-base\.js$/;

/**
 * @param {string[]} words the words after `git`
 * @returns {number} the index of the subcommand in the words, or -1
 */
function gitSubcommandIndex(words) {
  for (let index = 0; index < words.length; index++) {
    let word = words[index];
    if (word === '-C' || word === '-c') {
      index += 1;
      continue;
    }
    if (!word.startsWith('-')) return index;
  }
  return -1;
}

/**
 * @param {string[]} words the words after `git`
 * @returns {string|undefined}
 */
function gitSubcommand(words) {
  let index = gitSubcommandIndex(words);
  return index === -1 ? undefined : words[index];
}

/**
 * @param {string[]} args the words after `git`
 * @returns {boolean} a read-only subcommand whose arguments only read, with no config or program override before it
 */
function gitReadOnly(args) {
  let index = gitSubcommandIndex(args);
  if (index === -1) return false;
  if (args.slice(0, index).some(arg => arg === '-c' || arg.startsWith('--config-env') || arg.startsWith('--exec-path'))) return false;
  let subcommand = args[index];
  return READ_ONLY_GIT.has(subcommand) && gitArgumentsRead(subcommand, args.slice(index + 1));
}

/**
 * @param {string[]} words one part's words
 * @returns {boolean} a command whose write depends on how many words it receives: a glob that expands into an extra
 * word would write (uniq's output operand, a date setting, a new git branch)
 */
function countSensitive(words) {
  let [name, ...args] = words;
  if (name === 'git') return gitSubcommand(args) === 'branch';
  return name === 'uniq' || name === 'date';
}

/**
 * The command's parts (shell-parts.js) as words, or null when the command substitutes, groups, writes through a
 * redirection, is empty, expands a parameter in a command whose arguments could then become options, or globs in
 * a command whose writes depend on the number of words.
 *
 * @param {string} command
 * @returns {import('./shell-parts.js').ShellPart[]|null}
 */
function commandParts(command) {
  let text = String(command ?? '');
  if (!text.trim()) return null;
  let parts = shellParts(text);
  if (!parts || parts.some(({ words, expands }) => expands && !EXPANSION_SAFE_COMMANDS.has(words[0]))) return null;
  if (parts.some(({ words, globs }) => globs && countSensitive(words))) return null;
  return parts;
}

/**
 * Whether the words are the Portal's workflow board CLI call: `node <.../mcp-agent-portal.js> call workflow_board`.
 *
 * @param {string[]} words
 * @returns {boolean}
 */
function isBoardCli(words) {
  let [name, script, command, tool] = words;
  return name === 'node' && BOARD_CLI_SCRIPT.test(script ?? '') && command === 'call' && tool === BOARD_TOOL;
}

/**
 * @param {string[]} args the words after `node`
 * @returns {boolean} `node scripts/fail-at-base.js --base <ref> <test files>`, the audit's fail-at-base check
 */
function failAtBaseCall(args) {
  let [script, flag, base, ...tests] = args;
  return FAIL_AT_BASE_SCRIPT.test(script ?? '')
    && flag === '--base'
    && Boolean(base) && !base.startsWith('-')
    && tests.length > 0
    && tests.every(test => !test.startsWith('-') && relativeInsideRepository(test));
}

/**
 * Whether the words start a Project Graph CLI invocation: `npx project-graph-mcp <command>` or `node <project-graph path> <command>`.
 *
 * @param {string[]} words
 * @returns {boolean}
 */
function invokesProjectGraphCli(words) {
  let [name, first] = words;
  return (name === 'npx' && first === 'project-graph-mcp') || (name === 'node' && /project-graph/.test(first ?? ''));
}

/**
 * Whether a Project Graph CLI invocation runs a read command: the command word, not the arguments, decides.
 *
 * @param {string[]} words
 * @returns {boolean}
 */
function projectGraphCliRead(words) {
  return invokesProjectGraphCli(words) && isProjectGraphCliRead(words[2]);
}

/**
 * Whether a command word only reads, judged by its arguments too (read-only-arguments.js).
 *
 * @param {string[]} words one part's words
 * @returns {boolean}
 */
function readOnlyPart(words) {
  if (!words.length) return true;
  let [name, ...args] = words;
  if (name === 'git') return gitReadOnly(args);
  if (name === 'find') return !findWrites(args);
  if (name === 'node') return isBoardCli(words);
  return READ_ONLY_COMMANDS.has(name) && !writesThroughArguments(name, args);
}

/**
 * A check an audit runs: a test, lint or type check script, ESLint without fixes, the Node test runner,
 * a TypeScript check without output, a Project Graph read, a sed that only prints, or a text command that only prints.
 *
 * @param {string[]} words one part's words
 * @returns {boolean}
 */
function checkPart(words) {
  let [name, ...args] = words;
  if (READ_ONLY_TEXT_COMMANDS.has(name)) return !writesThroughArguments(name, args);
  if (name === 'sed') return sedReadOnly(args);
  if (name === 'npm' || name === 'pnpm' || name === 'yarn') return packageCheck(name, args);
  if (name === 'npx') {
    let [first] = args;
    if (first === 'eslint') return !args.some(arg => arg.startsWith('--fix') || arg === '-o' || arg.startsWith('--output-file') || arg.startsWith('--cache'));
    if (first === 'tsc') return args.includes('--noEmit');
    return projectGraphCliRead(words);
  }
  if (name === 'node') {
    if (args[0] === '--check') return true;
    if (failAtBaseCall(args)) return true;
    if (invokesProjectGraphCli(words)) return projectGraphCliRead(words);
    return nodeTestReadOnly(args);
  }
  return false;
}

/**
 * `npm [--prefix <dir>] test` or `npm [--prefix <dir>] run <check script>`; the prefix is a relative folder.
 * Options before `--` belong to the package manager and are refused; after `--` only CHECK_FORWARDED_OPTION
 * and plain arguments reach the script.
 *
 * @param {string} name the package manager
 * @param {string[]} args the words after it
 * @returns {boolean}
 */
function packageCheck(name, args) {
  let rest = args;
  if (name === 'npm' && args[0] === '--prefix') {
    if (!relativeInsideRepository(args[1])) return false;
    rest = args.slice(2);
  } else if (name === 'npm' && args[0]?.startsWith('--prefix=')) {
    if (!relativeInsideRepository(args[0].slice('--prefix='.length))) return false;
    rest = args.slice(1);
  }
  let [first, second] = rest;
  let isCheck = first === 'test' || first === 't' || (first === 'run' && CHECK_SCRIPT.test(second ?? ''));
  return isCheck && scriptArgumentsAllowed(rest.slice(first === 'run' ? 2 : 1));
}

/**
 * @param {string[]} args the words after the script name
 * @returns {boolean} no option before `--`, and after `--` only plain words and CHECK_FORWARDED_OPTION
 */
function scriptArgumentsAllowed(args) {
  let separator = args.indexOf('--');
  let managerArgs = separator === -1 ? args : args.slice(0, separator);
  if (managerArgs.some(arg => arg.startsWith('-'))) return false;
  let forwarded = separator === -1 ? [] : args.slice(separator + 1);
  return forwarded.every(arg => !arg.startsWith('-') || CHECK_FORWARDED_OPTION.test(arg));
}

/**
 * Whether a shell command only reads: every piped or chained part is a read-only command, and nothing is
 * written through a redirection. The Portal's workflow board CLI is allowed: it is the delegation path.
 *
 * @param {string} command
 * @returns {boolean}
 */
export function isReadOnlyCommand(command) {
  let parts = commandParts(command);
  return Boolean(parts) && parts.every(({ words }) => readOnlyPart(words));
}

/**
 * Whether a read-only run may run a shell command: every part reads or is a check (checkPart).
 *
 * @param {string} command
 * @returns {boolean}
 */
export function isReadOnlyCheckCommand(command) {
  let parts = commandParts(command);
  return Boolean(parts) && parts.every(({ words }) => readOnlyPart(words) || checkPart(words));
}

/**
 * Whether the command is one check (checkPart) that the operation wrapper runs, so a read-only run whose tests must queue
 * keeps the checks it may run and gets no others. The words before the command must be the wrapper's own, then only
 * options that name or limit the operation; the command is judged as if it stood alone.
 *
 * @param {string} command
 * @param {string} wrapper the wrapper command the run is told to use
 * @returns {boolean}
 */
export function isWrappedCheckCommand(command, wrapper) {
  let parts = commandParts(String(command ?? '').trim());
  let prefix = shellParts(wrapper)?.[0]?.words;
  if (parts?.length !== 1 || !prefix?.length) return false;
  let { words } = parts[0];
  if (prefix.some((word, index) => words[index] !== word)) return false;
  let index = prefix.length;
  while (words[index] !== '--') {
    let [option, inline] = (words[index] ?? '').split(/=(.*)/s);
    let value = inline ?? words[index + 1];
    if (!Object.hasOwn(WRAPPER_OPTIONS, option) || !WRAPPER_OPTIONS[option].test(value ?? '')) return false;
    index += inline === undefined ? 2 : 1;
  }
  return checkPart(words.slice(index + 1));
}

/**
 * The git subcommand of a shell command that writes history (commit, push, merge, rebase, tag, ...), or null.
 * Matches every `git` word, so a write chained or piped after another command is found too; a subcommand that
 * holds a parameter expansion is treated as a write, since its value is unknown here.
 *
 * @param {string} command
 * @returns {string|null}
 */
export function gitHistoryWrite(command) {
  let words = String(command ?? '').split(/[\s;&|()<>`'"]+/).filter(Boolean);
  for (let index = 0; index < words.length; index++) {
    if (words[index] !== 'git') continue;
    let subcommand = gitSubcommand(words.slice(index + 1));
    if (GIT_HISTORY_WRITES.has(subcommand) || subcommand?.includes('$')) return subcommand;
  }
  return null;
}

/**
 * The Git calls named in a shell line, chained and quoted ones included, by their words only.
 *
 * @param {string} command
 * @returns {{subcommand: string|undefined, args: string[]}[]}
 */
export function gitCalls(command) {
  let calls = [];
  for (let part of String(command ?? '').split(/[;&|()<>`\n]+/)) {
    let words = part.split(/[\s'"]+/).filter(Boolean);
    for (let index = 0; index < words.length; index++) {
      if (words[index].split('/').at(-1) !== 'git') continue;
      let rest = words.slice(index + 1);
      let at = gitSubcommandIndex(rest);
      if (at !== -1) calls.push({
        subcommand: rest[at],
        args: rest.slice(at + 1),
      });
    }
  }
  return calls;
}

// Reads that touch no file: they use no consultation resource.
const FILE_FREE_COMMANDS = new Set([
  'cd',
  'pwd',
  'which',
  'basename',
  'date',
  'dirname',
  'echo',
  'false',
  'printf',
  'true',
]);

// Filters that read only the pipe when they name no file: the number of operands they take besides files.
const STDIN_FILTERS = {
  head: 0,
  tail: 0,
  sort: 0,
  uniq: 0,
  wc: 0,
  nl: 0,
  cut: 0,
  tr: 2,
  grep: 1,
  rg: 1,
  jq: 1,
};

/**
 * @param {string[]} words a filter's words, unquoted
 * @param {number} operands
 * @returns {boolean} the filter names no file
 */
function pipeOnly(words, operands) {
  let named = words.slice(1).filter((word, index, list) => !word.startsWith('-') && !/^\d+$/.test(word) && !/^-[nc]$/.test(list[index - 1] ?? ''));
  return named.length <= operands;
}

/**
 * @param {string[]} words one part's words
 * @returns {boolean} a file read: a read-only command, a sed that only prints, or a find without actions
 */
function fileReadPart(words) {
  let [name, ...args] = words;
  if (name === 'find') return !findWrites(args);
  if (name === 'sed') return sedReadOnly(args);
  if (!READ_ONLY_COMMANDS.has(name) && !READ_ONLY_TEXT_COMMANDS.has(name)) return false;
  return !writesThroughArguments(name, args);
}

/**
 * The resources a read-only shell command uses (consultation-modes.js): `git` for git reads,
 * `projectGraph` for Project Graph reads, `projectFiles` for file reads. Null when a part is not a plain
 * read: a check, a write, the board CLI, a redirection or a command substitution.
 *
 * @param {string} command
 * @returns {string[]|null}
 */
export function readCommandResources(command) {
  let parts = commandParts(command);
  if (!parts) return null;
  let used = new Set();
  for (let { words, separator } of parts) {
    if (!words.length) continue;
    let [name, ...args] = words;
    if (separator === '|' && Object.hasOwn(STDIN_FILTERS, name) && pipeOnly(words, STDIN_FILTERS[name]) && !writesThroughArguments(name, args)) continue;
    if (name === 'git') {
      if (!gitReadOnly(args)) return null;
      used.add('git');
      continue;
    }
    if (invokesProjectGraphCli(words)) {
      if (!projectGraphCliRead(words)) return null;
      used.add('projectGraph');
      continue;
    }
    if (FILE_FREE_COMMANDS.has(name)) {
      if (writesThroughArguments(name, args)) return null;
      continue;
    }
    if (!fileReadPart(words)) return null;
    used.add('projectFiles');
  }
  return [...used];
}

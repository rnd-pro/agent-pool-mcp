/**
 * Arguments of the read-only commands that write a file or run another program: the rules the run guard applies
 * after a command name passes (read-only-calls.js). Long options match by an unambiguous prefix, as GNU getopt and
 * git accept them.
 *
 * @module agent-pool/runner/read-only-arguments
 */

const UNIQ_VALUE_OPTIONS = new Set(['-f', '-s', '-w', '--skip-fields', '--skip-chars', '--check-chars']);
const FIND_WRITE_ACTIONS = new Set(['-exec', '-execdir', '-ok', '-okdir', '-delete', '-fprint', '-fprint0', '-fprintf', '-fls']);
const BRANCH_OPTIONS = new Set([
  '--all',
  '--remotes',
  '--verbose',
  '--list',
  '--show-current',
  '--quiet',
  '--ignore-case',
  '--omit-empty',
  '--no-abbrev',
  '--abbrev',
  '--color',
  '--no-color',
  '--column',
  '--no-column',
  '--contains',
  '--no-contains',
  '--merged',
  '--no-merged',
  '--points-at',
  '--sort',
  '--format',
]);
const BRANCH_VALUE_OPTIONS = new Set([
  '--contains',
  '--no-contains',
  '--merged',
  '--no-merged',
  '--points-at',
  '--sort',
  '--format',
]);
const BRANCH_SHORT_OPTIONS = /^-[arvlqi]+$/;
const GREP_OPTIONS = { required: 'eABCmf', optional: 'O' };
const SORT_OPTIONS = { required: 'oSTt' };
const TREE_OPTIONS = { required: 'HILPTo' };
const FILE_OPTIONS = { required: 'fmFPe' };
const DATE_OPTIONS = { required: 'rvfdt', optional: 'I' };
const REMOTE_OPTIONS = new Set(['-v', '--verbose', '-n', '--push', '--all']);
const REMOTE_READ_SUBCOMMANDS = new Set(['show', 'get-url']);
const NODE_TEST_VALUE_OPTIONS = new Set([
  '--test-concurrency',
  '--test-timeout',
  '--test-name-pattern',
  '--test-skip-pattern',
  '--test-shard',
  '--test-isolation',
]);
const NODE_TEST_FLAG_OPTIONS = new Set(['--test-only', '--test-force-exit']);
const NODE_TEST_REPORT_DESTINATIONS = new Set(['stdout', 'stderr']);
const NODE_TEST_BUILT_IN_REPORTERS = new Set(['spec', 'tap', 'dot', 'junit', 'lcov']);

/**
 * @param {string} arg
 * @param {string} name a long option name without its dashes
 * @returns {boolean} the argument is that option, or an unambiguous prefix of it, with or without a value
 */
function isOptionPrefix(arg, name) {
  let match = /^--([a-z][a-z-]*)(=|$)/.exec(arg);
  return match !== null && name.startsWith(match[1]);
}

/**
 * Reads short options as getopt does: a value option takes the rest of its word, or the next word when nothing
 * follows it, and an optional value (`optional`) is only ever attached. The letters stop at the first value option.
 *
 * @param {string[]} args
 * @param {{required?: string, optional?: string}} [options] the short options that take a value, and those that take an attached one
 * @returns {{letters: string, operands: string[]}} the option letters read, and the words that are operands
 */
function scanShort(args, { required = '', optional = '' } = {}) {
  let letters = '';
  let operands = [];
  for (let index = 0; index < args.length; index++) {
    let arg = args[index];
    if (arg === '--') {
      operands.push(...args.slice(index + 1));
      break;
    }
    if (!arg.startsWith('-') || arg === '-') {
      operands.push(arg);
      continue;
    }
    if (arg.startsWith('--')) continue;
    for (let position = 1; position < arg.length; position++) {
      let letter = arg[position];
      letters += letter;
      if (required.includes(letter)) {
        if (position === arg.length - 1) index++;
        break;
      }
      if (optional.includes(letter)) break;
    }
  }
  return { letters, operands };
}

/**
 * @param {string} arg
 * @returns {string} the option name before any `=` value
 */
function optionName(arg) {
  let equals = arg.indexOf('=');
  return equals === -1 ? arg : arg.slice(0, equals);
}

/**
 * @param {string[]} args
 * @param {Set<string>} valueOptions options that take the next word as their value
 * @returns {number} the operands (words that are not options or option values)
 */
function operandCount(args, valueOptions) {
  let count = 0;
  let ended = false;
  for (let index = 0; index < args.length; index++) {
    let arg = args[index];
    if (ended || arg === '-') {
      count++;
      continue;
    }
    if (arg === '--') {
      ended = true;
      continue;
    }
    if (valueOptions.has(arg)) {
      index++;
      continue;
    }
    if (!arg.startsWith('-')) count++;
  }
  return count;
}

/**
 * @param {string[]} args the words after `git branch`
 * @returns {boolean} lists branches: no branch is created, renamed, copied, deleted or configured; a bare word is a pattern only with --list
 */
function branchReadOnly(args) {
  let listing = args.some(arg => arg === '--list' || (BRANCH_SHORT_OPTIONS.test(arg) && arg.includes('l')));
  return args.every((arg, index) => {
    if (BRANCH_SHORT_OPTIONS.test(arg)) return true;
    if (arg.startsWith('-')) return BRANCH_OPTIONS.has(optionName(arg));
    return listing || BRANCH_VALUE_OPTIONS.has(args[index - 1]);
  });
}

/**
 * @param {string[]} args the words after `git remote`
 * @returns {boolean} lists or shows remotes: no remote is added, renamed, removed or changed
 */
function remoteReadOnly(args) {
  if (args.some(arg => arg.startsWith('-') && !REMOTE_OPTIONS.has(arg))) return false;
  let subcommand = args.find(arg => !arg.startsWith('-'));
  return subcommand === undefined || REMOTE_READ_SUBCOMMANDS.has(subcommand);
}

const GIT_ARGUMENT_RULES = new Map([
  ['branch', branchReadOnly],
  ['remote', remoteReadOnly],
  ['diff', args => !args.some(arg => isOptionPrefix(arg, 'output'))],
  ['log', args => !args.some(arg => isOptionPrefix(arg, 'output'))],
  ['show', args => !args.some(arg => isOptionPrefix(arg, 'output'))],
  ['grep', args => !args.some(arg => isOptionPrefix(arg, 'open-files-in-pager')) && !scanShort(args, GREP_OPTIONS).letters.includes('O')],
]);

/**
 * @param {string} subcommand
 * @param {string[]} args the words after the subcommand
 * @returns {boolean} the subcommand's arguments only read
 */
export function gitArgumentsRead(subcommand, args) {
  let rule = GIT_ARGUMENT_RULES.get(subcommand);
  return rule ? rule(args) : true;
}

const WRITING_ARGUMENTS = new Map([
  ['sort', args => /[oT]/.test(scanShort(args, SORT_OPTIONS).letters)
    || args.some(arg => isOptionPrefix(arg, 'output') || isOptionPrefix(arg, 'compress-program') || isOptionPrefix(arg, 'temporary-directory'))],
  ['uniq', args => operandCount(args, UNIQ_VALUE_OPTIONS) > 1],
  ['tree', args => /[oR]/.test(scanShort(args, TREE_OPTIONS).letters)],
  ['rg', args => args.some(arg => isOptionPrefix(arg, 'pre') || isOptionPrefix(arg, 'hostname-bin'))],
  ['date', args => {
    let { letters, operands } = scanShort(args, DATE_OPTIONS);
    return /[sdt]/.test(letters)
      || args.some(arg => isOptionPrefix(arg, 'set') || isOptionPrefix(arg, 'date'))
      || operands.some(operand => !operand.startsWith('+'));
  }],
  ['file', args => scanShort(args, FILE_OPTIONS).letters.includes('C') || args.some(arg => isOptionPrefix(arg, 'compile'))],
]);

/**
 * @param {string} name the command word
 * @param {string[]} args the words after it
 * @returns {boolean} the arguments write a file or run another program
 */
export function writesThroughArguments(name, args) {
  let writes = WRITING_ARGUMENTS.get(name);
  return writes ? writes(args) : false;
}

/**
 * @param {string[]} args the words after `find`
 * @returns {boolean} an action that writes a file, deletes, or runs a program
 */
export function findWrites(args) {
  return args.some(arg => FIND_WRITE_ACTIONS.has(arg));
}

/**
 * @param {string} path
 * @returns {boolean} a relative path with no scheme and no parent segment: a file or folder inside the package
 */
export function relativeInsideRepository(path) {
  return typeof path === 'string'
    && path !== ''
    && !path.startsWith('/')
    && !/^[a-z][a-z0-9+.-]*:/i.test(path)
    && !path.split('/').includes('..');
}

/**
 * @param {string[]} args the words after `node`
 * @returns {boolean} a Node test run: `--import` modules inside the package, `--test` and test options, and test files
 */
export function nodeTestReadOnly(args) {
  let testing = false;
  for (let index = 0; index < args.length; index++) {
    let arg = args[index];
    if (!arg.startsWith('-')) {
      if (!testing || !relativeInsideRepository(arg)) return false;
      continue;
    }
    let equals = arg.indexOf('=');
    let name = optionName(arg);
    let inline = equals === -1 ? undefined : arg.slice(equals + 1);
    if (name === '--test' && inline === undefined) {
      testing = true;
      continue;
    }
    if (name === '--import') {
      let path = inline ?? args[++index];
      if (!relativeInsideRepository(path)) return false;
      continue;
    }
    if (name === '--test-reporter') {
      let reporter = inline ?? args[++index];
      if (!NODE_TEST_BUILT_IN_REPORTERS.has(reporter) && !relativeInsideRepository(reporter)) return false;
      continue;
    }
    if (name === '--test-reporter-destination') {
      let destination = inline ?? args[++index];
      if (!NODE_TEST_REPORT_DESTINATIONS.has(destination)) return false;
      continue;
    }
    if (NODE_TEST_VALUE_OPTIONS.has(name)) {
      if (inline === undefined) index++;
      continue;
    }
    if (NODE_TEST_FLAG_OPTIONS.has(name) && inline === undefined) continue;
    return false;
  }
  return testing;
}

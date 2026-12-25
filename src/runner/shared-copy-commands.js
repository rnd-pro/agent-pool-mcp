/**
 * Which shell commands a run in a shared copy may not give: a Git command that may change files, the index, branches or
 * settings for every card, lint-staged, and the installation of packages.
 *
 * A line is judged twice. Where the shell reads `git` as a command, only the commands known to read pass, so an alias or
 * a new command is refused. In the rest of the text, for example the argument of `sh -c`, only the names of writing
 * commands are found, because a text can also just mention Git.
 *
 * @module agent-pool/runner/shared-copy-commands
 */

import { classifyCommand } from '../operations/command-classes.js';
import { gitCallOf, gitCalls } from './git-calls.js';
import { gitArgumentsRead } from './read-only-arguments.js';
import { READ_ONLY_GIT } from './read-only-shell.js';
import { shellParts } from './shell-parts.js';

// Words that can stand before a command, besides variables, options and numbers.
const PREFIXES = new Set([
  '!', '{', 'builtin', 'command', 'do', 'elif', 'else', 'env', 'exec', 'if', 'nice', 'nohup', 'sudo', 'then', 'time', 'timeout', 'until',
  'while', 'xargs',
]);

const GIT_READS = new Set([
  ...READ_ONLY_GIT,
  'annotate', 'check-attr', 'check-ignore', 'cherry', 'clone', 'count-objects', 'diff-files', 'diff-index', 'diff-tree', 'for-each-ref',
  'fsck', 'hash-object', 'help', 'ls-remote', 'ls-tree', 'merge-tree', 'name-rev', 'patch-id', 'range-diff', 'rev-list', 'show-branch',
  'show-ref', 'var', 'verify-commit', 'version', 'whatchanged',
]);

const GIT_WRITES = new Set([
  'add', 'am', 'apply', 'bisect', 'checkout', 'checkout-index', 'cherry-pick', 'clean', 'commit', 'filter-branch', 'gc', 'merge', 'mv', 'prune',
  'pull', 'push', 'read-tree', 'rebase', 'repack', 'reset', 'restore', 'revert', 'rm', 'sparse-checkout', 'stage', 'switch', 'symbolic-ref',
  'update-index', 'update-ref',
]);

function operands(args) {
  return args.filter(arg => !arg.startsWith('-'));
}

// Commands that also read: the call passes only when its arguments say so.
const READING_FORMS = {
  stash: args => ['list', 'show'].includes(args[0]),
  config: args => args.some(arg => ['--get', '--get-all', '--get-regexp', '--list', '-l'].includes(arg)) || ['get', 'list'].includes(args[0]),
  worktree: args => args[0] === 'list',
  submodule: args => ['status', 'summary', undefined].includes(operands(args)[0]),
  reflog: args => !['expire', 'delete', 'drop'].includes(args[0]),
  // Without a target a fetch moves only the branches that stand for the remote.
  fetch: args => !operands(args).slice(1).some(refspec => refspec.includes(':')),
  tag: args => !args.length || args.some(arg => /^(?:-l|--list|-n\d*|--contains|--points-at)(?:=|$)/.test(arg)),
  branch: args => !args.some(arg => /^-[a-zA-Z]*[dDfmMcCu]/.test(arg)
    || /^--(?:delete|force|move|copy|edit-description|set-upstream-to|unset-upstream)(?:=|$)/.test(arg)),
};

/**
 * The commands of a line with their arguments, as the shell reads them.
 * @param {string} command
 * @returns {string[][]} empty when the line substitutes, groups or writes through a redirection
 */
function commandsOf(command) {
  return (shellParts(command) ?? []).map(({ words }) => {
    let start = words.findIndex(word => !PREFIXES.has(word) && !/^(?:-|\d|\w+=)/.test(word));
    return start === -1 ? [] : [words[start].split('/').at(-1), ...words.slice(start + 1)];
  }).filter(words => words.length);
}

function isGitRead({ subcommand, args, definesAlias }) {
  if (subcommand === undefined) return true;
  if (definesAlias) return false;
  if (GIT_READS.has(subcommand)) return gitArgumentsRead(subcommand, args);
  return Object.hasOwn(READING_FORMS, subcommand) && READING_FORMS[subcommand](args);
}

function namesGitWrite({ subcommand, args, definesAlias }) {
  if (subcommand === undefined) return false;
  if (definesAlias || GIT_WRITES.has(subcommand) || subcommand.includes('$')) return true;
  return Object.hasOwn(READING_FORMS, subcommand) && !READING_FORMS[subcommand](args);
}

/**
 * @param {string} command
 * @returns {string|null} the Git command of a shell line that may change the shared checkout for other cards
 */
export function sharedCopyGitWrite(command) {
  let write = commandsOf(command).filter(([name]) => name === 'git').map(([, ...words]) => gitCallOf(words)).find(call => !isGitRead(call))
    ?? gitCalls(command).find(namesGitWrite);
  return write ? [write.subcommand, write.args[0]].filter(Boolean).join(' ') : null;
}

const PACKAGE_RUNNERS = new Set(['bun', 'bunx', 'dlx', 'exec', 'node', 'npx', 'pnpm', 'pnpx', 'run', 'x', 'yarn']);

/**
 * @param {string} command
 * @returns {boolean} whether the line starts lint-staged, by itself or through a package runner
 */
export function runsLintStaged(command) {
  return command.split(/[;&|()<>`\n]+/).some(part => {
    let words = part.split(/[\s'"]+/).filter(Boolean);
    let at = words.findIndex(word => /^(?:\S*\/)?lint-staged(?:\.m?js)?(?:@\S*)?$/.test(word));
    let before = words.slice(0, Math.max(at, 0));
    return at !== -1 && (before.every(word => PREFIXES.has(word) || /^\w+=/.test(word)) || before.some(word => PACKAGE_RUNNERS.has(word.split('/').at(-1))));
  });
}

const PACKAGE_WRITES = new Set([
  'add', 'ci', 'clean-install', 'dedupe', 'i', 'in', 'install', 'link', 'prune', 'rebuild', 'remove', 'rm', 'un', 'uninstall', 'unlink',
  'up', 'update', 'upgrade',
]);
// The package managers, with the writing commands only they have.
const PACKAGE_MANAGERS = {
  npm: ['cit', 'it', 'install-ci-test', 'install-test'],
  pnpm: [],
  yarn: [],
  bun: [],
  pip: [],
  pip3: [],
  pipx: ['inject'],
  uv: ['lock', 'sync'],
  poetry: ['lock', 'sync'],
  pipenv: ['lock', 'sync'],
  cargo: [],
  gem: [],
  bundle: [],
  composer: ['require'],
  go: ['get', 'tidy', 'vendor'],
  corepack: ['enable', 'prepare', 'use'],
};
const INSTALLS_ALONE = new Set(['bundle', 'yarn']);
const RUNS_A_SCRIPT = ['run', 'exec', 'test', 't', 'x'];
// Names that a text hardly mentions by chance.
const NAMED_IN_TEXT = new Set(['npm', 'pnpm', 'yarn', 'bun', 'pip', 'pip3']);

function beforeScript(args) {
  let runs = args.findIndex(word => RUNS_A_SCRIPT.includes(word));
  return runs === -1 ? args : args.slice(0, runs);
}

function isInstallation([name, ...args]) {
  if (!Object.hasOwn(PACKAGE_MANAGERS, name)) return false;
  let words = operands(beforeScript(args));
  if (words[0] === 'audit' && words[1] === 'fix') return true;
  if (!args.some(arg => !arg.startsWith('-')) && INSTALLS_ALONE.has(name)) return !args.some(arg => /^(?:-v|-h|--version|--help)$/.test(arg));
  return words.some(word => PACKAGE_WRITES.has(word) || PACKAGE_MANAGERS[name].includes(word));
}

function namesInstallation(command) {
  return command.split(/[;&|()<>`\n]+/).some(part => {
    let words = part.split(/[\s'"]+/).filter(Boolean);
    let index = words.findIndex(word => NAMED_IN_TEXT.has(word.split('/').at(-1)));
    return index !== -1 && beforeScript(words.slice(index + 1)).some(word => PACKAGE_WRITES.has(word));
  });
}

/**
 * @param {string} command
 * @param {string|null|undefined} cwd
 * @returns {boolean} whether the line installs, removes or updates packages
 */
export function installsPackages(command, cwd) {
  // The words are read besides the operation classes: those name only the heaviest command of a line, and none in a wrapper.
  if (commandsOf(command).some(isInstallation) || namesInstallation(command)) return true;
  let judged = classifyCommand(command, { cwd });
  return judged.heavy && judged.profile === 'install';
}

/**
 * Run guard of a run in a shared copy: one checkout in which the runs of several cards work at the same time. Each card
 * holds the exact paths it changes, and the Portal alone commits, stages and moves the branch. The edit tools of a
 * run may change the paths its card holds and the folder of that card; the shell may not run a Git command that changes
 * files, the index, branches or settings for everyone, and may not install packages.
 *
 * The rule reads the text of a command: what a script does inside is found by the Portal, which compares the copy before
 * and after a run.
 *
 * @module agent-pool/runner/shared-copy-guard
 */

import fs from 'node:fs';
import path from 'node:path';
import { classifyCommand } from '../operations/command-classes.js';
import { isInside, realPath } from './read-dirs.js';
import { gitCalls } from './read-only-shell.js';

/** Runners whose hook sees every edit and shell call before it starts. */
export const SHARED_COPY_PROVIDERS = Object.freeze([
  'claude',
  'codex',
  'antigravity',
]);

/**
 * @typedef {object} SharedCopyScope
 * @property {string} root the shared checkout
 * @property {string} cardId
 * @property {string} claimsFile the Portal's list of the paths each card holds
 * @property {string} ownFolder the folder of the card in the checkout, for files Git ignores
 * @property {string|null} canonical the main checkout, which no card changes
 */

const EDIT_PATHS = Object.freeze({
  Edit: 'file_path',
  MultiEdit: 'file_path',
  Write: 'file_path',
  NotebookEdit: 'notebook_path',
});
const PATCH_TOOL = 'apply_patch';
const PATCH_PATH = /^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm;

/** The edit tools the claims rule judges. */
export const SHARED_COPY_EDIT_TOOLS = Object.freeze([
  ...Object.keys(EDIT_PATHS),
  PATCH_TOOL,
]);

const REFUSED = new Set([
  'add',
  'apply',
  'bisect',
  'checkout',
  'checkout-index',
  'clean',
  'filter-branch',
  'gc',
  'mv',
  'prune',
  'read-tree',
  'repack',
  'restore',
  'rm',
  'sparse-checkout',
  'switch',
  'symbolic-ref',
  'update-index',
]);

function firstWord(args) {
  return args.find(arg => !arg.startsWith('-')) ?? null;
}

// Commands that also read: the call passes only when its arguments say so.
const READING_FORMS = {
  stash: args => ['list', 'show'].includes(args[0]),
  config: args => args.some(arg => ['--get', '--get-all', '--get-regexp', '--list', '-l'].includes(arg)) || ['get', 'list'].includes(args[0]),
  worktree: args => args[0] === 'list',
  submodule: args => ['status', 'summary', null].includes(firstWord(args)),
  reflog: args => !['expire', 'delete', 'drop'].includes(args[0]),
  branch: args => !args.some(arg => /^-[a-zA-Z]*[dDfmMcCu]/.test(arg)
    || /^--(?:delete|force|move|copy|edit-description|set-upstream-to|unset-upstream)(?:=|$)/.test(arg)),
};

/**
 * @param {string} command
 * @returns {string|null} the Git command of a shell line that may change the shared checkout for other cards
 */
export function sharedCopyGitWrite(command) {
  for (let { subcommand, args } of gitCalls(command)) {
    if (REFUSED.has(subcommand) || subcommand?.includes('$')) return subcommand;
    if (Object.hasOwn(READING_FORMS, subcommand ?? '') && !READING_FORMS[subcommand](args)) return [subcommand, args[0]].filter(Boolean).join(' ');
  }
  return null;
}

const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun', 'pip', 'pip3']);
const PACKAGE_WRITES = new Set([
  'add', 'ci', 'clean-install', 'dedupe', 'i', 'in', 'install', 'link', 'prune', 'rebuild', 'remove', 'rm', 'un', 'uninstall', 'unlink',
  'up', 'update', 'upgrade',
]);

// The words are read besides the operation classes: those name only the heaviest command of a line, and none in a wrapper.
function installsPackages(command, cwd) {
  let named = command.split(/[;&|()<>`\n]+/).some(part => {
    let words = part.split(/[\s'"]+/).filter(Boolean);
    let index = words.findIndex(word => PACKAGE_MANAGERS.has(word.split('/').at(-1)));
    if (index === -1) return false;
    let args = words.slice(index + 1);
    let runs = args.findIndex(word => ['run', 'exec', 'test', 't', 'x'].includes(word));
    return (runs === -1 ? args : args.slice(0, runs)).some(word => PACKAGE_WRITES.has(word));
  });
  let judged = classifyCommand(command, { cwd });
  return named || (judged.heavy && judged.profile === 'install');
}

/**
 * The paths a card holds, or null when the list cannot be read.
 * @param {SharedCopyScope} scope
 * @returns {string[]|null}
 */
function heldPaths(scope) {
  try {
    let held = JSON.parse(fs.readFileSync(scope.claimsFile, 'utf8')).cards;
    return Object.hasOwn(held, scope.cardId) ? held[scope.cardId] : [];
  } catch {
    return null;
  }
}

function editTargets(tool, input) {
  if (tool !== PATCH_TOOL) return [input?.[EDIT_PATHS[tool]]].filter(value => typeof value === 'string' && value);
  let patch = [input?.command, input?.patch, input?.input].flat().filter(value => typeof value === 'string').join('\n');
  return [...patch.matchAll(PATCH_PATH)].map(match => match[1].trim());
}

function editRefusal(tool, input, scope, cwd) {
  let targets = editTargets(tool, input);
  if (!targets.length) return `${tool} names no file that can be checked, so it is refused.`;
  let root = realPath(scope.root);
  let held = heldPaths(scope);
  for (let target of targets) {
    // The folder is resolved and the last name kept: a link itself is an own path in Git.
    let named = path.resolve(cwd ?? scope.root, target);
    let real = path.join(realPath(path.dirname(named)), path.basename(named));
    if (isInside(root, real)) {
      let file = path.relative(root, real).split(path.sep).join('/');
      if (file.startsWith(`${scope.ownFolder}/`)) continue;
      if (!held) return 'the list of held files cannot be read, so no file of the shared copy may be edited now. Report this.';
      if (held.includes(file)) continue;
      return `${file} is not held by this card. Several cards work in this copy: first hold the file with workflow_board action=claim_files, `
        + `cardId=${scope.cardId}, files=["${file}"]. Temporary and output files go to ${scope.ownFolder}/.`;
    }
    if (scope.canonical && isInside(realPath(scope.canonical), real)) {
      return `${target} is in the main checkout, which no card changes. Edit the file in ${scope.root}.`;
    }
  }
  return null;
}

/**
 * Why a tool call breaks the rules of the shared copy, or null.
 *
 * @param {string} tool
 * @param {any} input
 * @param {{ sharedCopy?: SharedCopyScope, readOnly?: boolean }} guard
 * @param {string|null|undefined} cwd
 * @returns {string|null}
 */
export function sharedCopyRefusal(tool, input, guard, cwd) {
  let scope = guard.sharedCopy;
  if (!scope) return null;
  if (typeof input?.command === 'string' && tool !== PATCH_TOOL) {
    let write = sharedCopyGitWrite(input.command);
    if (write) {
      return `git ${write} is refused: several cards work in this copy, and it could change or lose their files. `
        + 'Undo your own edit by editing the file; the Portal stages and commits.';
    }
    if (installsPackages(input.command, cwd)) {
      return 'an installation is refused in the shared copy: it changes the packages of every card. Report which dependency is needed and why.';
    }
    return null;
  }
  // A read-only run has no edit tool; its own rules answer.
  if (guard.readOnly || !SHARED_COPY_EDIT_TOOLS.includes(tool)) return null;
  return editRefusal(tool, input, scope, cwd);
}

/**
 * @param {unknown} value the `sharedCopy` of a task scope
 * @returns {SharedCopyScope|null}
 */
export function sharedCopyScopeOf(value) {
  let scope = /** @type {any} */ (value);
  let names = ['root', 'cardId', 'claimsFile', 'ownFolder'];
  if (!scope || typeof scope !== 'object' || names.some(name => typeof scope[name] !== 'string' || !scope[name])) return null;
  return {
    root: scope.root,
    cardId: scope.cardId,
    claimsFile: scope.claimsFile,
    ownFolder: scope.ownFolder,
    canonical: typeof scope.canonical === 'string' ? scope.canonical : null,
  };
}

/**
 * Run guard of a run in a shared copy: one checkout in which the runs of several cards work at the same time. Each card
 * holds the exact paths it changes, and the Portal alone commits, stages and moves the branch. The edit tools of a
 * run may change the paths its card holds and the folder of that card; the shell may not run a Git command that changes
 * files, the index, branches or settings for everyone, and may not install packages.
 *
 * The rule reads the text of a command (shared-copy-commands.js). It keeps a run from a mistake, not from a script that
 * writes on purpose: what a script does inside is seen by the Portal, which compares the copy before and after a run.
 *
 * @module agent-pool/runner/shared-copy-guard
 */

import fs from 'node:fs';
import path from 'node:path';
import { isInside, realPath } from './read-dirs.js';
import { gitDeliveryHint } from './git-calls.js';
import { isReadOnlyCommand } from './read-only-shell.js';
import { installsPackages, runsLintStaged, sharedCopyGitWrite } from './shared-copy-commands.js';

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

// On these platforms two names that differ in letter case are one file.
const CASELESS = ['darwin', 'win32'].includes(process.platform);

/**
 * What names a file: two paths with one key are the same file.
 * @param {string} file
 * @returns {string}
 */
export function fileKey(file) {
  let text = file.normalize('NFC');
  return CASELESS ? text.toLowerCase() : text;
}

/**
 * The paths a card holds, or null when the list cannot be read.
 * @param {SharedCopyScope} scope
 * @returns {string[]|null}
 */
function heldPaths(scope) {
  try {
    let held = JSON.parse(fs.readFileSync(scope.claimsFile, 'utf8')).cards;
    return (Object.hasOwn(held, scope.cardId) ? held[scope.cardId] : []).map(fileKey);
  } catch {
    return null;
  }
}

function editTargets(tool, input) {
  if (tool !== PATCH_TOOL) return [input?.[EDIT_PATHS[tool]]].filter(value => typeof value === 'string' && value);
  let patch = [input?.command, input?.patch, input?.input].flat().filter(value => typeof value === 'string').join('\n');
  return [...patch.matchAll(PATCH_PATH)].map(match => match[1].trim());
}

function placeRefusal(real, target, { root, held, scope }) {
  if (isInside(root, real)) {
    let file = path.relative(root, real).split(path.sep).join('/');
    if (file.startsWith(`${scope.ownFolder}/`)) return null;
    if (!held) return 'the list of held files cannot be read, so no file of the shared copy may be edited now. Report this.';
    if (held.includes(fileKey(file))) return null;
    return `${file} is not held by this card. Several cards work in this copy: first hold the file with workflow_board action=claim_files, `
      + `cardId=${scope.cardId}, files=["${file}"]. Temporary and output files go to ${scope.ownFolder}/.`;
  }
  if (scope.canonical && isInside(realPath(scope.canonical), real)) {
    return `${target} is in the main checkout, which no card changes. Edit the file in ${scope.root}.`;
  }
  return null;
}

function editRefusal(tool, input, scope, cwd) {
  let targets = editTargets(tool, input);
  if (!targets.length) return `${tool} names no file that can be checked, so it is refused.`;
  let root = realPath(scope.root);
  let held = heldPaths(scope);
  for (let target of targets) {
    // A link is a file of its own in Git, but an edit writes the file it leads to: the card needs both.
    let named = path.resolve(cwd ?? scope.root, target);
    let link = path.join(realPath(path.dirname(named)), path.basename(named));
    for (let real of new Set([link, realPath(named)])) {
      let refusal = placeRefusal(real, target, { root, held, scope });
      if (refusal) return refusal;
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
    // A search can name any command as its text.
    if (isReadOnlyCommand(input.command)) return null;
    let write = sharedCopyGitWrite(input.command);
    if (write) {
      let hint = gitDeliveryHint(write);
      if (hint) return `Git writes are refused because several cards work in this copy. ${hint}`;
      return `git ${write} is refused: several cards work in this copy, and it could change or lose their files. `
        + 'Undo your own edit by editing the file; the Portal stages and commits.';
    }
    if (runsLintStaged(input.command)) {
      return 'lint-staged is refused in the shared copy: it stashes and resets the files of every card. Run the linter on your own files.';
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

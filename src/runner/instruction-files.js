/**
 * Instruction files of a Claude Code run: its repository's own files apply, files above it do not.
 *
 * Claude Code loads AGENTS.md, CLAUDE.md and rules from the working directory and every directory above it. Those above
 * the repository are somebody's personal setup for direct use; a run started here gets its instructions from its
 * role, run context and Team Memory. The exclusion is a per-run setting, so direct use of Claude Code is untouched.
 *
 * @module agent-pool/runner/instruction-files
 */

import fs from 'node:fs';
import path from 'node:path';

import { readProjectPaths, readProjectsRoot } from '../runtime/paths.js';

// Characters a pattern of the setting reads as its own syntax. Claude Code honors no backslash escape there, so `?`,
// any one character, stands for each.
const GLOB_CHARACTERS = /[\\*?[\]{}()!+@|]/g;

function realPath(dir) {
  try {
    return fs.realpathSync(dir);
  } catch {
    return path.resolve(dir);
  }
}

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8').trim();
  } catch {
    return null;
  }
}

/**
 * @param {string} parent
 * @param {string} dir
 * @returns {boolean} whether dir is the parent directory or below it
 */
function contains(parent, dir) {
  let relative = path.relative(parent, dir);
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

/**
 * @param {string} dir
 * @returns {string[]} the directory and those above it, nearest first
 */
function withParents(dir) {
  let parent = path.dirname(dir);
  return parent === dir ? [dir] : [dir, ...withParents(parent)];
}

/**
 * The checkout a directory with a `.git` entry belongs to: itself, also for a submodule, or for a linked worktree
 * inside its main checkout that main checkout.
 *
 * @param {string} dir
 * @returns {string|null} null when the directory is not the top of a checkout
 */
function checkoutRoot(dir) {
  let marker = path.join(dir, '.git');
  if (fs.existsSync(path.join(marker, 'HEAD'))) return dir;
  let target = readText(marker)?.match(/^gitdir: (.+)$/m)?.[1];
  if (!target) return null;
  let gitDir = path.resolve(dir, target);
  let commonDir = readText(path.join(gitDir, 'commondir'));
  if (!commonDir) return dir;
  let common = path.resolve(gitDir, commonDir);
  let main = path.dirname(common);
  return path.basename(common) === '.git' && contains(main, dir) ? main : dir;
}

/**
 * The highest directory whose instruction files belong to a run. In a repository it is the checkout root. Without
 * one it is the project folder registered in the Portal; the projects root is never such a project, because it
 * holds the others.
 *
 * @param {string} cwd
 * @param {{ projects?: () => string[], projectsRoot?: () => string|null }} [sources]
 * @returns {string|null} null when no directory at or above cwd belongs to the run
 */
export function instructionRoot(cwd, { projects = () => readProjectPaths(), projectsRoot = () => readProjectsRoot() } = {}) {
  let dirs = withParents(realPath(cwd));
  for (let dir of dirs) {
    let root = checkoutRoot(dir);
    if (root) return root;
  }
  let shared = projectsRoot();
  let known = new Set(projects().map(realPath));
  return dirs.find(dir => known.has(dir) && !(shared && contains(dir, realPath(shared)))) ?? null;
}

/**
 * `claudeMdExcludes` of a run: the instruction files and rules of every directory above its instruction root, or of
 * the working directory and all above it when it has none.
 *
 * @param {string} cwd
 * @param {Parameters<typeof instructionRoot>[1]} [sources]
 * @returns {string[]}
 */
export function instructionExcludes(cwd, sources) {
  let root = instructionRoot(cwd, sources);
  let dirs = root ? withParents(root).slice(1) : withParents(realPath(cwd));
  return dirs.flatMap((dir) => {
    let base = dir.replace(GLOB_CHARACTERS, '?').replace(/\/$/, '');
    return [
      `${base}/{AGENTS,CLAUDE,CLAUDE.local}.md`,
      `${base}/.claude/{AGENTS,CLAUDE}.md`,
      `${base}/.claude/rules/**`,
    ];
  });
}

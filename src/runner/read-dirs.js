/**
 * Directories one run may read besides its working directory (`read_dirs` of delegate_task). Claude Code runs
 * get a permission rule for each: unlike an additional working directory (`include_dirs`), a rule gives no write
 * access and loads no skills, commands or agents from the directory. Other providers have no such rule and
 * ignore the argument, and readDirsNotice tells the run so before its first tool call.
 *
 * A folder handed over to a card (TaskScope `folders`, its real path when the run started) is also held by the run guard:
 * a file tool is judged by the real path, so a link out of the folder is refused, and so are writes into it. A shell
 * command is refused only when its text names the folder: a relative path or a script is not recognized. The Portal
 * compares the folder after the run and reports a change.
 *
 * @module agent-pool/runner/read-dirs
 */

import fs from 'node:fs';
import path from 'node:path';
import { isReadOnlyCommand } from './read-only-shell.js';

export const READ_DIRS_PROVIDER = 'claude';

// The letter case of a path means nothing on the default file systems of these platforms.
const CASELESS = ['darwin', 'win32'].includes(process.platform);

// Characters a permission rule reads as a pattern or as its own syntax, and control characters.
const RULE_CHARACTERS = /[*?[\]{}()\\\p{Cc}]/u;

const READING_TOOLS = Object.freeze({
  Read: 'file_path',
  Grep: 'path',
  Glob: 'path',
});
const WRITING_TOOLS = Object.freeze({
  Edit: 'file_path',
  MultiEdit: 'file_path',
  Write: 'file_path',
  NotebookEdit: 'notebook_path',
});

/** The file tools the handed-over folders rule judges. */
export const FOLDER_TOOLS = Object.freeze([
  ...Object.keys(READING_TOOLS),
  ...Object.keys(WRITING_TOOLS),
]);

/**
 * @param {unknown} dir
 * @returns {string|null} why the directory cannot be named in a read rule, or null
 */
export function readDirRefusal(dir) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) return 'it is not an absolute path';
  if (RULE_CHARACTERS.test(dir)) return 'it contains pattern characters';
  if (path.resolve(dir) === path.parse(dir).root) return 'it is the file system root';
  return null;
}

/**
 * @param {string[]|null|undefined} dirs directories readDirRefusal accepts
 * @returns {string[]} the permission rules that allow reading them; a leading `//` marks an absolute path
 */
export function readDirRules(dirs) {
  return (dirs ?? []).map(dir => `Read(/${path.resolve(dir)}/**)`);
}

/**
 * @param {string} dir
 * @param {string} target
 * @returns {boolean} the target is the directory or lies in it
 */
export function isInside(dir, target) {
  let relative = path.relative(dir, target);
  return relative === '' || (relative.split(path.sep)[0] !== '..' && !path.isAbsolute(relative));
}

function caseKey(text) {
  return CASELESS ? text.toLowerCase() : text;
}

function lies(dir, target) {
  return isInside(caseKey(dir), caseKey(target));
}

// The path a file tool starts from; a Glob pattern can name it itself, up to its first wildcard.
function toolTarget(tool, input, argument, cwd) {
  let value = typeof input?.[argument] === 'string' ? input[argument] : '';
  if (tool === 'Glob' && typeof input?.pattern === 'string') {
    let segments = input.pattern.split('/');
    let wildcard = segments.findIndex(segment => /[*?[{]/.test(segment));
    return path.resolve(cwd ?? path.sep, value, (wildcard < 0 ? segments : segments.slice(0, wildcard)).join('/') || (input.pattern.startsWith('/') ? '/' : '.'));
  }
  return value ? path.resolve(cwd ?? path.sep, value) : null;
}

/**
 * The real path of a file, or of its nearest existing parent with the rest appended.
 * @param {string} target
 * @returns {string}
 */
export function realPath(target) {
  try {
    return fs.realpathSync.native(target);
  } catch {
    let parent = path.dirname(target);
    return parent === target ? target : path.join(realPath(parent), path.basename(target));
  }
}

/**
 * Why a tool call breaks the rules of the handed-over folders, or null.
 *
 * @param {string} tool
 * @param {any} input
 * @param {string[]|null|undefined} folders their real paths when the run started
 * @param {string|undefined} cwd the run's working directory
 * @returns {string|null}
 */
export function handedFolderRefusal(tool, input, folders, cwd) {
  if (!folders?.length) return null;
  if (typeof input?.command === 'string') {
    let home = process.env.HOME;
    let command = caseKey(input.command);
    let named = folders.find(dir => command.includes(caseKey(dir))
      || (home && isInside(home, dir) && ['~', '$HOME', '${HOME}'].some(short => command.includes(caseKey(`${short}/${path.relative(home, dir)}`)))));
    if (!named || isReadOnlyCommand(input.command)) return null;
    return `${named} was handed over for reading: only read-only shell commands without redirections may name it. Read its files first, then write in your own checkout without naming the folder.`;
  }
  let argument = READING_TOOLS[tool] ?? WRITING_TOOLS[tool];
  let target = argument ? toolTarget(tool, input, argument, cwd) : null;
  if (!target) return null;
  let real = realPath(target);
  let reaches = folders.some(dir => lies(dir, real));
  let named = folders.some(dir => lies(dir, target));
  if (WRITING_TOOLS[tool]) {
    return named || reaches ? `${target} is in a folder that was handed over for reading; nothing may be written there.` : null;
  }
  return named && !reaches ? `${target} is reached through a link that leaves the folder handed over for reading.` : null;
}

/**
 * What a run is told about its read directories before its first tool call.
 *
 * @param {string} provider the provider of the attempt
 * @param {string[]|null|undefined} dirs
 * @returns {string}
 */
export function readDirsNotice(provider, dirs) {
  if (!dirs?.length) return '';
  if (provider !== READ_DIRS_PROVIDER) {
    return `[Read directories] ${readDirsIgnored(provider)} ${dirs.length} given for this run: do not open directories outside your workspace, and report in your answer that they were not readable.`;
  }
  return `[Read directories] You may read these directories, and only read them:\n${dirs.map(dir => `  - ${dir}`).join('\n')}`;
}

/**
 * @param {string} provider
 * @returns {string} why the provider does not apply read_dirs, naming the layer
 */
export function readDirsIgnored(provider) {
  return `Refused by the CLI permission layer of ${provider}: it cannot limit a directory to reading, so read_dirs is ignored.`;
}

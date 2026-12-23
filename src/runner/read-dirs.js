/**
 * Directories one run may read besides its working directory (`read_dirs` of delegate_task). Claude Code runs
 * get a permission rule for each: unlike an additional working directory (`include_dirs`), a rule gives no write
 * access and loads no skills, commands or agents from the directory. Other providers have no such rule and
 * ignore the argument.
 *
 * @module agent-pool/runner/read-dirs
 */

import path from 'node:path';

export const READ_DIRS_PROVIDER = 'claude';

// Characters a permission rule reads as a pattern or as its own syntax, and control characters.
const RULE_CHARACTERS = /[*?[\]{}()\\\p{Cc}]/u;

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

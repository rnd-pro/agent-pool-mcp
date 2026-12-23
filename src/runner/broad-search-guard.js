/**
 * Broad searches of agent runs: a recursive search that starts at the whole disk, a system folder, the folder of
 * all home folders or the home folder itself walks other apps' data, and macOS then asks the owner for file access
 * in the name of the app. The run guard hook (claude-run-guard.js) refuses it and names the projects root of the
 * Portal's settings instead. A start below those folders is not judged here.
 *
 * It reads only the command text: a script or interpreter that walks the disk by itself, a start read from a file or
 * built at run time, and a program not named here pass unseen. This is a guard rail, not a sandbox.
 *
 * @module agent-pool/runner/broad-search-guard
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { resolveWord, shellCommands } from './shell-commands.js';

const SYSTEM_STARTS = ['/', '/Users', '/home', '/System', '/System/Volumes', '/Library', '/Volumes', '/private'];
// The same disk under a second name.
const DATA_VOLUME = '/System/Volumes/Data';
const SEARCH_WORDS = /\b(g?find|bfs|fd|fdfind|rg|[efgz]?grep|ls|du|tree|mdfind)\b/;

/**
 * The options of a search program that take a value, so the value is not read as a path.
 * @typedef {{ short: string, long: string[] }} ValueOptions
 */

/** @type {Record<string, ValueOptions>} */
const VALUE_OPTIONS = {
  rg: {
    short: 'ABCEMTdefgjmrt',
    long: [
      'after-context', 'before-context', 'context', 'encoding', 'max-columns', 'type-not', 'max-depth', 'maxdepth',
      'regexp', 'file', 'glob', 'iglob', 'threads', 'max-count', 'replace', 'type', 'type-add', 'type-clear', 'sort',
      'sortr', 'colors', 'color', 'engine', 'pre', 'pre-glob', 'max-filesize', 'ignore-file', 'path-separator',
      'context-separator', 'field-match-separator', 'field-context-separator', 'dfa-size-limit', 'regex-size-limit',
    ],
  },
  grep: {
    short: 'ABCDdefm',
    long: [
      'after-context', 'before-context', 'context', 'regexp', 'file', 'max-count', 'include', 'exclude', 'exclude-dir',
      'exclude-from', 'label', 'binary-files', 'devices', 'directories',
    ],
  },
  fd: {
    short: 'eEtSocjdC',
    long: [
      'extension', 'exclude', 'type', 'size', 'owner', 'color', 'threads', 'max-depth', 'min-depth', 'exact-depth',
      'base-directory', 'search-path', 'changed-within', 'changed-before', 'max-results', 'ignore-file', 'format',
      'path-separator', 'and',
    ],
  },
  ls: {
    short: '',
    long: [],
  },
  du: {
    short: 'BIXdt',
    long: ['max-depth', 'exclude', 'exclude-from', 'threshold', 'block-size'],
  },
  tree: {
    short: 'HILPTo',
    long: ['filelimit', 'charset', 'sort', 'timefmt'],
  },
};

/**
 * @param {string[]} args
 * @param {ValueOptions} values
 * @returns {{ operands: string[], options: Map<string, string[]> }} options by name without dashes, with their values
 */
function readArguments(args, values) {
  let operands = [];
  let options = new Map();
  let add = (name, value = '') => options.set(name, [...(options.get(name) ?? []), value]);
  for (let index = 0; index < args.length; index++) {
    let word = args[index];
    if (word === '--') {
      operands.push(...args.slice(index + 1));
      break;
    }
    if (word.startsWith('--')) {
      let [name, ...value] = word.slice(2).split('=');
      if (value.length) add(name, value.join('='));
      else add(name, values.long.includes(name) ? args[++index] : '');
    } else if (word.startsWith('-') && word.length > 1) {
      for (let at = 1; at < word.length; at++) {
        if (!values.short.includes(word[at])) {
          add(word[at]);
          continue;
        }
        add(word[at], word.slice(at + 1).replace(/^=/, '') || args[++index]);
        break;
      }
    } else {
      operands.push(word);
    }
  }
  return {
    operands,
    options,
  };
}

/** @returns {boolean} the search stays in the folder itself, like a plain listing */
function listsOnly(options, names) {
  return names.some(name => (options.get(name) ?? []).some(value => /^[01]$/.test(value)));
}

function patternAndPaths({ operands, options }, patternOptions) {
  return patternOptions.some(name => options.has(name)) ? operands : operands.slice(1);
}

function findStarts(args) {
  let index = 0;
  let starts = [];
  while (index < args.length && /^-([HLPEXdsx]+|O\d|D|f)$/.test(args[index])) {
    if (args[index] === '-f') starts.push(args[index + 1] ?? '.');
    index += ['-f', '-D'].includes(args[index]) ? 2 : 1;
  }
  if (args[index] === '--') index++;
  while (index < args.length && !/^(-|[(!])/.test(args[index])) starts.push(args[index++]);
  let depth = args.indexOf('-maxdepth');
  if (depth !== -1 && /^[01]$/.test(args[depth + 1] ?? '')) return [];
  return starts.length ? starts : ['.'];
}

function fdStarts(args) {
  let action = args.findIndex(word => /^(-[xX]|--exec(-batch)?)$/.test(word));
  let read = readArguments(action === -1 ? args : args.slice(0, action), VALUE_OPTIONS.fd);
  if (listsOnly(read.options, ['d', 'max-depth', 'exact-depth'])) return [];
  let base = [...(read.options.get('C') ?? []), ...(read.options.get('base-directory') ?? [])].at(-1) ?? '.';
  let named = [...read.operands.slice(1), ...(read.options.get('search-path') ?? [])];
  return named.length ? named.map(start => (/^[/\0]/.test(start) ? start : path.join(base, start))) : [base];
}

function rgStarts(args, piped) {
  let read = readArguments(args, VALUE_OPTIONS.rg);
  if (listsOnly(read.options, ['d', 'max-depth', 'maxdepth']) || ['version', 'V', 'help', 'h', 'type-list'].some(name => read.options.has(name))) return [];
  let starts = patternAndPaths(read, ['e', 'regexp', 'f', 'file', 'files']);
  if (starts.length) return starts;
  return piped && !read.options.has('files') ? [] : ['.'];
}

function grepStarts(args) {
  let read = readArguments(args, VALUE_OPTIONS.grep);
  let recursive = ['r', 'R', 'recursive', 'dereference-recursive'].some(name => read.options.has(name))
    || ['d', 'directories'].some(name => read.options.get(name)?.includes('recurse'));
  if (!recursive) return [];
  let starts = patternAndPaths(read, ['e', 'regexp', 'f', 'file']);
  return starts.length ? starts : ['.'];
}

function listingStarts(name, args) {
  let { operands, options } = readArguments(args, VALUE_OPTIONS[name]);
  if (name === 'ls' && !options.has('R') && !options.has('recursive')) return [];
  if (name === 'tree' && listsOnly(options, ['L'])) return [];
  return operands.length ? operands : ['.'];
}

// Spotlight searches the whole index unless it is told a folder.
function mdfindStarts(args) {
  let folders = args.filter((word, index) => args[index - 1] === '-onlyin');
  return folders.length ? folders : ['/'];
}

/**
 * @param {import('./shell-commands.js').ShellCommand} command
 * @returns {string[]} the folders a recursive search starts at; none when the command is not one
 */
function searchStarts({ name, args, piped }) {
  if (['find', 'gfind', 'bfs'].includes(name)) return findStarts(args);
  if (name === 'fd' || name === 'fdfind') return fdStarts(args);
  if (name === 'rg') return rgStarts(args, piped);
  if (/^[efgz]?grep$/.test(name)) return grepStarts(args);
  if (name === 'mdfind') return mdfindStarts(args);
  return ['ls', 'du', 'tree'].includes(name) ? listingStarts(name, args) : [];
}

/** @returns {string[]} the alternatives of `/{a,b}` */
function expandBraces(word) {
  let list = /\{([^{}]*,[^{}]*)\}/.exec(word);
  if (!list) return [word];
  return list[1].split(',').flatMap(item => expandBraces(word.slice(0, list.index) + item + word.slice(list.index + list[0].length)));
}

function comparable(folder) {
  let real = folder === DATA_VOLUME ? '/' : folder.startsWith(`${DATA_VOLUME}/`) ? folder.slice(DATA_VOLUME.length) : folder;
  return process.platform === 'darwin' ? real.toLowerCase() : real;
}

function within(folder, root) {
  return folder === root || folder.startsWith(root.endsWith('/') ? root : `${root}/`);
}

function realPath(folder) {
  try {
    return fs.realpathSync(folder);
  } catch {
    return folder;
  }
}

/**
 * @param {string} start an absolute path; a pattern in its last part stands for what the shell makes of it
 * @param {string} home
 * @returns {string|null} the broad folder the search would walk
 */
function broadFolder(start, home) {
  let broad = [...SYSTEM_STARTS, home, os.userInfo().homedir];
  let folder = start;
  while (/^\*+$/.test(path.basename(folder))) folder = path.dirname(folder);
  let pattern = /[*?[]/.test(path.basename(folder))
    ? new RegExp(`^${comparable(folder).replace(/\[[^\]]*\]/g, '?').replace(/[.+^${}()|\\[\]]/g, '\\$&').replace(/\*+/g, '[^/]*').replace(/\?/g, '[^/]')}$`)
    : null;
  let named = [folder, realPath(folder)].map(comparable);
  return broad.find(item => (pattern ? pattern.test(comparable(item)) : named.includes(comparable(item)))) ?? null;
}

/**
 * Why a call may not run because it searches the whole disk, a system folder or all of the home folder, or null.
 *
 * @param {object} call
 * @param {string} [call.command] a shell command
 * @param {string[]} [call.starts] the folders another search tool starts at
 * @param {string|null} [call.cwd]
 * @param {() => string|null} readRoot the configured projects root; read only for a search that would be refused
 * @param {string} [home]
 * @returns {string|null}
 */
export function broadSearchRefusal({ command, starts, cwd = null }, readRoot, home = os.homedir()) {
  let searches;
  if (starts) {
    searches = [{ label: 'This search', cwd, starts }];
  } else {
    if (!SEARCH_WORDS.test(String(command ?? ''))) return null;
    let user = path.basename(home);
    searches = shellCommands(command, {
      cwd,
      home,
      vars: {
        USER: user,
        LOGNAME: user,
      },
    }).map(item => ({ label: `\`${item.name}\``, cwd: item.cwd, starts: searchStarts(item) }));
  }
  for (let search of searches) {
    for (let start of search.starts.flatMap(expandBraces)) {
      let resolved = resolveWord(start.replace(/^~(?=\/|$)/, home), search.cwd);
      let broad = resolved && broadFolder(resolved, home);
      if (!broad) continue;
      let root = readRoot();
      if (root && within(comparable(broad), comparable(path.resolve(root)))) continue;
      return `${search.label} would search ${broad} with everything below it, other apps' private data included. `
        + (root ? `Search the projects root ${root} or a folder below it instead.`
          : 'Search this project\'s own folder instead; no projects root is set in the Agent Portal settings.');
    }
  }
  return null;
}

/**
 * The folder a Glob or Grep call starts at.
 *
 * @param {string} tool
 * @param {{ path?: string, pattern?: string }|undefined} input
 * @returns {string[]}
 */
export function searchToolStarts(tool, input) {
  let pattern = String(input?.pattern ?? '');
  // An absolute Glob pattern names its own start: the folders before the first wildcard.
  if (tool === 'Glob' && /^[/~]/.test(pattern)) {
    let parts = pattern.split('/');
    let wild = parts.findIndex(part => /[*?[{]/.test(part));
    return [parts.slice(0, wild === -1 ? parts.length : wild).join('/') || '/'];
  }
  return [input?.path || '.'];
}

/**
 * The same rule as command patterns, for a runner that takes permission rules instead of a hook (OpenCode). They
 * see neither a `cd` nor quoting, so they cover the plain forms only.
 *
 * @param {string} [home]
 * @returns {string[]}
 */
export function broadSearchPatterns(home = os.homedir()) {
  return [...SYSTEM_STARTS, home, '~', '$HOME'].flatMap(start => (start === '/' ? ['/'] : [start, `${start}/`])).flatMap(start => [
    `find ${start}`,
    `find ${start} *`,
    `rg * ${start}`,
    `grep -*r* * ${start}`,
    `ls -*R* ${start}`,
  ]);
}

/**
 * What a package manager call runs: an install, a tool of the package, or a script of its package.json.
 *
 * @module agent-pool/operations/package-scripts
 */
import fs from 'node:fs';
import path from 'node:path';

import { resolveWord } from '../runner/shell-commands.js';

const MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const TOOL_RUNNERS = new Set(['npx', 'bunx', 'pnpx']);
const FOLDER_OPTION = /^(--prefix|-C|--dir|--cwd)$/;
const VALUE_OPTION = /^(--workspace|-w|--filter|-F|--package|-p|--loglevel)$/;
const INSTALLS = new Set(['ci', 'clean-install', 'install', 'i', 'add', 'install-test', 'it']);
const TOOL_WORDS = new Set(['exec', 'x', 'dlx']);
const RUN_WORDS = new Set(['run', 'run-script']);
const TEST_WORDS = new Set(['test', 't', 'tst']);
export const OPERATION_CLI = /operations\/cli\.js/;
const MAX_FILE_BYTES = 1024 * 1024;

/**
 * @typedef {object} PackageCall
 * @property {boolean} [install]
 * @property {string[]} [tool] the words of a tool the manager starts
 * @property {string} [script]
 * @property {string[]} [args] arguments for the script
 * @property {string|null} [cwd] the folder of the package, null when it is not known
 */

/**
 * @param {string[]} args
 * @returns {{operands: string[], folder: string|null, selected: boolean}} without the manager's own options
 */
function managerArguments(args) {
  let folder = null;
  let selected = false;
  let index = 0;
  let operands = [];
  while (index < args.length) {
    let word = args[index];
    let [option, inline] = word.split(/=(.*)/s);
    // A script or tool name ends the options that matter here.
    if (word === '--' || (operands.length && !word.startsWith('-') && !RUN_WORDS.has(operands[0]) && !TOOL_WORDS.has(operands[0]))) break;
    if (!word.startsWith('-')) {
      operands.push(word);
      if (operands.length === 2) {
        index += 1;
        break;
      }
    } else if (FOLDER_OPTION.test(option)) {
      folder = inline ?? args[++index] ?? null;
    } else if (VALUE_OPTION.test(option)) {
      selected ||= !/^(--package|-p|--loglevel)$/.test(option);
      if (inline === undefined) index += 1;
    }
    index += 1;
  }
  let rest = args.slice(index);
  return {
    operands: [...operands, ...(rest[0] === '--' ? rest.slice(1) : rest)],
    folder,
    selected,
  };
}

/**
 * @param {import('../runner/shell-commands.js').ShellCommand} command
 * @returns {PackageCall|null} null for another program, and for a manager command that runs none of these
 */
export function packageCall({ name, args, cwd }) {
  if (TOOL_RUNNERS.has(name)) {
    let start = args.findIndex((word, index) => !word.startsWith('-') && !/^(-p|--package)$/.test(args[index - 1] ?? ''));
    return start === -1 ? null : { tool: args.slice(start) };
  }
  if (name === 'node') {
    let run = args.indexOf('--run');
    return run === -1 || !args[run + 1] ? null : {
      script: args[run + 1],
      args: [],
      cwd,
    };
  }
  if (!MANAGERS.has(name)) return null;
  let { operands, folder, selected } = managerArguments(args);
  let [first, ...rest] = operands;
  if (INSTALLS.has(first) || (name === 'yarn' && !args.length)) return { install: true };
  if (TOOL_WORDS.has(first)) return rest.length ? { tool: rest } : null;
  let script = RUN_WORDS.has(first) ? rest.shift() : TEST_WORDS.has(first) ? 'test' : name === 'npm' ? null : first;
  if (!script) return null;
  return {
    script,
    args: rest,
    cwd: selected ? null : folder === null ? cwd : resolveWord(folder, cwd),
  };
}

/**
 * @param {string} file
 * @returns {string|null}
 */
function readText(file) {
  try {
    return fs.statSync(file).size <= MAX_FILE_BYTES ? fs.readFileSync(file, 'utf8') : null;
  } catch {
    return null;
  }
}

/**
 * @param {string|null} cwd
 * @returns {{folder: string, scripts: Record<string, unknown>}|null} of the nearest package.json
 */
function nearestPackage(cwd) {
  for (let folder = cwd; folder; folder = path.dirname(folder)) {
    let text = readText(path.join(folder, 'package.json'));
    if (text !== null) {
      try {
        return {
          folder,
          scripts: JSON.parse(text).scripts ?? {},
        };
      } catch {
        return null;
      }
    }
    if (folder === path.dirname(folder)) break;
  }
  return null;
}

/**
 * @param {string|null} cwd
 * @returns {string[]} the script names of the nearest package.json
 */
export function packageScriptNames(cwd) {
  return Object.keys(nearestPackage(cwd)?.scripts ?? {});
}

/**
 * The shell text a package script runs, with its `pre` and `post` scripts, from the nearest package.json.
 *
 * @param {PackageCall} call
 * @returns {{text: string, cwd: string}|null} null when the script is not found
 */
export function packageScript({ script, args = [], cwd }) {
  let { folder, scripts } = nearestPackage(cwd) ?? {};
  if (typeof scripts?.[script] !== 'string') return null;
  let quoted = args.map(arg => ` '${arg.replaceAll('\'', '\'\\\'\'')}'`).join('');
  return {
    text: [scripts[`pre${script}`], `${scripts[script]}${quoted}`, scripts[`post${script}`]]
      .filter(part => typeof part === 'string').join('\n'),
    cwd: folder,
  };
}

/**
 * Does the file that `node` runs use the operation wrapper, so its heavy work queues by itself?
 *
 * @param {import('../runner/shell-commands.js').ShellCommand} command
 * @returns {boolean}
 */
export function scriptAdmitsItself({ name, args, cwd }) {
  if (name !== 'node') return false;
  let file = args.find(word => !word.startsWith('-'));
  let resolved = file ? resolveWord(file, cwd) : null;
  return Boolean(resolved) && OPERATION_CLI.test(readText(resolved) ?? '');
}

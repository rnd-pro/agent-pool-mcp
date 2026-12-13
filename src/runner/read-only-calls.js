/**
 * Which tool calls only read, for the run guard's orchestrate-only and read-only runs
 * (claude-run-guard.js): shell commands split into their piped or chained parts, and MCP calls judged by
 * the tool they reach (the Portal hub's `call_tool` by the tool it forwards).
 *
 * @module agent-pool/runner/read-only-calls
 */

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

// MCP tools an orchestrate-only stage may call: reads by name, and the board actions that read or delegate.
const READ_ONLY_MCP_TOOL = /^(get|list|read|search|find|discover|describe|recall|download)(_|$)/;
// The Portal hub names the Google Workspace tools `google_<product>_<tool>`: judged by the Workspace tool.
const WORKSPACE_TOOL_PREFIX = /^google_(docs|drive|sheets)_/;
const BOARD_TOOL = 'workflow_board';
const BOARD_READ_OR_DELEGATE_ACTIONS = new Set([
  'help',
  'list_boards',
  'get_board',
  'queue',
  'recovery',
  'list_events',
  'decompose',
]);
const HUB_CALL_TOOL = 'call_tool';

// Shell commands an audit may run besides reads: tests, lint, type checks and Project Graph reads.
const CHECK_SCRIPT = /^(test|lint|check|types|typecheck|audit|verify)([:._-][\w:.-]*)?$/;
const PROJECT_GRAPH_READS = /\b(skeleton|usages|deps|expand|navigate|deadcode|complexity|similar|docs|get_skeleton|get_usages)\b/;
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

const FIND_ACTIONS = /(^|\s)-(exec|execdir|ok|okdir|delete|fprint|fprintf|fls)\b/;
const BOARD_CLI = /^node\s+\S*mcp-agent-portal\.js\s+call\s+workflow_board(\s|$)/;
const HARMLESS_REDIRECT = /\d?>&\d|\d?>\s*\/dev\/null/g;

/**
 * The command with its quoted strings blanked, so operators inside quotes do not count.
 *
 * @param {string} command
 * @returns {string|null} null when it substitutes commands (`$(...)`, backticks)
 */
function unquoted(command) {
  let out = '';
  let quote = null;
  for (let char of command) {
    if (quote) {
      if (char === quote) quote = null;
      out += quote === '"' && '`$('.includes(char) ? char : ' ';
      continue;
    }
    if (char === '\'' || char === '"') {
      quote = char;
      out += ' ';
      continue;
    }
    out += char;
  }
  if (/\$\(|`/.test(out)) return null;
  return out;
}

/**
 * @param {string[]} words the words after `git`
 * @returns {string|undefined}
 */
function gitSubcommand(words) {
  for (let index = 0; index < words.length; index++) {
    let word = words[index];
    if (word === '-C' || word === '-c') {
      index += 1;
      continue;
    }
    if (!word.startsWith('-')) return word;
  }
  return undefined;
}

/**
 * The piped or chained parts of a command as [unquoted, original] pairs, or null when the command
 * substitutes commands or writes through a redirection.
 *
 * @param {string} command
 * @returns {Array<[string, string]>|null}
 */
function commandParts(command) {
  let text = String(command ?? '').trim();
  if (!text) return null;
  let bare = unquoted(text)?.replace(HARMLESS_REDIRECT, redirect => ' '.repeat(redirect.length));
  if (!bare || />/.test(bare)) return null;
  let parts = [];
  let start = 0;
  for (let match of bare.matchAll(/&&|\|\||[;|&\n]/g)) {
    parts.push([bare.slice(start, match.index), text.slice(start, match.index)]);
    start = match.index + match[0].length;
  }
  parts.push([bare.slice(start), text.slice(start)]);
  return parts;
}

/**
 * @param {string} part unquoted
 * @param {string} original
 * @returns {boolean}
 */
function readOnlyPart(part, original) {
  let words = part.trim().split(/\s+/).filter(Boolean);
  if (!words.length) return true;
  let [name] = words;
  if (name === 'git') return READ_ONLY_GIT.has(gitSubcommand(words.slice(1)));
  if (name === 'find') return !FIND_ACTIONS.test(part);
  if (name === 'node') return BOARD_CLI.test(original.trim().replace(/"/g, ''));
  return READ_ONLY_COMMANDS.has(name);
}

/**
 * A check an audit runs: a test, lint or type check script, ESLint without fixes, the Node test runner,
 * a TypeScript check without output, a Project Graph read, or a text command that only prints.
 *
 * @param {string} part unquoted
 * @param {string} original
 * @returns {boolean}
 */
function checkPart(part, original) {
  let words = part.trim().split(/\s+/).filter(Boolean);
  let [name, first, second] = words;
  if (READ_ONLY_TEXT_COMMANDS.has(name)) return true;
  if (name === 'sed') return !words.some(word => /^-[a-zA-Z]*i/.test(word) || word.startsWith('--in-place'));
  if (name === 'npm' || name === 'pnpm' || name === 'yarn') {
    if (first === 'test' || first === 't') return true;
    return first === 'run' && CHECK_SCRIPT.test(second ?? '');
  }
  if (name === 'npx') {
    if (first === 'eslint') return !words.includes('--fix') && !words.some(word => word.startsWith('--fix') || word === '-o' || word.startsWith('--output-file'));
    if (first === 'tsc') return words.includes('--noEmit');
    if (first === 'project-graph-mcp') return PROJECT_GRAPH_READS.test(original);
    return false;
  }
  if (name === 'node') {
    if (first === '--test' || first === '--check') return true;
    return /project-graph/.test(first ?? '') && PROJECT_GRAPH_READS.test(original);
  }
  return false;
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
  return Boolean(parts) && parts.every(([part, original]) => readOnlyPart(part, original));
}

/**
 * Whether a read-only run may run a shell command: every part reads or is a check (checkPart).
 *
 * @param {string} command
 * @returns {boolean}
 */
export function isReadOnlyCheckCommand(command) {
  let parts = commandParts(command);
  return Boolean(parts) && parts.every(([part, original]) => readOnlyPart(part, original) || checkPart(part, original));
}

/**
 * Whether an MCP tool call only reads (or delegates through the workflow board). `mcp__<server>__<tool>`;
 * the hub's `call_tool` is judged by the tool and arguments it forwards.
 *
 * @param {string} tool
 * @param {object} [input]
 * @returns {boolean}
 */
export function isReadOnlyMcpCall(tool, input = {}) {
  let name = String(tool).split('__').slice(2).join('__');
  let args = input && typeof input === 'object' ? input : {};
  if (name === HUB_CALL_TOOL) {
    name = String(args.name ?? '');
    args = args.arguments && typeof args.arguments === 'object' ? args.arguments : {};
  }
  if (name === BOARD_TOOL) return BOARD_READ_OR_DELEGATE_ACTIONS.has(String(args.action ?? ''));
  return READ_ONLY_MCP_TOOL.test(name.replace(WORKSPACE_TOOL_PREFIX, ''));
}

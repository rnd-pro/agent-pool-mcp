/**
 * Which tool calls only read, for the run guard's orchestrate-only and read-only runs
 * (claude-run-guard.js): shell commands split into their piped or chained parts, and MCP calls judged by
 * the tool they reach (the Portal hub's `call_tool` by the tool it forwards).
 *
 * @module agent-pool/runner/read-only-calls
 */

import { isProjectGraphCliRead, isProjectGraphMcpRead } from './project-graph-reads.js';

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
const PLANNING_RECORD_PATCH_KEYS = new Set(['metadata', 'skillSelections', 'skill_selections']);
const COMMIT_DECISION_ACTIONS = new Set([
  'commit_review',
  'commit_card',
]);
const GIT_HISTORY_WRITES = new Set([
  'am',
  'cherry-pick',
  'commit',
  'merge',
  'pull',
  'push',
  'rebase',
  'reset',
  'revert',
  'tag',
  'update-ref',
]);

// Shell commands an audit may run besides reads: tests, lint, type checks and Project Graph reads.
const CHECK_SCRIPT = /^(test|lint|check|types|typecheck|audit|verify)([:._-][\w:.-]*)?$/;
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
 * The piped or chained parts of a command as [unquoted, original, separator before it] entries, or null
 * when the command substitutes commands or writes through a redirection.
 *
 * @param {string} command
 * @returns {Array<[string, string, string]>|null}
 */
function commandParts(command) {
  let text = String(command ?? '').trim();
  if (!text) return null;
  let bare = unquoted(text)?.replace(HARMLESS_REDIRECT, redirect => ' '.repeat(redirect.length));
  if (!bare || />/.test(bare)) return null;
  let parts = [];
  let start = 0;
  let separator = '';
  for (let match of bare.matchAll(/&&|\|\||[;|&\n]/g)) {
    parts.push([bare.slice(start, match.index), text.slice(start, match.index), separator]);
    start = match.index + match[0].length;
    separator = match[0];
  }
  parts.push([bare.slice(start), text.slice(start), separator]);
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
 * Whether the words start a Project Graph CLI invocation: `npx project-graph-mcp <command>` or `node <project-graph path> <command>`.
 *
 * @param {string[]} words
 * @returns {boolean}
 */
function invokesProjectGraphCli(words) {
  let [name, first] = words;
  return (name === 'npx' && first === 'project-graph-mcp') || (name === 'node' && /project-graph/.test(first ?? ''));
}

/**
 * Whether a Project Graph CLI invocation runs a read command: the command word, not the arguments, decides.
 *
 * @param {string[]} words
 * @returns {boolean}
 */
function projectGraphCliRead(words) {
  return invokesProjectGraphCli(words) && isProjectGraphCliRead(words[2]);
}

/**
 * A check an audit runs: a test, lint or type check script, ESLint without fixes, the Node test runner,
 * a TypeScript check without output, a Project Graph read, or a text command that only prints.
 *
 * @param {string} part unquoted
 * @returns {boolean}
 */
function checkPart(part) {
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
    return projectGraphCliRead(words);
  }
  if (name === 'node') {
    if (first === '--test' || first === '--check') return true;
    return projectGraphCliRead(words);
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
  return Boolean(parts) && parts.every(([part, original]) => readOnlyPart(part, original) || checkPart(part));
}

/**
 * Whether an MCP tool call only reads (or delegates through the workflow board). `mcp__<server>__<tool>`;
 * the hub's `call_tool` is judged by the tool and arguments it forwards. A Project Graph tool is judged by its action.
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
  if (isProjectGraphMcpRead(name, String(args.action ?? ''))) return true;
  return READ_ONLY_MCP_TOOL.test(name.replace(WORKSPACE_TOOL_PREFIX, ''));
}

/**
 * Whether an MCP call only records the orchestrator's planning on the card the run works on: `workflow_board`
 * `update_item` for that card, whose patch holds `metadata.roleChoice` and/or the top-level `skillSelections`
 * (`skill_selections` too) and nothing else. The hub's `call_tool` is judged by what it forwards.
 *
 * @param {string} tool
 * @param {object} [input]
 * @param {string|null} [workItemId] the card the run works on; no card means no planning record
 * @returns {boolean}
 */
export function isPlanningRecordCall(tool, input = {}, workItemId = null) {
  let target = mcpCallTarget(tool, input);
  if (target.name !== BOARD_TOOL || target.args.action !== 'update_item') return false;
  if (!workItemId || target.args.cardId !== workItemId) return false;
  let patch = target.args.patch && typeof target.args.patch === 'object' ? target.args.patch : {};
  let patchKeys = Object.keys(patch);
  if (patchKeys.length === 0 || patchKeys.some(key => !PLANNING_RECORD_PATCH_KEYS.has(key))) return false;
  if (!patchKeys.includes('metadata')) return true;
  let metadata = patch.metadata && typeof patch.metadata === 'object' ? patch.metadata : {};
  let metadataKeys = Object.keys(metadata);
  return metadataKeys.length > 0 && metadataKeys.every(key => key === 'roleChoice');
}

/**
 * Whether an MCP call is the project orchestrator's answer to the owner on the card the run works on: `workflow_board`
 * `answer_owner` for `workItemId`. The hub's `call_tool` is judged by what it forwards.
 *
 * @param {string} tool
 * @param {object} [input]
 * @param {string|null} [workItemId] the card the run works on; no card means no owner answer
 * @returns {boolean}
 */
export function isOwnerAnswerCall(tool, input = {}, workItemId = null) {
  let target = mcpCallTarget(tool, input);
  if (target.name !== BOARD_TOOL || target.args.action !== 'answer_owner') return false;
  return Boolean(workItemId) && target.args.cardId === workItemId;
}

/**
 * Whether an MCP call moves the run's own card through the board's transition engine (`workflow_board` `transition`
 * for `workItemId`, e.g. routing it back to audit). The engine still gates the target column; other cards stay refused,
 * and so does a `force` transition, which would start an orchestration past the card's active run.
 *
 * @param {string} tool
 * @param {object} [input]
 * @param {string|null} [workItemId] the card the run works on; no card means no transition
 * @returns {boolean}
 */
export function isOwnCardTransitionCall(tool, input = {}, workItemId = null) {
  let target = mcpCallTarget(tool, input);
  if (target.name !== BOARD_TOOL || target.args.action !== 'transition' || target.args.force) return false;
  return Boolean(workItemId) && target.args.cardId === workItemId;
}

/**
 * Whether an MCP call is the project orchestrator's commit decision on a card: `workflow_board` `commit_review` or
 * `commit_card` for `cardId`. The caller passes the card only while it waits for its commit decision.
 *
 * @param {string} tool
 * @param {object} [input]
 * @param {string|null} [cardId] the card the commit decision is open on; null when none is open
 * @returns {boolean}
 */
export function isCommitDecisionCall(tool, input = {}, cardId = null) {
  let target = mcpCallTarget(tool, input);
  if (target.name !== BOARD_TOOL || !COMMIT_DECISION_ACTIONS.has(String(target.args.action ?? ''))) return false;
  return Boolean(cardId) && target.args.cardId === cardId;
}

/**
 * The git subcommand of a shell command that writes history (commit, push, merge, rebase, tag, ...), or null.
 * Matches every `git` word, so a write chained or piped after another command is found too.
 *
 * @param {string} command
 * @returns {string|null}
 */
export function gitHistoryWrite(command) {
  let words = String(command ?? '').split(/[\s;&|()<>`'"]+/).filter(Boolean);
  for (let index = 0; index < words.length; index++) {
    if (words[index] !== 'git') continue;
    let subcommand = gitSubcommand(words.slice(index + 1));
    if (GIT_HISTORY_WRITES.has(subcommand)) return subcommand;
  }
  return null;
}

// Reads that touch no file: they use no consultation resource.
const FILE_FREE_COMMANDS = new Set([
  'cd',
  'pwd',
  'which',
  'basename',
  'date',
  'dirname',
  'echo',
  'false',
  'printf',
  'true',
]);

// Filters that read only the pipe when they name no file: the number of operands they take besides files.
const STDIN_FILTERS = {
  head: 0,
  tail: 0,
  sort: 0,
  uniq: 0,
  wc: 0,
  nl: 0,
  cut: 0,
  tr: 2,
  grep: 1,
  rg: 1,
  jq: 1,
};

/**
 * @param {string[]} words a filter's words, unquoted
 * @param {number} operands
 * @returns {boolean} the filter names no file
 */
function pipeOnly(words, operands) {
  let named = words.slice(1).filter((word, index, list) => !word.startsWith('-') && !/^\d+$/.test(word) && !/^-[nc]$/.test(list[index - 1] ?? ''));
  return named.length <= operands;
}

/**
 * The resources a read-only shell command uses (consultation-modes.js): `git` for git reads,
 * `projectGraph` for Project Graph reads, `projectFiles` for file reads. Null when a part is not a plain
 * read: a check, a write, the board CLI, a redirection or a command substitution.
 *
 * @param {string} command
 * @returns {string[]|null}
 */
export function readCommandResources(command) {
  let parts = commandParts(command);
  if (!parts) return null;
  let used = new Set();
  for (let [part, , separator] of parts) {
    let words = part.trim().split(/\s+/).filter(Boolean);
    if (!words.length) continue;
    let [name, first] = words;
    if (separator === '|' && name in STDIN_FILTERS && pipeOnly(words, STDIN_FILTERS[name])) continue;
    if (name === 'git') {
      if (!READ_ONLY_GIT.has(gitSubcommand(words.slice(1)))) return null;
      used.add('git');
      continue;
    }
    if (invokesProjectGraphCli(words)) {
      if (!projectGraphCliRead(words)) return null;
      used.add('projectGraph');
      continue;
    }
    if (FILE_FREE_COMMANDS.has(name)) continue;
    let fileRead = name === 'find'
      ? !FIND_ACTIONS.test(part)
      : name === 'sed'
        ? !words.some(word => /^-[a-zA-Z]*i/.test(word) || word.startsWith('--in-place'))
        : READ_ONLY_COMMANDS.has(name) || READ_ONLY_TEXT_COMMANDS.has(name);
    if (!fileRead) return null;
    used.add('projectFiles');
  }
  return [...used];
}

/**
 * The tool an MCP call reaches: `mcp__<server>__<tool>`, the hub's `call_tool` by the tool it forwards.
 *
 * @param {string} tool
 * @param {object} [input]
 * @returns {{server: string, name: string, forwarded: boolean, args: object}}
 */
export function mcpCallTarget(tool, input = {}) {
  let [, server = '', ...rest] = String(tool).split('__');
  let name = rest.join('__');
  let args = input && typeof input === 'object' ? input : {};
  let forwarded = name === HUB_CALL_TOOL;
  if (forwarded) {
    name = String(args.name ?? '');
    args = args.arguments && typeof args.arguments === 'object' ? args.arguments : {};
  }
  return {
    server,
    name,
    forwarded,
    args,
  };
}

/**
 * @param {string} name a tool name as the hub forwards it
 * @returns {boolean} a Google Workspace tool of the hub
 */
export function isWorkspaceToolName(name) {
  return WORKSPACE_TOOL_PREFIX.test(name);
}

export { BOARD_TOOL };

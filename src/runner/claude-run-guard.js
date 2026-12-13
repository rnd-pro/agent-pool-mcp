/**
 * Run guard of the Claude Code runs Agent Pool starts: the routing policy applied inside the run, where
 * Claude Code's own delegation and tools would otherwise escape it.
 *
 * Native sub-agents (the Agent tool, built-in Explore and Plan included) are allowed, under the policy:
 * - model: `CLAUDE_CODE_SUBAGENT_MODEL` names the exact model of the policy's sub-agent tier and
 *   `CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1` makes Claude Code ignore the model of an agent definition and
 *   the model parameter of an Agent call, so no sub-agent inherits the run's (or a premium) model;
 * - limit: `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` caps the sub-agents running at once in the run;
 * - admission: a PreToolUse hook on the Agent tool refuses a new sub-agent while the host is constrained
 *   (host-admission.js, the same host policy every launch path uses);
 * - routing: the same hook refuses a sub-agent type outside the policy's native types, a higher tier
 *   than the sub-agent tier, and any sub-agent past the run's total (`maxPerRun`), pointing to a managed
 *   Claude Code child through the Portal (subagent-routing.js);
 * - accounting: their usage is counted in the run's stats (claude-usage.js).
 * Claude Code's helper model (`ANTHROPIC_SMALL_FAST_MODEL`) is the sub-agent model too, never the run's.
 *
 * Orchestrate-only stages (planning and delegation, `orchestrateOnlyStages` of the routing policy) cannot
 * execute: the file-writing tools are removed from the run (`--disallowedTools`) and the same PreToolUse
 * hook refuses them, any shell command that is not read-only, and any MCP tool that is not a read (the
 * Portal hub's `call_tool` is judged by the tool it calls), also inside native sub-agents. The workflow
 * board's decompose action stays open: it is the delegation path. A hook that cannot read its event or
 * the run's guard refuses the call.
 *
 * Read-only runs (`readOnlyStages` of the routing policy, and every independent audit) may not edit: the
 * edit tools are removed and refused, and so are MCP tools that are not reads; the shell stays, so tests
 * and checks run. A shell command can still write, so the Portal compares the worktree before and after
 * the run and does not accept a run that changed it.
 *
 * Every control is a per-run flag or environment variable: the user's Claude Code settings stay untouched.
 * Run as a script, this module is the hook: it reads the PreToolUse event on stdin and the run's guard
 * from `AGENT_POOL_RUN_GUARD`.
 *
 * @module agent-pool/runner/claude-run-guard
 */

import { fileURLToPath, pathToFileURL } from 'node:url';
import { readModelRouting } from './model-routing.js';
import { evaluateHostAdmission } from './host-admission.js';
import { claimSubagentSlot, managedChildReason, MANAGED_CHILD_HINT, routeSubagentCall } from './subagent-routing.js';

export const RUN_GUARD_ENV = 'AGENT_POOL_RUN_GUARD';
export const RUN_GUARD_MARK = '[agent-pool run guard]';

const AGENT_TOOLS = new Set([
  'Agent',
  'Task',
]);

const WRITE_TOOLS = [
  'Edit',
  'MultiEdit',
  'Write',
  'NotebookEdit',
];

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
const MCP_TOOL_MATCHER = 'mcp__.*';

const FIND_ACTIONS = /(^|\s)-(exec|execdir|ok|okdir|delete|fprint|fprintf|fls)\b/;
const BOARD_CLI = /^node\s+\S*mcp-agent-portal\.js\s+call\s+workflow_board(\s|$)/;
const HARMLESS_REDIRECT = /\d?>&\d|\d?>\s*\/dev\/null/g;

/**
 * @typedef {object} SubagentPolicy
 * @property {string} model exact model every native sub-agent runs on
 * @property {string} tier
 * @property {number} maxConcurrent sub-agents running at once in one run
 * @property {boolean} admission refuse new sub-agents while the host is constrained
 * @property {number} maxPerRun sub-agents the run may start in total
 * @property {string[]} types sub-agent types that run natively
 *
 * @typedef {object} RunGuard
 * @property {string|null} stage
 * @property {boolean} orchestrateOnly
 * @property {boolean} [readOnly] edit and MCP write tools refused, the shell allowed
 * @property {SubagentPolicy|null} subagents null when the provider has no model for the sub-agent tier
 * @property {string|null} [slotDir] the run's sub-agent slot directory (claudeRunControls)
 */

/**
 * The guard of one Claude Code run from the routing policy.
 *
 * @param {object} run
 * @param {string|null} [run.stage]
 * @param {string} [run.provider]
 * @param {boolean} [run.readOnly] a read-only run whatever its stage (an independent audit)
 * @param {ReturnType<typeof readModelRouting>} [policy]
 * @returns {RunGuard}
 */
export function claudeRunGuard({ stage = null, provider = 'claude', readOnly = false } = {}, policy = readModelRouting()) {
  let native = policy.nativeSubagents;
  let model = policy.models[provider]?.[native.tier] ?? null;
  let orchestrateOnly = Boolean(stage) && policy.orchestrateOnlyStages.includes(stage);
  return {
    stage,
    orchestrateOnly,
    readOnly: !orchestrateOnly && (readOnly === true || (Boolean(stage) && (policy.readOnlyStages ?? []).includes(stage))),
    subagents: model ? {
      model,
      tier: native.tier,
      maxConcurrent: native.maxConcurrent,
      admission: native.admission,
      maxPerRun: native.maxPerRun,
      types: native.types,
    } : null,
  };
}

/**
 * @param {string} value
 * @returns {string}
 */
function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/**
 * The hook command: this module run by the current Node.js binary.
 *
 * @returns {string}
 */
export function runGuardHookCommand() {
  return `${shellQuote(process.execPath)} ${shellQuote(fileURLToPath(import.meta.url))}`;
}

/**
 * Environment and CLI arguments that apply a guard to one `claude -p` run.
 *
 * @param {RunGuard} guard
 * @param {object} [options]
 * @param {string} [options.hookCommand]
 * @param {string|null} [options.slotDir] directory the hook claims the run's sub-agent slots in
 * @returns {{env: Record<string, string>, args: string[]}}
 */
export function claudeRunControls(guard, { hookCommand = runGuardHookCommand(), slotDir = null } = {}) {
  let env = {
    [RUN_GUARD_ENV]: JSON.stringify({
      ...guard,
      slotDir,
    }),
  };
  if (guard.subagents) {
    env.CLAUDE_CODE_SUBAGENT_MODEL = guard.subagents.model;
    env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE = '1';
    env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS = String(guard.subagents.maxConcurrent);
    env.ANTHROPIC_SMALL_FAST_MODEL = guard.subagents.model;
  }
  let matchers = [
    ...AGENT_TOOLS,
    ...(guard.orchestrateOnly ? [...WRITE_TOOLS, 'Bash', MCP_TOOL_MATCHER] : []),
    ...(guard.readOnly ? [...WRITE_TOOLS, MCP_TOOL_MATCHER] : []),
  ];
  let args = [];
  if (matchers.length) {
    let settings = {
      hooks: {
        PreToolUse: [
          {
            matcher: matchers.join('|'),
            hooks: [
              {
                type: 'command',
                command: hookCommand,
              },
            ],
          },
        ],
      },
    };
    args.push('--settings', JSON.stringify(settings));
  }
  if (guard.orchestrateOnly || guard.readOnly) args.push('--disallowedTools', ...WRITE_TOOLS);
  return {
    env,
    args,
  };
}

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
 * Whether a shell command only reads: every piped or chained part is a read-only command, and nothing is
 * written through a redirection. The Portal's workflow board CLI is allowed: it is the delegation path.
 *
 * @param {string} command
 * @returns {boolean}
 */
export function isReadOnlyCommand(command) {
  let text = String(command ?? '').trim();
  if (!text) return false;
  let bare = unquoted(text)?.replace(HARMLESS_REDIRECT, redirect => ' '.repeat(redirect.length));
  if (!bare || />/.test(bare)) return false;
  let parts = [];
  let start = 0;
  for (let match of bare.matchAll(/&&|\|\||[;|&\n]/g)) {
    parts.push([bare.slice(start, match.index), text.slice(start, match.index)]);
    start = match.index + match[0].length;
  }
  parts.push([bare.slice(start), text.slice(start)]);
  return parts.every(([part, original]) => {
    let words = part.trim().split(/\s+/).filter(Boolean);
    if (!words.length) return true;
    let [name] = words;
    if (name === 'git') return READ_ONLY_GIT.has(gitSubcommand(words.slice(1)));
    if (name === 'find') return !FIND_ACTIONS.test(part);
    if (name === 'node') return BOARD_CLI.test(original.trim().replace(/"/g, ''));
    return READ_ONLY_COMMANDS.has(name);
  });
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

/**
 * Decide one PreToolUse event. Null allows the call; a reason refuses it.
 *
 * @param {{tool_name?: string, tool_input?: object}} event
 * @param {RunGuard} guard
 * @param {object} [options]
 * @param {() => ReturnType<typeof evaluateHostAdmission>} [options.admit]
 * @returns {string|null}
 */
export function decideToolUse(event, guard, { admit = () => evaluateHostAdmission() } = {}) {
  let tool = String(event?.tool_name ?? '');
  if (AGENT_TOOLS.has(tool)) {
    let refusal = decideSubagent(event?.tool_input, guard, admit);
    if (refusal) return refusal;
  }
  if (guard.readOnly) return decideReadOnly(tool, event?.tool_input, guard);
  if (!guard.orchestrateOnly) return null;
  let orchestrateOnly = `${RUN_GUARD_MARK} The ${guard.stage} stage plans and delegates; it does not execute.`;
  let redirect = 'Put the plan in your answer (the execute stage runs it) or create child cards with the workflow_board decompose action.';
  if (WRITE_TOOLS.includes(tool)) return `${orchestrateOnly} ${tool} is refused. ${redirect}`;
  if (tool === 'Bash' && !isReadOnlyCommand(event?.tool_input?.command)) {
    return `${orchestrateOnly} Only read-only shell commands run here. ${redirect}`;
  }
  if (tool.startsWith('mcp__') && !isReadOnlyMcpCall(tool, event?.tool_input)) {
    return `${orchestrateOnly} Only reading MCP tools run here. ${redirect}`;
  }
  return null;
}

/**
 * A read-only run: no edit tool and no MCP write; any shell command runs (the Portal's worktree check
 * catches a shell write).
 *
 * @param {string} tool
 * @param {object|undefined} input
 * @param {RunGuard} guard
 * @returns {string|null}
 */
function decideReadOnly(tool, input, guard) {
  let readOnly = `${RUN_GUARD_MARK} This ${guard.stage ?? 'review'} run is read-only.`;
  if (WRITE_TOOLS.includes(tool)) return `${readOnly} ${tool} is refused; report the change you would make in your answer.`;
  if (tool.startsWith('mcp__') && !isReadOnlyMcpCall(tool, input)) {
    return `${readOnly} Only reading MCP tools run here; report what should be written in your answer.`;
  }
  return null;
}

/**
 * An Agent call: a native sub-agent when its type, tier, the host load and the run's total allow it,
 * else a refusal that points to a managed child. The slot is claimed last, so a refused call uses none.
 *
 * @param {object|undefined} input
 * @param {RunGuard} guard
 * @param {() => ReturnType<typeof evaluateHostAdmission>} admit
 * @returns {string|null}
 */
function decideSubagent(input, guard, admit) {
  let decision = routeSubagentCall(input, guard.subagents);
  if (decision.route === 'managed') return `${RUN_GUARD_MARK} ${managedChildReason(decision, guard.subagents)}`;
  if (guard.subagents?.admission) {
    let admission = admit();
    if (!admission.admitted) {
      return `${RUN_GUARD_MARK} No new sub-agent now: ${admission.message} Continue the step in this session, or delegate it through the Portal.`;
    }
  }
  let slot = claimSubagentSlot(guard.slotDir, guard.subagents?.maxPerRun);
  if (!slot.claimed) {
    return `${RUN_GUARD_MARK} This run has started its ${slot.used} sub-agents. ${MANAGED_CHILD_HINT}`;
  }
  return null;
}

/**
 * The PreToolUse hook answer that refuses a call.
 *
 * @param {string} reason
 * @returns {object}
 */
export function denyOutput(reason) {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  };
}

/**
 * Number of tool calls the guard refused in a run, from its stream events.
 *
 * @param {object[]} events
 * @returns {number}
 */
export function countGuardRefusals(events) {
  let refused = 0;
  for (let event of events) {
    if (event?.type !== 'user' || !Array.isArray(event.message?.content)) continue;
    for (let block of event.message.content) {
      if (block?.type !== 'tool_result' || !block.is_error) continue;
      let text = typeof block.content === 'string'
        ? block.content
        : (Array.isArray(block.content) ? block.content.map(part => part?.text ?? '').join('') : '');
      if (text.includes(RUN_GUARD_MARK)) refused += 1;
    }
  }
  return refused;
}

/**
 * The hook's answer for its raw input: a refusal, or null to allow. Fails closed: an event or a guard it
 * cannot read refuses the call (the hook is only configured on guarded runs).
 *
 * @param {string} input PreToolUse event JSON from stdin
 * @param {string|undefined} guardJson the run's guard from `AGENT_POOL_RUN_GUARD`
 * @returns {object|null}
 */
export function hookResponse(input, guardJson) {
  let guard;
  let event;
  try {
    guard = JSON.parse(guardJson ?? '');
    event = JSON.parse(input);
  } catch {
    guard = null;
  }
  if (!guard || typeof guard !== 'object' || !event || typeof event !== 'object') {
    return denyOutput(`${RUN_GUARD_MARK} The run guard could not read this tool call, so it is refused.`);
  }
  let reason = decideToolUse(event, guard);
  return reason ? denyOutput(reason) : null;
}

async function runHook() {
  let input = '';
  for await (let chunk of process.stdin) input += chunk;
  let response = hookResponse(input, process.env[RUN_GUARD_ENV]);
  if (response) process.stdout.write(JSON.stringify(response));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runHook();
}

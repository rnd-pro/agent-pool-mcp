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
 * - accounting: their usage is counted in the run's stats (claude-usage.js).
 * Claude Code's helper model (`ANTHROPIC_SMALL_FAST_MODEL`) is the sub-agent model too, never the run's.
 *
 * Orchestrate-only stages (planning and delegation, `orchestrateOnlyStages` of the routing policy) cannot
 * execute: the file-writing tools are removed from the run (`--disallowedTools`) and the same PreToolUse
 * hook refuses them, and any shell command that is not read-only, also inside native sub-agents.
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

const FIND_ACTIONS = /(^|\s)-(exec|execdir|ok|okdir|delete|fprint|fprintf|fls)\b/;
const BOARD_CLI = /^node\s+\S*mcp-agent-portal\.js\s+call\s+workflow_board(\s|$)/;
const HARMLESS_REDIRECT = /\d?>&\d|\d?>\s*\/dev\/null/g;

/**
 * @typedef {object} SubagentPolicy
 * @property {string} model exact model every native sub-agent runs on
 * @property {string} tier
 * @property {number} maxConcurrent sub-agents running at once in one run
 * @property {boolean} admission refuse new sub-agents while the host is constrained
 *
 * @typedef {object} RunGuard
 * @property {string|null} stage
 * @property {boolean} orchestrateOnly
 * @property {SubagentPolicy|null} subagents null when the provider has no model for the sub-agent tier
 */

/**
 * The guard of one Claude Code run from the routing policy.
 *
 * @param {object} run
 * @param {string|null} [run.stage]
 * @param {string} [run.provider]
 * @param {ReturnType<typeof readModelRouting>} [policy]
 * @returns {RunGuard}
 */
export function claudeRunGuard({ stage = null, provider = 'claude' } = {}, policy = readModelRouting()) {
  let native = policy.nativeSubagents;
  let model = policy.models[provider]?.[native.tier] ?? null;
  return {
    stage,
    orchestrateOnly: Boolean(stage) && policy.orchestrateOnlyStages.includes(stage),
    subagents: model ? {
      model,
      tier: native.tier,
      maxConcurrent: native.maxConcurrent,
      admission: native.admission,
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
 * @returns {{env: Record<string, string>, args: string[]}}
 */
export function claudeRunControls(guard, { hookCommand = runGuardHookCommand() } = {}) {
  let env = {
    [RUN_GUARD_ENV]: JSON.stringify(guard),
  };
  if (guard.subagents) {
    env.CLAUDE_CODE_SUBAGENT_MODEL = guard.subagents.model;
    env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE = '1';
    env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS = String(guard.subagents.maxConcurrent);
    env.ANTHROPIC_SMALL_FAST_MODEL = guard.subagents.model;
  }
  let matchers = [
    ...(guard.subagents?.admission ? [...AGENT_TOOLS] : []),
    ...(guard.orchestrateOnly ? [...WRITE_TOOLS, 'Bash'] : []),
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
  if (guard.orchestrateOnly) args.push('--disallowedTools', ...WRITE_TOOLS);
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
  if (AGENT_TOOLS.has(tool) && guard.subagents?.admission) {
    let decision = admit();
    if (!decision.admitted) {
      return `${RUN_GUARD_MARK} No new sub-agent now: ${decision.message} Continue the step in this session, or delegate it through the Portal.`;
    }
  }
  if (!guard.orchestrateOnly) return null;
  let orchestrateOnly = `${RUN_GUARD_MARK} The ${guard.stage} stage plans and delegates; it does not execute.`;
  let redirect = 'Put the plan in your answer (the execute stage runs it) or create child cards with the workflow_board decompose action.';
  if (WRITE_TOOLS.includes(tool)) return `${orchestrateOnly} ${tool} is refused. ${redirect}`;
  if (tool === 'Bash' && !isReadOnlyCommand(event?.tool_input?.command)) {
    return `${orchestrateOnly} Only read-only shell commands run here. ${redirect}`;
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

async function runHook() {
  let input = '';
  for await (let chunk of process.stdin) input += chunk;
  let guard;
  let event;
  try {
    guard = JSON.parse(process.env[RUN_GUARD_ENV] ?? 'null');
    event = JSON.parse(input || '{}');
  } catch {
    return;
  }
  if (!guard) return;
  let reason = decideToolUse(event, guard);
  if (reason) process.stdout.write(JSON.stringify(denyOutput(reason)));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runHook();
}

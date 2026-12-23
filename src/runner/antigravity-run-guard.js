/**
 * Run guard of Antigravity CLI (`agy`) runs: applies the canonical `decideToolUse` policy from
 * `claude-run-guard.js` inside Antigravity's `PreToolUse` command hook, installed per-run via
 * `--add-dir <hubDir>` (`.agents/hooks.json`).
 *
 * Antigravity sends camelCase protojson on stdin (`toolCall: { id, name, args }`), injects a
 * framework `toolSummary` field into tool args, uses single-underscore eager MCP tool names
 * (`mcp_<server>_<tool>`) alongside `call_mcp_tool`, and strictly validates hook stdout protojson
 * (`{"decision":"allow"}` or `{"decision":"deny","reason":"..."}`). Unknown top-level stdout keys
 * fail open in Antigravity, so this module emits only the strict protojson contract and fails closed
 * on any parse or schema error.
 *
 * @module agent-pool/runner/antigravity-run-guard
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { accessEnv } from './agent-access.js';
import {
  isAuditGuard,
  decideToolUse,
  RUN_GUARD_ENV,
  RUN_GUARD_MARK,
  suspendOutput,
} from './claude-run-guard.js';

export const ANTIGRAVITY_WRITE_TOOLS = new Set([
  'write_file',
  'write_to_file',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
  'sed_file',
  'delete_knowledge',
]);

export const ANTIGRAVITY_NOTEBOOK_EDIT_TOOLS = new Set([
  'notebook_edit',
]);

export const ANTIGRAVITY_READ_TOOLS = new Set([
  'read_file',
  'view_file',
  'view_file_outline',
  'view_code_item',
]);

export const ANTIGRAVITY_GLOB_TOOLS = new Set([
  'find_by_name',
  'list_dir',
]);

export const ANTIGRAVITY_GREP_TOOLS = new Set([
  'grep_search',
]);

export const ANTIGRAVITY_SUBAGENT_TOOLS = new Set([
  'invoke_subagent',
  'define_subagent',
  'run_workflow',
  'browser_subagent',
  'swarm',
  'schedule',
]);

export const ANTIGRAVITY_MUTATING_TOOLS = new Set([
  'send_command_input',
  'notebook_execution',
  'open_browser_url',
  'execute_browser_javascript',
]);

const PATH_ARG_KEYS = new Set([
  'Path',
  'TargetFile',
  'FilePath',
  'AbsolutePath',
  'File',
  'NotebookPath',
  'DirectoryPath',
  'SearchDirectory',
  'SearchPath',
  'Cwd',
  'cwd',
  'file_path',
  'notebook_path',
  'path',
]);

const DEFAULT_HOOK_TIMEOUT_SECONDS = 10;

/**
 * @param {string} value
 * @returns {string}
 */
function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/**
 * Command invoked by Antigravity's `PreToolUse` hook: this module executed by the current Node.js binary.
 *
 * @returns {string}
 */
export function antigravityHookCommand() {
  return `${shellQuote(process.execPath)} ${shellQuote(fileURLToPath(import.meta.url))}`;
}

/**
 * Per-run `.agents/hooks.json` structure for Antigravity CLI.
 *
 * @param {{ hookCommand?: string, timeoutSeconds?: number }} [options]
 * @returns {object}
 */
export function antigravityHooksConfig({
  hookCommand = antigravityHookCommand(),
  timeoutSeconds = DEFAULT_HOOK_TIMEOUT_SECONDS,
} = {}) {
  return {
    'agent-pool-guard': {
      PreToolUse: [
        {
          matcher: '*',
          hooks: [
            {
              type: 'command',
              command: hookCommand,
              timeout: timeoutSeconds,
            },
          ],
        },
      ],
    },
  };
}

/**
 * Environment overrides and hooks config applying a run guard to one `agy` invocation.
 * Native subagents are disabled (`subagents: null`) because Antigravity has no forced subagent tier override.
 *
 * @param {import('./claude-run-guard.js').RunGuard} guard
 * @param {{ hookCommand?: string, hubDir?: string|null, controlFile?: string|null }} [options]
 * @returns {{ env: Record<string, string|undefined>, hooksConfig: object }}
 */
export function antigravityRunControls(guard, {
  hookCommand = antigravityHookCommand(),
  hubDir = null,
  controlFile = null,
} = {}) {
  let hubRoots = resolveHubRoots(hubDir);
  return {
    env: {
      ...accessEnv(guard.access, null),
      [RUN_GUARD_ENV]: JSON.stringify({
        ...guard,
        slotDir: null,
        controlFile,
        hubDir: hubDir ? path.resolve(hubDir) : null,
        hubRoots,
        subagents: null,
      }),
    },
    hooksConfig: antigravityHooksConfig({ hookCommand }),
  };
}

/**
 * @param {string|null|undefined} hubDir
 * @returns {string[]}
 */
function resolveHubRoots(hubDir) {
  if (!hubDir) return [];
  let resolved = path.resolve(hubDir);
  let roots = [resolved];
  try {
    let real = fs.realpathSync(resolved);
    if (real && !roots.includes(real)) roots.push(real);
  } catch { /* directory may not exist yet in pure unit tests */ }
  return roots;
}

/**
 * @param {string} targetPath
 * @param {string[]} hubRoots
 * @param {string|null} cwd
 * @returns {boolean}
 */
function pathInsideHub(targetPath, hubRoots, cwd) {
  if (!targetPath || !hubRoots.length) return false;
  let candidate = path.isAbsolute(targetPath)
    ? path.resolve(targetPath)
    : path.resolve(cwd || process.cwd(), targetPath);
  let candidates = [candidate];
  try {
    let real = fs.realpathSync(candidate);
    if (real && !candidates.includes(real)) candidates.push(real);
  } catch { /* target file may not exist yet */ }
  for (let root of hubRoots) {
    for (let item of candidates) {
      if (item === root || item.startsWith(`${root}${path.sep}`)) return true;
    }
  }
  return false;
}

/**
 * @param {unknown} value
 * @param {string[]} hubRoots
 * @param {string|null} cwd
 * @param {string} [key]
 * @param {number} [depth]
 * @returns {boolean}
 */
function argsTargetHub(value, hubRoots, cwd, key = '', depth = 0) {
  if (!hubRoots.length || value === null || value === undefined || depth > 6) return false;
  if (typeof value === 'string') {
    if (hubRoots.some(root => value.includes(root))) return true;
    if (PATH_ARG_KEYS.has(key) && pathInsideHub(value, hubRoots, cwd)) return true;
    return false;
  }
  if (Array.isArray(value)) {
    return value.some(item => argsTargetHub(item, hubRoots, cwd, key, depth + 1));
  }
  if (typeof value === 'object') {
    return Object.entries(value).some(([childKey, childValue]) =>
      argsTargetHub(childValue, hubRoots, cwd, childKey, depth + 1));
  }
  return false;
}

/**
 * Strip Antigravity framework display fields (such as `toolSummary`) that Antigravity attaches to
 * `PreToolUse` args before forwarding the real payload to an MCP server.
 *
 * @param {unknown} args
 * @returns {Record<string, any>}
 */
function stripFrameworkFields(args) {
  if (!args || typeof args !== 'object' || Array.isArray(args)) return {};
  let cleaned = { ...args };
  delete cleaned.toolSummary;
  return cleaned;
}

/**
 * @param {Record<string, any>} args
 * @param {string[]} keys
 * @returns {string}
 */
function firstString(args, keys) {
  for (let key of keys) {
    if (typeof args[key] === 'string' && args[key].length > 0) return args[key];
  }
  return '';
}

/**
 * Normalize an Antigravity `PreToolUse` event into the canonical `{ tool_name, tool_input, agent_id? }`
 * shape expected by `decideToolUse`. Returns `{ invalid: true }` when the event is malformed.
 *
 * @param {object} event
 * @returns {{ tool_name: string, tool_input: Record<string, any>, rawName: string, agent_id?: string } | { invalid: true }}
 */
export function normalizeAntigravityToolEvent(event) {
  let toolCall = event?.toolCall;
  if (!toolCall || typeof toolCall !== 'object' || Array.isArray(toolCall)) return { invalid: true };
  let rawName = typeof toolCall.name === 'string' ? toolCall.name.trim() : '';
  if (!rawName) return { invalid: true };
  let rawArgs = toolCall.args && typeof toolCall.args === 'object' && !Array.isArray(toolCall.args)
    ? toolCall.args
    : {};
  let isSubagent = Boolean(
    event.conversationId
    && event.rootConversationId
    && event.conversationId !== event.rootConversationId,
  );
  let base = isSubagent ? { agent_id: String(event.conversationId) } : {};

  if (rawName === 'call_mcp_tool') {
    let server = firstString(rawArgs, ['ServerName', 'serverName']).trim();
    let tool = firstString(rawArgs, ['ToolName', 'toolName']).trim();
    if (!server || !tool) return { invalid: true };
    let forwarded = rawArgs.Arguments ?? rawArgs.arguments ?? {};
    if (typeof forwarded !== 'object' || forwarded === null || Array.isArray(forwarded)) {
      return { invalid: true };
    }
    return {
      ...base,
      rawName,
      tool_name: `mcp__${server}__${tool}`,
      tool_input: stripFrameworkFields(forwarded),
    };
  }

  if (rawName === 'list_resources' || rawName === 'read_resource') {
    let server = firstString(rawArgs, ['ServerName', 'serverName']).trim() || 'unknown';
    return {
      ...base,
      rawName,
      tool_name: `mcp__${server}__${rawName}`,
      tool_input: stripFrameworkFields(rawArgs),
    };
  }

  if (rawName.startsWith('mcp__')) {
    return {
      ...base,
      rawName,
      tool_name: rawName,
      tool_input: stripFrameworkFields(rawArgs),
    };
  }

  if (rawName.startsWith('mcp_')) {
    let rest = rawName.slice(4);
    let separator = rest.indexOf('_');
    if (separator <= 0 || separator === rest.length - 1) return { invalid: true };
    let server = rest.slice(0, separator);
    let tool = rest.slice(separator + 1);
    return {
      ...base,
      rawName,
      tool_name: `mcp__${server}__${tool}`,
      tool_input: stripFrameworkFields(rawArgs),
    };
  }

  if (rawName === 'run_command') {
    return {
      ...base,
      rawName,
      tool_name: 'Bash',
      tool_input: {
        ...rawArgs,
        command: firstString(rawArgs, ['CommandLine', 'command']),
      },
    };
  }

  if (rawName === 'send_command_input') {
    return {
      ...base,
      rawName,
      tool_name: 'Bash',
      tool_input: {
        ...rawArgs,
        command: firstString(rawArgs, ['Input', 'input']),
      },
    };
  }

  if (ANTIGRAVITY_WRITE_TOOLS.has(rawName)) {
    return {
      ...base,
      rawName,
      tool_name: 'Write',
      tool_input: {
        ...rawArgs,
        file_path: firstString(rawArgs, ['Path', 'TargetFile', 'FilePath', 'AbsolutePath', 'path']),
      },
    };
  }

  if (ANTIGRAVITY_NOTEBOOK_EDIT_TOOLS.has(rawName)) {
    return {
      ...base,
      rawName,
      tool_name: 'NotebookEdit',
      tool_input: {
        ...rawArgs,
        notebook_path: firstString(rawArgs, ['Path', 'NotebookPath', 'path']),
      },
    };
  }

  if (ANTIGRAVITY_READ_TOOLS.has(rawName)) {
    return {
      ...base,
      rawName,
      tool_name: 'Read',
      tool_input: {
        ...rawArgs,
        file_path: firstString(rawArgs, ['Path', 'AbsolutePath', 'File', 'file_path', 'path']),
      },
    };
  }

  if (ANTIGRAVITY_GLOB_TOOLS.has(rawName)) {
    return {
      ...base,
      rawName,
      tool_name: 'Glob',
      tool_input: {
        ...rawArgs,
        path: firstString(rawArgs, ['SearchDirectory', 'DirectoryPath', 'Path', 'path']),
        pattern: firstString(rawArgs, ['Pattern', 'pattern']),
      },
    };
  }

  if (ANTIGRAVITY_GREP_TOOLS.has(rawName)) {
    return {
      ...base,
      rawName,
      tool_name: 'Grep',
      tool_input: {
        ...rawArgs,
        path: firstString(rawArgs, ['SearchPath', 'Path', 'path']),
      },
    };
  }

  if (ANTIGRAVITY_SUBAGENT_TOOLS.has(rawName)) {
    return {
      ...base,
      rawName,
      tool_name: 'Agent',
      tool_input: {
        ...rawArgs,
        subagent_type: firstString(rawArgs, ['TypeName', 'typeName']) || rawName,
        model: firstString(rawArgs, ['Model', 'model']),
      },
    };
  }

  return {
    ...base,
    rawName,
    tool_name: rawName,
    tool_input: stripFrameworkFields(rawArgs),
  };
}

/**
 * Decide one Antigravity `PreToolUse` event. Null allows the call; a string refuses it.
 *
 * @param {object} event
 * @param {import('./claude-run-guard.js').RunGuard & { hubDir?: string|null, hubRoots?: string[] }} guard
 * @param {object} [options]
 * @returns {string|null}
 */
export function decideAntigravityToolUse(event, guard, options = {}) {
  let normalized = normalizeAntigravityToolEvent(event);
  if (normalized.invalid) {
    return `${RUN_GUARD_MARK} The run guard could not read this tool call, so it is refused.`;
  }

  let hubRoots = Array.isArray(guard.hubRoots) && guard.hubRoots.length
    ? guard.hubRoots
    : resolveHubRoots(guard.hubDir);
  let cwd = typeof event?.cwd === 'string' && event.cwd ? event.cwd : null;
  if (argsTargetHub(event.toolCall?.args, hubRoots, cwd)) {
    return `${RUN_GUARD_MARK} Access to the internal Agent Pool hub directory is refused.`;
  }

  let rawName = normalized.rawName;
  if (
    (guard.orchestrateOnly || guard.readOnly || guard.consultation) && !isAuditGuard(guard)
    && (ANTIGRAVITY_MUTATING_TOOLS.has(rawName) || rawName.startsWith('browser_'))
  ) {
    let mode = guard.consultation ? `${guard.consultation.mode} consultation`
      : guard.readOnly ? `${guard.stage ?? 'review'} read-only run`
        : `${guard.stage ?? 'orchestrate'} stage`;
    return `${RUN_GUARD_MARK} ${rawName} is refused in this ${mode}.`;
  }

  let effectiveGuard = { ...guard, subagents: null };
  // A plain listing is no search, whatever folder it names.
  if (rawName === 'list_dir') normalized.tool_name = 'LS';
  return decideToolUse(normalized, effectiveGuard, {
    searchCwd: firstString(event.toolCall?.args ?? {}, ['Cwd', 'cwd']) || cwd,
    ...options,
  });
}

/**
 * Strict Antigravity protojson deny payload.
 *
 * @param {string} reason
 * @returns {{ decision: 'deny', reason: string }}
 */
export function antigravityDenyOutput(reason) {
  return {
    decision: 'deny',
    reason,
  };
}

/**
 * Strict Antigravity protojson allow payload.
 *
 * @returns {{ decision: 'allow' }}
 */
export function antigravityAllowOutput() {
  return {
    decision: 'allow',
  };
}

/**
 * Evaluate raw stdin and `AGENT_POOL_RUN_GUARD` JSON for Antigravity's `PreToolUse` hook.
 * Fails closed on any missing or malformed input.
 *
 * @param {string} input
 * @param {string|undefined} guardJson
 * @returns {{ decision: 'allow' } | { decision: 'deny', reason: string }}
 */
export function antigravityHookResponse(input, guardJson) {
  let guard;
  let event;
  try {
    guard = JSON.parse(guardJson ?? '');
    event = JSON.parse(input);
  } catch {
    guard = null;
  }
  if (!guard || typeof guard !== 'object' || Array.isArray(guard)
    || !event || typeof event !== 'object' || Array.isArray(event)) {
    return antigravityDenyOutput(`${RUN_GUARD_MARK} The run guard could not read this tool call, so it is refused.`);
  }
  let suspended = suspendOutput(guard);
  if (suspended) {
    return antigravityDenyOutput(suspended.stopReason);
  }
  let reason = decideAntigravityToolUse(event, guard);
  return reason ? antigravityDenyOutput(reason) : antigravityAllowOutput();
}

/**
 * Count normalized Antigravity tool results that were refused by the run guard.
 *
 * @param {object[]} events
 * @returns {number}
 */
export function countAntigravityGuardRefusals(events) {
  let refused = 0;
  for (let event of events) {
    if (event?.type !== 'tool_result') continue;
    if (!event.is_error && event.status !== 'error') continue;
    let text = typeof event.output === 'string' ? event.output : JSON.stringify(event.output ?? '');
    if (text.includes(RUN_GUARD_MARK)) refused += 1;
  }
  return refused;
}

async function runHook() {
  let input = '';
  for await (let chunk of process.stdin) input += chunk;
  let response = antigravityHookResponse(input, process.env[RUN_GUARD_ENV]);
  process.stdout.write(JSON.stringify(response));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runHook();
}

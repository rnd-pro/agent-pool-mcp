/**
 * Task notifications, partial results and final diagnostics from Codex's JSONL event stream.
 * @module agent-pool/runner/codex-stream-events
 */
import { reportedLimit } from './process-manager.js';
import { codexBilling, readTurnRecords, responseTokens } from './codex-turn.js';
import { privateSessionField } from '../tools/session-fields.js';

const CATALOG_UNAUTHORIZED = /^\d{4}-\d\d-\d\dT\S+\s+ERROR\s+codex_models_manager::manager:\s+failed to refresh available models: unexpected status 401 Unauthorized(?:[:,\s]|$)/;
const CATALOG_NOTICE = 'Codex model catalog refresh returned 401. Check Codex sign-in if this persists.';
const GUARD_NOTICE = 'The run guard blocked a tool request before execution. Check the task permissions.';
const PATCH_NOTICE = 'A patch did not match the file. Codex subsequently completed the turn.';

// Older JSONL items can lack an id. Use their position in this run in both representations.
function toolRecord(item, index) {
  let id = item.id || item.call_id || `codex-event-${index}`;
  let name;
  let args;
  if (item.type === 'command_execution') {
    name = 'shell';
    args = { command: item.command ?? '' };
  } else if (item.type === 'file_change') {
    name = 'file_change';
    args = { changes: item.changes ?? [] };
  } else if (item.type === 'mcp_tool_call') {
    name = item.tool ?? item.name ?? 'mcp_tool';
    args = item.arguments ?? item.input ?? {};
  } else {
    return null;
  }

  let failed = item.status === 'failed' || item.status === 'error' || item.error
    || (Number.isInteger(item.exit_code) && item.exit_code !== 0);
  let output = item.aggregated_output ?? item.output ?? item.result ?? item.error?.message ?? '';
  return { id, name, args, output, status: failed ? 'error' : 'success' };
}

/**
 * Convert a CLI event to task notifications. A tool can emit both a call and a result.
 * @param {object} ev
 * @param {number} index position in the JSONL event list, also used by codexSnapshot
 * @returns {object|object[]|null}
 */
export function normalizeCodexEvent(ev, index) {
  if (ev.type === 'item.completed' && ev.item) {
    let item = ev.item;
    if (item.type === 'agent_message') {
      let content = item.text ?? '';
      if (!content.trim()) return null;
      return { type: 'message', role: 'assistant', content };
    }

    let tool = toolRecord(item, index);
    if (tool) {
      let { id, name, args, output, status } = tool;
      return [
        { type: 'tool_use', id, name, parameters: args },
        { type: 'tool_result', tool_use_id: id, name, output, status },
      ];
    }
  }

  if (ev.type === 'error') {
    return {
      type: 'error',
      message: ev.message ?? ev.error ?? JSON.stringify(ev),
      error: ev.message ?? ev.error ?? JSON.stringify(ev),
    };
  }

  return null;
}

/**
 * @param {object[]} events
 * @param {number} startedAt
 * @param {string|null} sessionId original thread when resuming
 * @param {{stderrData: string, code: number|null}} [exit] final invocation only
 * @returns {{sessionId: string|null, response: string, stats: object|null, toolCalls: object[], toolResults: object[], totalEvents: number, errors?: string[], warnings?: string[]}}
 */
export function codexSnapshot(events, startedAt, sessionId, exit) {
  let threadId = extractThreadId(events);
  let records = readTurnRecords(threadId ?? sessionId);
  return {
    sessionId: threadId,
    response: extractResponseText(events),
    stats: extractStats(events, startedAt, sessionId, records),
    ...toolHistory(events),
    ...(exit ? {
      ...codexTurnDiagnostics(events, exit.stderrData, exit.code, records, startedAt),
      providerLimit: reportedLimit(events),
    } : {}),
    totalEvents: events.length,
  };
}

// The router echoes tool diagnostics across lines. Collapse only the exact output recorded in this run.
function foldToolEchoes(stderr, records, startedAt, warnings) {
  if (!stderr.includes('blocked by PreToolUse hook')
    && !stderr.includes('apply_patch verification failed:')) {
    return stderr;
  }
  for (let { type, timestamp, payload } of records) {
    if (type !== 'response_item' || !(Date.parse(timestamp) >= startedAt)) continue;
    if (payload?.type !== 'custom_tool_call_output' && payload?.type !== 'function_call_output') continue;
    let output = payload.output;
    for (let part of Array.isArray(output) ? output : [output]) {
      let text = typeof part === 'string' ? part : part?.text;
      if (typeof text !== 'string') continue;
      let diagnostic = text.replace(/^Script error:\n/, '');
      let patch = payload.type === 'custom_tool_call_output' && text.startsWith('Script error:\n')
        && /^apply_patch verification failed: Failed to find expected lines in [^\n]+\n[^\n]/
          .test(diagnostic);
      if (!patch && !isGuardEcho(diagnostic)) continue;
      let index = toolEchoIndex(stderr, diagnostic);
      if (index < 0) continue;
      let replacement = patch ? 'error=apply_patch verification failed: recovered tool diagnostic'
        : 'error=Command blocked by PreToolUse hook: [agent-pool run guard]';
      if (patch) warnings.add(PATCH_NOTICE);
      stderr = stderr.slice(0, index) + replacement
        + stderr.slice(index + ('error=' + diagnostic).length);
    }
  }
  return stderr;
}

function isGuardEcho(denial) {
  let command = denial.startsWith('Command blocked by PreToolUse hook: [agent-pool run guard]')
    && denial.includes('. Command: ') && denial.includes('\n');
  let tool = denial.startsWith('Tool call blocked by PreToolUse hook: [agent-pool run guard]')
    && /\.\s+Tool: mcp__[\w-]+__[\w-]+$/.test(denial);
  return command || tool;
}

function toolEchoIndex(stderr, diagnostic) {
  let echo = 'error=' + diagnostic;
  let index = stderr.indexOf(echo);
  if (index < 0) return -1;
  let prefix = stderr.slice(stderr.lastIndexOf('\n', index) + 1, index);
  if (!/^\d{4}-\d\d-\d\dT\S+\s+ERROR\s+codex_core::tools::router:\s*$/.test(prefix)) return -1;
  let end = index + echo.length;
  return end === stderr.length || stderr[end] === '\n' ? index : -1;
}

/**
 * Only a successful final turn proves that a tool or catalog failure was recovered.
 * @param {object[]} events
 * @param {string} stderrData
 * @param {number|null} code
 * @param {object[]} [records]
 * @param {number} [startedAt]
 * @returns {{errors: string[], warnings?: string[]}}
 */
export function codexTurnDiagnostics(events, stderrData, code, records = [], startedAt = Infinity) {
  let errors = extractErrors(events);
  let completed = hasCompletedFinalTurn(events);
  if (code === 0 && !completed && !errors.length) {
    errors.push('Codex did not complete a turn with a final assistant response.');
  }
  if (code === 0 && completed && !errors.length) {
    let warnings = new Set();
    let recoveredStderr = foldToolEchoes(stripCompletedTurnTracing(stderrData, warnings), records, startedAt, warnings);
    recoveredStderr = foldScopedToolFailures(recoveredStderr, records, startedAt, warnings);
    if (isRecoveredStderr(recoveredStderr, warnings)) {
      return warnings.size ? { errors, warnings: [...warnings] } : { errors };
    }
  }
  return { errors: errors.concat(filteredStderrErrors(stderrData)) };
}

function extractResponseText(events) {
  return events
    .filter(e => e.type === 'item.completed' && e.item?.type === 'agent_message')
    .map(e => e.item.text ?? '')
    .filter(text => text && text.trim().length > 0)
    .join('\n');
}

function extractThreadId(events) {
  let threadEvent = events.find(e => e.type === 'thread.started');
  return threadEvent?.thread_id ?? null;
}

function extractStats(events, startedAt, sessionId, records) {
  let tokens = responseTokens(records, startedAt);
  if (tokens) return { tokens, billing: codexBilling(records, startedAt) };
  if (sessionId) return null;
  let completed = events.find(e => e.type === 'turn.completed' && e.usage);
  if (!completed) return null;
  return {
    tokens: {
      input: completed.usage.input_tokens ?? 0,
      cachedInput: completed.usage.cached_input_tokens ?? 0,
      output: completed.usage.output_tokens ?? 0,
      reasoning: completed.usage.reasoning_output_tokens ?? 0,
      total: (completed.usage.input_tokens ?? 0) + (completed.usage.output_tokens ?? 0),
    },
  };
}

function toolHistory(events) {
  let tools = new Map();
  for (let [index, event] of events.entries()) {
    if (event.type !== 'item.completed' || !event.item) continue;
    let record = toolRecord(event.item, index);
    if (record) tools.set(record.id, record);
  }
  let toolCalls = [];
  let toolResults = [];
  for (let { id, name, args, output, status } of tools.values()) {
    toolCalls.push({ id, name, args });
    let text = typeof output === 'string' ? output
      : JSON.stringify(output, (key, value) => privateSessionField(key) ? undefined : value);
    toolResults.push({ id, name, output: text.slice(0, 500), status });
  }
  return { toolCalls, toolResults };
}

function extractErrors(events) {
  return events
    .filter(e => e.type === 'error' || e.type === 'turn.failed')
    .map(e => e.message ?? e.error?.message ?? e.error ?? JSON.stringify(e));
}

function hasCompletedFinalTurn(events) {
  let completed = false;
  let response = false;
  for (let event of events) {
    if (event.type === 'turn.started') {
      completed = false;
      response = false;
    } else if (event.type === 'item.completed' && event.item?.type === 'agent_message') {
      response = typeof event.item.text === 'string' && Boolean(event.item.text.trim())
        && (!event.item.phase || event.item.phase === 'final_answer');
    } else if (event.type === 'turn.completed') {
      completed = response;
    } else if (event.type === 'turn.failed') {
      completed = false;
    }
  }
  return completed;
}

// Codex emits structured tracing to stderr even when it exits successfully. Tool
// input/output records may contain literal newlines; only consume their continuation
// when it has the known tracing footer. Never swallow a separate timestamped ERROR,
// an unterminated log's unknown continuation, or an ordinary unstructured error.
const TRACE_HEADER = /^\d{4}-\d\d-\d\dT\S+\s+(TRACE|DEBUG|INFO|WARN|ERROR)\s+([\w.:]+?)(?=\{|:\s)/;
const MULTILINE_TRACE_TARGETS = new Set(['session_loop', 'code_mode.grpc.callback']);
const TRACE_FOOTER = /\bterminal\.type=\S+\s+model=\S+\s+slug=\S+\s*$/;

function stripCompletedTurnTracing(stderr, warnings) {
  let lines = stderr.split('\n');
  let kept = [];
  for (let i = 0; i < lines.length; i++) {
    let header = TRACE_HEADER.exec(lines[i].trim());
    if (!header || header[1] === 'ERROR') {
      kept.push(lines[i]);
      continue;
    }
    // Analytics reports an HTTP error body as a separate JSON block. It is
    // not a failed model turn. Consume only a complete, parsed error body.
    let analytics = /^\d{4}-\d\d-\d\dT\S+\s+WARN\s+codex_analytics::client: events failed with status \d{3} [^:\n]+: (\{.*)$/.exec(lines[i].trim());
    if (analytics) {
      let body = analytics[1];
      for (let j = i + 1; j < lines.length && !TRACE_HEADER.test(lines[j].trim()); j++) {
        body += "\n" + lines[j];
        try {
          let parsed = JSON.parse(body);
          if (parsed && typeof parsed.error?.message === "string" && typeof parsed.error?.type === "string") {
            i = j;
            warnings.add("Codex analytics telemetry failed; the model turn completed.");
          }
          break;
        } catch {}
      }
    }
    if (MULTILINE_TRACE_TARGETS.has(header[2]) && !TRACE_FOOTER.test(lines[i])) {
      for (let j = i + 1; j < lines.length && !TRACE_HEADER.test(lines[j].trim()); j++) {
        if (TRACE_FOOTER.test(lines[j])) {
          i = j;
          break;
        }
      }
    }
  }
  return kept.join('\n');
}

// A Code Mode wrapper can echo a failed tool call as an ERROR-level tracing event.
// Only remove the exact tool failure already delivered to this completed turn.
// An unknown transport error, an unproven echo or a failed turn remains fatal.
function foldScopedToolFailures(stderr, records, startedAt, warnings) {
  let echoes = new Map();
  let truncatedGuardEchoes = [];
  for (let { type, timestamp, payload } of records) {
    if (type !== "response_item" || !(Date.parse(timestamp) >= startedAt)) continue;
    if (!["custom_tool_call_output", "function_call_output"].includes(payload?.type)) continue;
    for (let part of Array.isArray(payload.output) ? payload.output : [payload.output]) {
      let text = typeof part === "string" ? part : part?.text;
      if (typeof text !== "string") continue;
      // The Code Mode result can be truncated to exactly 100 characters.
      // Only the known orchestration guard, with matching same-turn evidence
      // and a near-identical timestamp, can use this fallback.
      if (text.length === 100 && text.startsWith("Command blocked by PreToolUse hook: [agent-pool run guard] The orchestrate stage plans and delegates")) {
        truncatedGuardEchoes.push({ text, at: Date.parse(timestamp) });
      }
      if (!text.startsWith("Script error:\n")) continue;
      let diagnostic = text.slice("Script error:\n".length);
      if (diagnostic.includes("\n")) continue;
      let kind = /^exec_command failed: CreateProcess \{ message: /s.test(diagnostic) ? "tool" :
        /^Command blocked by PreToolUse hook: \[agent-pool run guard\].+\. Command: .+/.test(diagnostic) ? "guard" : null;
      if (kind) echoes.set(diagnostic, kind);
    }
  }
  return stderr.split("\n").filter(line => {
    let match = /^\d{4}-\d\d-\d\dT\S+\s+ERROR\s+code_mode\.grpc\.callback\{[^\n]+\}:code_mode\.broker\.invoke_tool\{[^\n]*\btool_name="exec_command"\}: codex_core::tools::router: error=(.+)$/.exec(line.trim());
    if (!match) return true;
    let kind = echoes.get(match[1]);
    if (!kind && /^Command blocked by PreToolUse hook: \[agent-pool run guard\] The orchestrate stage plans and delegates; it does not execute\. Only read-only shell commands run here\..+\. Command: .+$/.test(match[1])) {
      let at = Date.parse(line.trim().split(/\s+/)[0]);
      let index = truncatedGuardEchoes.findIndex(echo => match[1].startsWith(echo.text) && echo.at >= at && echo.at - at <= 1000);
      if (index >= 0) {
        truncatedGuardEchoes.splice(index, 1);
        kind = "guard";
      }
    }
    if (!kind) return true;
    warnings.add(kind === "guard" ? GUARD_NOTICE : "A tool request failed and was reported to Codex; the turn completed. Inspect the tool result and follow-up.");
    return false;
  }).join("\n");
}

function isRecoveredStderr(stderrData, warnings) {
  let guardDiagnostic = false;
  let toolOutput = false;
  return stderrData.split('\n').every(line => {
    let diagnostic = line.trim();
    if (!diagnostic || diagnostic === 'Reading additional input from stdin...') return true;
    if (CATALOG_UNAUTHORIZED.test(diagnostic)) {
      warnings.add(CATALOG_NOTICE);
      return true;
    }
    // Codex's timestamped startup warnings and known recovered tool diagnostics.
    if (/^\d{4}-\d\d-\d\dT\S+\s+WARN\s+codex_[\w:]+:/.test(diagnostic)) return true;
    // The router reports tool failures even when the agent subsequently completes the turn.
    if (/^\d{4}-\d\d-\d\dT\S+\s+ERROR\s+codex_core::tools::router:\s*error=/.test(diagnostic)) {
      let unprovenToolDenial = /error=Tool call blocked by PreToolUse hook: \[agent-pool run guard\]/;
      if (unprovenToolDenial.test(diagnostic)) return false;
      // The output a failed command quotes can span lines; it says nothing about the turn itself.
      toolOutput = /error=(?:write_stdin|exec_command) failed:/.test(diagnostic);
      guardDiagnostic = /error=(?:Tool call|Command) blocked by PreToolUse hook(?::|$)/.test(diagnostic);
      if (guardDiagnostic) warnings.add(GUARD_NOTICE);
      return guardDiagnostic || toolOutput || /error=apply_patch verification failed:/.test(diagnostic);
    }
    if (/^\d{4}-\d\d-\d\dT\S+\s+ERROR\s+/.test(diagnostic)) return false;
    if (toolOutput) return true;
    diagnostic = diagnostic.replace(/^(?:Error:|error=)\s*/, '');
    if (/^Tool call blocked by PreToolUse hook: \[agent-pool run guard\]/.test(diagnostic)) return false;
    if (/^(?:Tool call|Command) blocked by PreToolUse hook(?::|$)/.test(diagnostic)) {
      guardDiagnostic = true;
      warnings.add(GUARD_NOTICE);
      return true;
    }
    if (guardDiagnostic && /^(?:Only read-only shell commands run here\.|Put the plan in your answer \(the execute stage runs it\) or create child cards with the workflow_board decompose action\.)$/.test(diagnostic)) return true;
    guardDiagnostic = false;
    return /^apply_patch verification failed:/.test(diagnostic);
  });
}

/**
 * Remove the routine stdin notice while retaining other diagnostics.
 * @param {string} stderrData
 * @returns {string[]}
 */
export function filteredStderrErrors(stderrData) {
  if (!stderrData) return [];
  let filtered = stderrData
    .split('\n')
    .filter(line => line.trim() !== 'Reading additional input from stdin...')
    .map(line => CATALOG_UNAUTHORIZED.test(line.trim()) ? CATALOG_NOTICE : line)
    .join('\n')
    .trim();
  return filtered ? [filtered] : [];
}

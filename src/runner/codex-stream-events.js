/**
 * Task notifications, partial results and final diagnostics from Codex's JSONL event stream.
 * @module agent-pool/runner/codex-stream-events
 */
import { limitExcerpt, ownError, reportedLimit } from './process-manager.js';
import { errorEvents, hasUnreadableLine, sessionDiagnostics } from './session-stream.js';
import { codexBilling, readTurnRecords, responseTokens } from './codex-turn.js';
import { privateSessionField } from '../tools/session-fields.js';
import { classifyDiagnostics } from './codex-diagnostics.js';
import { invocationEvidence } from './codex-tool-evidence.js';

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
 * @param {string|null} [taskSecret] removed from an error message
 * @returns {object|object[]|null}
 */
export function normalizeCodexEvent(ev, index, taskSecret = null) {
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
    let raw = ev.message ?? ev.error?.message ?? ev.error ?? ev;
    let message = boundedErrors(typeof raw === 'string' ? raw : JSON.stringify(raw), null, taskSecret).join('\n');
    return {
      type: 'error',
      message,
      error: message,
    };
  }

  return null;
}

function finalTurn(events) {
  let status = 'incomplete';
  let finalAnswer = '';
  for (let { type, item } of events) {
    if (type === 'turn.started') {
      status = 'incomplete';
      finalAnswer = '';
    } else if (type === 'item.completed' && item?.type === 'agent_message') {
      let final = !item.phase || item.phase === 'final_answer';
      finalAnswer = final && typeof item.text === 'string' && item.text.trim() ? item.text : '';
      status = 'incomplete';
    } else if (type === 'turn.completed' && finalAnswer) {
      status = 'completed';
    } else if (type === 'turn.failed') {
      status = 'failed';
    }
  }
  return { status, finalAnswer };
}

// Reasoning, an error or an item without text changes nothing; any other item, also one that only started, may have.
function mayHaveActed(events) {
  return hasUnreadableLine(events) || events.some(({ type, item }) => type === 'turn.completed'
    || (type.startsWith('item.') && item && !['reasoning', 'error'].includes(item.type)
      && (item.type !== 'agent_message' || item.text?.trim())));
}

function workflowMarker(text) {
  let matches = text.matchAll(/^[ \t]*WORKFLOW_RESULT:[ \t]*([a-z_]+)[ \t]*\r?$/gim);
  return [...matches].at(-1)?.[1].toLowerCase() ?? null;
}

// Shortened for display. A limit named beyond that keeps an entry of its own, so the provider is still held back.
function boundedErrors(text, code, taskSecret) {
  let shown = sessionDiagnostics(text, code, taskSecret);
  let limit = limitExcerpt(text);
  if (limit && !limitExcerpt(shown.join())) shown.push(...sessionDiagnostics(limit, code, taskSecret));
  return shown;
}

function settlement(events, records, startedAt, threadId, exit, tools) {
  let { code, signal = null, timeout = null, stderrData = '', taskSecret } = exit;
  let evidence = invocationEvidence(records, startedAt, threadId);
  let turn = finalTurn(events);
  if (evidence.turnId) turn.id = evidence.turnId;
  // A run limit only cleaned up a process that had completed its turn.
  let answered = Boolean(timeout) && turn.status === 'completed';
  let clean = answered || (code === 0 && !signal && !timeout);
  let errors = extractErrors(errorEvents(events, clean && turn.status === 'completed'))
    .flatMap(text => boundedErrors(text, code, taskSecret));
  if (!clean && (signal || code == null || timeout)) {
    let reason = timeout ? 'timeout: ' + timeout : signal ?? 'no exit code';
    errors.push(`Codex was interrupted (${reason}). Inspect the run before resuming.`);
  } else if (clean && turn.status !== 'completed' && !errors.length) {
    errors.push('Codex did not complete a turn with a final assistant response.');
  }
  let diagnostics = classifyDiagnostics(stderrData, evidence, clean && !errors.length);
  errors.push(...boundedErrors(diagnostics.errors.join('\n'), code, taskSecret));
  if (!clean && !errors.length) {
    errors.push(`Codex exited with code ${code}. Check the CLI configuration.`);
  }
  let outcomes = new Map(tools.map(tool => [tool.callId, tool]));
  for (let tool of diagnostics.tools) outcomes.set(tool.callId, tool);
  let outcome = {
    process: { code, signal, timeout },
    turn,
    tools: [...outcomes.values()],
    workflowResult: errors.length ? null : workflowMarker(turn.finalAnswer),
  };
  let providerLimit = errors.length ? reportedLimit(events, ownError(diagnostics.ownText)) : undefined;
  return { errors, outcome, providerLimit, ...(diagnostics.warnings ? { warnings: diagnostics.warnings } : {}) };
}

/**
 * @param {object[]} events
 * @param {number} startedAt
 * @param {string|null} sessionId
 * @param {{stderrData?: string, code: number|null, signal?: string|null, timeout?: string|null, taskSecret?: string|null}} [exit]
 * @returns {object}
 */
export function codexSnapshot(events, startedAt, sessionId, exit) {
  let threadId = extractThreadId(events) ?? sessionId;
  let records = readTurnRecords(threadId);
  let history = toolHistory(events);
  let tools = history.toolResults.map(({ id, name, status }) => ({
    callId: id, name, status: status === 'error' ? 'failed' : 'success',
  }));
  let result = exit ? settlement(events, records, startedAt, threadId, exit, tools) : null;
  return {
    sessionId: threadId,
    response: result?.outcome.turn.status === 'completed'
      ? result.outcome.turn.finalAnswer : extractResponseText(events),
    ...(mayHaveActed(events) ? { mayHaveActed: true } : {}),
    stats: extractStats(events, startedAt, sessionId, records),
    ...history,
    ...(result ? result : {
      outcome: {
        process: { code: null, signal: null, timeout: 'soft' },
        turn: { status: 'pending', finalAnswer: '' },
        tools,
        workflowResult: null,
      },
    }),
    totalEvents: events.length,
  };
}

/**
 * @param {object[]} events
 * @param {string} stderrData
 * @param {number|null} code
 * @param {object[]} [records]
 * @param {number} [startedAt]
 * @returns {object}
 */
export function codexTurnDiagnostics(events, stderrData, code, records = [], startedAt = Infinity) {
  return settlement(events, records, startedAt, extractThreadId(events), { stderrData, code }, []);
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
    .map(e => {
      let message = e.message ?? e.error?.message ?? e.error;
      return typeof message === 'string' && message ? message : 'Codex reported a failed turn.';
    });
}

/**
 * Task notifications, partial results and final diagnostics from Codex's JSONL event stream.
 * @module agent-pool/runner/codex-stream-events
 */
import { readTurnRecords, responseTokens } from './codex-turn.js';

/**
 * Convert a CLI event to task notifications. A tool can emit both a call and a result.
 * @param {object} ev
 * @returns {object|object[]|null}
 */
export function normalizeCodexEvent(ev) {
  if (ev.type === 'item.completed' && ev.item) {
    let item = ev.item;
    if (item.type === 'agent_message') {
      let content = item.text ?? '';
      if (!content.trim()) return null;
      return { type: 'message', role: 'assistant', content };
    }

    if (item.type === 'command_execution') {
      return [
        {
          type: 'tool_use',
          name: 'shell',
          parameters: { command: item.command ?? '' },
        },
        {
          type: 'tool_result',
          output: item.aggregated_output ?? '',
          status: item.status ?? 'completed',
        },
      ];
    }

    if (item.type === 'file_change') {
      let changes = item.changes ?? [];
      return {
        type: 'tool_use',
        name: 'file_change',
        parameters: { changes },
      };
    }

    if (item.type === 'mcp_tool_call') {
      return [
        {
          type: 'tool_use',
          name: item.name ?? 'mcp_tool',
          parameters: item.arguments ?? item.input ?? {},
        },
        {
          type: 'tool_result',
          output: item.output ?? item.result ?? '',
          status: item.status ?? 'completed',
        },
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
 * @returns {{sessionId: string|null, response: string, stats: object|null, toolCalls: object[], toolResults: object[], totalEvents: number}}
 */
export function codexSnapshot(events, startedAt, sessionId) {
  let threadId = extractThreadId(events);
  return {
    sessionId: threadId,
    response: extractResponseText(events),
    stats: extractStats(events, startedAt, sessionId, threadId),
    toolCalls: extractToolCalls(events),
    toolResults: extractToolResults(events),
    totalEvents: events.length,
  };
}

/**
 * A recovered tool error can be ignored only after a successful final turn.
 * @param {object[]} events
 * @param {string} stderrData
 * @param {number|null} code
 * @returns {string[]}
 */
export function codexTurnErrors(events, stderrData, code) {
  let errors = extractErrors(events);
  let completed = hasCompletedFinalTurn(events);
  if (code === 0 && !completed && !errors.length) {
    errors.push('Codex did not complete a turn with a final assistant response.');
  }
  if (code === 0 && completed && !errors.length && isRecoveredStderr(stderrData)) return errors;
  return errors.concat(filteredStderrErrors(stderrData));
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

function extractStats(events, startedAt, sessionId, threadId) {
  let tokens = responseTokens(readTurnRecords(threadId ?? sessionId), startedAt);
  if (tokens) return { tokens };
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

function extractToolCalls(events) {
  return events
    .filter(e => e.type === 'item.completed' && ['command_execution', 'mcp_tool_call', 'file_change'].includes(e.item?.type))
    .map(e => {
      let item = e.item;
      if (item.type === 'command_execution') {
        return { name: 'shell', args: { command: item.command ?? '' } };
      }
      if (item.type === 'file_change') {
        return { name: 'file_change', args: { changes: item.changes ?? [] } };
      }
      return { name: item.name ?? 'mcp_tool', args: item.arguments ?? item.input ?? {} };
    });
}

function extractToolResults(events) {
  return events
    .filter(e => e.type === 'item.completed' && ['command_execution', 'mcp_tool_call'].includes(e.item?.type))
    .map(e => ({
      name: e.item.type === 'command_execution' ? 'shell' : e.item.name ?? 'mcp_tool',
      output: (e.item.aggregated_output ?? e.item.output ?? e.item.result ?? '').toString().substring(0, 500),
    }));
}

function extractErrors(events) {
  return events
    .filter(e => e.type === 'error' || e.type === 'turn.failed')
    .map(e => e.message ?? e.error ?? JSON.stringify(e));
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

function isRecoveredStderr(stderrData) {
  let guardDiagnostic = false;
  return stderrData.split('\n').every(line => {
    let diagnostic = line.trim();
    if (!diagnostic || diagnostic === 'Reading additional input from stdin...') return true;
    // Codex's timestamped startup warnings and known recovered tool diagnostics.
    if (/^\d{4}-\d\d-\d\dT\S+\s+WARN\s+codex_[\w:]+:/.test(diagnostic)) return true;
    // The router reports tool failures even when the agent subsequently completes the turn.
    if (/^\d{4}-\d\d-\d\dT\S+\s+ERROR\s+codex_core::tools::router:\s*error=/.test(diagnostic)) {
      guardDiagnostic = /error=(?:Tool call|Command) blocked by PreToolUse hook(?::|$)/.test(diagnostic);
      return true;
    }
    if (/^\d{4}-\d\d-\d\dT\S+\s+ERROR\s+/.test(diagnostic)) return false;
    diagnostic = diagnostic.replace(/^(?:Error:|error=)\s*/, '');
    if (/^(?:Tool call|Command) blocked by PreToolUse hook(?::|$)/.test(diagnostic)) {
      guardDiagnostic = true;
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
    .join('\n')
    .trim();
  return filtered ? [filtered] : [];
}

const SCOPED = /^\d{4}-\d\d-\d\dT\S+\s+(INFO|ERROR)\s+(code_mode\.grpc\.callback\{[^\n}]+\}:code_mode\.broker\.invoke_tool\{[^\n}]*\btool_name="exec_command"\}): (.+)$/;
const GUARD = /^Command blocked by PreToolUse hook: \[agent-pool run guard\].+\. Command: .+$/;
const TRUNCATED = 'Command blocked by PreToolUse hook: [agent-pool run guard] '
  + 'The orchestrate stage plans and delegates';
const DISPATCH = 'codex.code_mode.nested_tool_dispatched';
const READY = 'codex.tool_result_ready';
const ROUTER = 'codex_core::tools::router: error=';
const OUTPUT_TYPES = new Set(['function_call_output', 'custom_tool_call_output']);

function outputs(records) {
  let parts = [];
  for (let { type, timestamp, payload } of records) {
    if (type !== 'response_item' || !OUTPUT_TYPES.has(payload?.type)) continue;
    let { output, call_id: callId } = payload;
    for (let part of Array.isArray(output) ? output : [output]) {
      let text = typeof part === 'string' ? part : part?.text;
      if (typeof text !== 'string') continue;
      parts.push({ text, callId, at: Date.parse(timestamp), type: payload.type });
    }
  }
  return parts;
}

/**
 * @param {object[]} records
 * @param {number} startedAt
 * @param {string|null} threadId
 * @returns {object}
 */
export function invocationEvidence(records, startedAt, threadId) {
  let current = records.filter(record => Date.parse(record.timestamp) >= startedAt);
  let start = current.findLastIndex(r => r.type === 'event_msg' && r.payload?.type === 'task_started');
  let turnId = current[start]?.payload.turn_id;
  let body = current.slice(start + 1);
  let end = body.findIndex(r => r.type === 'event_msg' && r.payload?.type === 'task_complete');
  let completed = end >= 0 && Boolean(turnId) && body[end].payload.turn_id === turnId;
  return {
    turnId, threadId, completed,
    parts: outputs(end < 0 ? body : body.slice(0, end)),
  };
}

function toolSpans(lines) {
  let spans = new Map();
  for (let [index, line] of lines.entries()) {
    let match = SCOPED.exec(line.trim());
    if (!match) continue;
    let [, level, span, detail] = match;
    let entry = spans.get(span) ?? { errors: [], events: [] };
    spans.set(span, entry);
    if (level === 'ERROR') {
      if (detail.startsWith(ROUTER)) {
        let at = Date.parse(line.trim().split(/\s+/)[0]);
        entry.errors.push({ index, text: detail.slice(ROUTER.length), at });
      }
      continue;
    }
    let name = /^codex_otel\.trace_safe: event.name="([^"]+)"/.exec(detail)?.[1];
    if (name !== DISPATCH && name !== READY) continue;
    let turn = /\bturn_id="([^"]+)"/.exec(detail)?.[1];
    let id = /\bcall_id="([^"]+)"/.exec(detail)?.[1];
    entry.events.push({ index, name, turn, id });
  }
  return spans;
}

function linkedCall(span, events, index, evidence) {
  let [start, end] = events;
  if (events.length !== 2 || start.name !== DISPATCH || end.name !== READY) return null;
  if (!(start.index < index && index < end.index)) return null;
  if (!start.id || start.id !== end.id || !start.turn || start.turn !== end.turn) return null;
  if (start.turn !== evidence.turnId || !span.includes(' invocation.id=')) return null;
  if (!span.includes(' runtime_tool_call_id=') || !span.includes(' execution.id=')) return null;
  return start.id;
}

function outerCalls(lines, evidence) {
  let calls = new Map();
  for (let [index, line] of lines.entries()) {
    if (!/^\S+\s+INFO session_loop\{/.test(line)) continue;
    let detail = line.split('}: codex_otel.trace_safe: ')[1];
    if (!detail?.includes('tool_name="exec"') || !detail.includes('tool_source="direct"')) continue;
    if (!detail.includes(`conversation.id=${evidence.threadId} `)) continue;
    if (!detail.includes(`turn_id="${evidence.turnId}"`)) continue;
    let id = /\bcall_id="([^"]+)"/.exec(detail)?.[1];
    if (!id) continue;
    let positions = calls.get(id) ?? [];
    if (detail.startsWith('event.name="codex.tool_call_received"')) positions.push({ index, start: true });
    if (detail.startsWith('event.name="codex.tool_result_ready"')) positions.push({ index, start: false });
    calls.set(id, positions);
  }
  return calls;
}

function abbreviated(part, failure, evidence, linked, calls) {
  if (!linked || !evidence.completed || !part.callId || part.text.length !== 100) return false;
  if (!part.text.startsWith(TRUNCATED) || !failure.text.startsWith(part.text)) return false;
  if (!failure.text.startsWith(TRUNCATED + '; it does not execute. Only read-only shell commands run here.')) {
    return false;
  }
  let positions = calls.get(part.callId);
  if (positions?.length !== 2) return false;
  let [before, after] = positions;
  return before.start && !after.start && before.index < failure.index && failure.index < after.index
    && part.at >= failure.at && part.at - failure.at <= 1000;
}

/**
 * @param {string[]} lines
 * @param {object} evidence
 * @returns {Map<number, object>}
 */
export function scopedFailures(lines, evidence) {
  let candidates = [];
  let calls = outerCalls(lines, evidence);
  let counts = new Map();
  let identities = new Map();
  for (let [span, { events, errors }] of toolSpans(lines)) {
    let conversation = /\bconversation\.id=([^ }]+)/.exec(span)?.[1];
    if (conversation && conversation !== evidence.threadId) continue;
    for (let failure of errors) {
      let { text, index } = failure;
      let denied = GUARD.test(text);
      if (!denied && !text.startsWith('exec_command failed: CreateProcess { message: ')) continue;
      let linked = linkedCall(span, events, index, evidence);
      if ((events.length || span.includes(' invocation.id=')) && !linked) continue;
      let matches = evidence.parts.filter(part => part.text === 'Script error:\n' + text);
      if (!matches.length && denied && conversation) {
        matches = evidence.parts.filter(part => abbreviated(part, failure, evidence, linked, calls));
      }
      for (let part of matches) counts.set(part, (counts.get(part) ?? 0) + 1);
      if (matches.length !== 1) continue;
      let [part] = matches;
      let callId = linked ?? part.callId ?? `router-line-${index}`;
      identities.set(callId, (identities.get(callId) ?? 0) + 1);
      let tool = { callId, name: 'exec_command', status: denied ? 'denied' : 'failed' };
      if (linked && part.callId) tool.parentCallId = part.callId;
      candidates.push({ index, tool, part });
    }
  }
  let proven = new Map();
  for (let { index, tool, part } of candidates) {
    if (counts.get(part) === 1 && identities.get(tool.callId) === 1) proven.set(index, tool);
  }
  return proven;
}

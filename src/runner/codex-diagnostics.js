import { scopedFailures } from './codex-tool-evidence.js';

const CATALOG_UNAUTHORIZED = /^\d{4}-\d\d-\d\dT\S+\s+ERROR\s+codex_models_manager::manager:\s+failed to refresh available models: unexpected status 401 Unauthorized(?:[:,\s]|$)/;
const SESSION_DELETE = /^\d{4}-\d\d-\d\dT\S+\s+ERROR\s+rmcp::transport::streamable_http_client: fail to delete session: Client error: HTTP request failed:/;
const CLEANUP_NOTICE = 'MCP session cleanup failed after the request.';
const CATALOG_NOTICE = 'Codex model catalog refresh returned 401. Check Codex sign-in if this persists.';
const GUARD_NOTICE = 'The run guard blocked a tool request before execution. Check the task permissions.';
const PATCH_NOTICE = 'A patch did not match the file. Check the tool result before proceeding.';
const TOOL_NOTICE = 'A tool request failed. Inspect the tool result and follow-up.';
const TRACE_HEADER = /^\d{4}-\d\d-\d\dT\S+\s+(TRACE|DEBUG|INFO|WARN|ERROR)\s+([\w.:]+?)(?=\{|:\s)/;
const MULTILINE_TARGETS = new Set(['session_loop', 'code_mode.grpc.callback']);
const TRACE_FOOTER = /\bterminal\.type=\S+\s+model=\S+\s+slug=\S+\s*$/;
const ANALYTICS = /^\d{4}-\d\d-\d\dT\S+\s+WARN\s+codex_analytics::client: events failed with status \d{3} [^:\n]+: (\{.*)$/;
const ROUTER = /^\d{4}-\d\d-\d\dT\S+\s+ERROR\s+codex_core::tools::router:\s*error=/;
const GUARD = /^(?:Tool call|Command) blocked by PreToolUse hook(?::|$)/;
const GUARD_LINES = new Set([
  'Only read-only shell commands run here.',
  'Put the plan in your answer (the execute stage runs it) or create child cards with the workflow_board decompose action.',
]);
const ERROR_LINE = /^(?:Error:|error=)/;
const STDIN = 'Reading additional input from stdin...';

function traceEnd(lines, index, target, warnings) {
  let analytics = ANALYTICS.exec(lines[index].trim());
  if (!analytics && !MULTILINE_TARGETS.has(target)) return index;
  for (let i = index; i < lines.length; i++) {
    if (i > index && TRACE_HEADER.test(lines[i].trim())) break;
    if (!analytics && TRACE_FOOTER.test(lines[i])) return i;
    if (!analytics || !lines[i].trimEnd().endsWith('}')) continue;
    if (i - index > 64) break;
    let body = [analytics[1], ...lines.slice(index + 1, i + 1)].join('\n');
    try {
      let { error } = JSON.parse(body);
      if (typeof error?.message !== 'string' || typeof error?.type !== 'string') break;
      warnings.add('Codex analytics telemetry failed. Check telemetry separately.');
      return i;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  return index;
}

function matchEcho(lines, index, parts) {
  for (let part of parts) {
    let text = part.text.replace(/^Script error:\n/, '');
    let patch = part.type === 'custom_tool_call_output' && part.text.startsWith('Script error:\n')
      && /^apply_patch verification failed: Failed to find expected lines in [^\n]+\n[^\n]/.test(text);
    let guard = text.startsWith('Command blocked by PreToolUse hook: [agent-pool run guard]')
      && text.includes('. Command: ') && text.includes('\n');
    let mcp = text.startsWith('Tool call blocked by PreToolUse hook: [agent-pool run guard]')
      && /\.\s+Tool: mcp__[\w-]+__[\w-]+$/.test(text);
    if (!patch && !guard && !mcp) continue;
    let size = text.split('\n').length;
    if (lines.slice(index, index + size).join('\n').replace(ROUTER, '') !== text) continue;
    parts.delete(part);
    return { size, callId: part.callId, name: patch ? 'apply_patch' : mcp ? 'mcp' : 'shell' };
  }
  return null;
}

function directFailure(lines, index, parts) {
  let line = lines[index].trim();
  let router = ROUTER.test(line);
  let text = router ? line.replace(ROUTER, '') : line.replace(/^(?:Error:|error=)\s*/, '');
  let match = router && matchEcho(lines, index, parts);
  if (match) return match;
  if (text.startsWith('Tool call blocked by PreToolUse hook: [agent-pool run guard]')) return null;
  if (GUARD.test(text)) {
    let size = 1;
    while (GUARD_LINES.has(lines[index + size]?.trim())) size++;
    return { name: text.startsWith('Command') ? 'shell' : 'tool', size };
  }
  if (text.startsWith('apply_patch verification failed:')) return { name: 'apply_patch', size: 1 };
  if (!router) return null;
  let name = /^(write_stdin|exec_command) failed:/.exec(text)?.[1];
  if (!name) return null;
  let quoted = / log:$/.test(text)
    && /^HTTP \d{3} [^:]+(?:, Retry-After: \d+)?$/.test(lines[index + 1] ?? '');
  return { name, size: quoted ? 2 : 1 };
}

/**
 * @param {string} stderr
 * @param {object} evidence
 * @param {boolean} eligible
 * @returns {{errors: string[], ownText: string, warnings?: string[], tools: object[]}}
 */
export function classifyDiagnostics(stderr, evidence, eligible) {
  let lines = stderr.split(/\r?\n/);
  let scoped = scopedFailures(lines, evidence);
  let parts = new Set(evidence.parts);
  let warnings = new Set();
  let tools = [];
  let errors = [];
  // After an entry about a tool, plain lines can be its output until the next entry of the log.
  let own = [];
  let isQuoting = false;
  for (let i = 0; i < lines.length; i++) {
    let line = lines[i].trim();
    if (!line || line === STDIN) continue;
    let header = TRACE_HEADER.exec(line);
    if (header) isQuoting = false;
    if (header && header[1] !== 'ERROR') {
      i = traceEnd(lines, i, header[2], warnings);
      continue;
    }
    if (SESSION_DELETE.test(line)) {
      if (eligible) warnings.add(CLEANUP_NOTICE);
      else errors.push(CLEANUP_NOTICE);
      continue;
    }
    if (CATALOG_UNAUTHORIZED.test(line)) {
      if (eligible) warnings.add(CATALOG_NOTICE);
      else errors.push(CATALOG_NOTICE);
      continue;
    }
    let tool = scoped.get(i);
    if (!tool) {
      let direct = directFailure(lines, i, parts);
      if (direct) {
        let { name, size, callId = `router-line-${i}` } = direct;
        let status = ['shell', 'mcp', 'tool'].includes(name) ? 'denied' : 'failed';
        tool = { callId, name, status };
        i += size - 1;
      }
    }
    if (tool) {
      isQuoting = true;
      tools.push(tool);
      // The output of a failed command belongs to it, up to the next entry of the log. A patch echo needs its proof.
      while (tool.status === 'failed' && tool.name !== 'apply_patch' && i + 1 < lines.length
        && !TRACE_HEADER.test(lines[i + 1].trim()) && !ERROR_LINE.test(lines[i + 1])) i++;
      let notice = tool.status === 'denied' ? GUARD_NOTICE
        : tool.name === 'apply_patch' ? PATCH_NOTICE : TOOL_NOTICE;
      if (eligible) warnings.add(notice);
      else errors.push(tool.status === 'denied'
        ? 'Tool call blocked by PreToolUse hook.' : tool.name + ' failed. ' + notice);
    } else if (line.includes('codex_core::tools::router: error=') && header) {
      isQuoting = true;
      errors.push('Unverified Codex tool error. Inspect the invocation and its session record.');
    } else {
      errors.push(line);
      if (!isQuoting) own.push(lines[i].trimEnd());
    }
  }
  if (errors.length && warnings.delete(CATALOG_NOTICE)) errors.push(CATALOG_NOTICE);
  return { errors, tools, ownText: own.join('\n'), ...(warnings.size && eligible ? { warnings: [...warnings] } : {}) };
}

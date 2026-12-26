/**
 * Claude Code stream-json events as Agent Pool task events (`notifications/task/event`, `data.type`).
 *
 * Shapes follow what Claude Code prints with `--output-format stream-json --verbose`:
 * - tool results arrive as `user` events whose `message.content[]` holds `tool_result` blocks, with the
 *   permission decision in `tool_result_meta[]`; there is no top-level `tool_result` event;
 * - `system/init` reports the run's model and its available tools, skills, agents, plugins and MCP servers;
 * - every assistant message names its model, and a native sub-agent's messages carry `parent_tool_use_id`;
 * - `system/task_started` and `system/task_notification` report native sub-agents, `system/compact_boundary`
 *   a compaction and `system/api_retry` a retried request.
 *
 * Only names, counts, ids and sizes leave this module, plus tool output capped at TOOL_OUTPUT_LIMIT. Thinking
 * blocks, the init report's paths and login details, and prompts of sub-agent calls are never forwarded.
 *
 * @module agent-pool/runner/claude-stream-events
 */

import { limitExcerpt, ownError } from './process-manager.js';

export const TOOL_OUTPUT_LIMIT = 4000;
const NAME_LIST_LIMIT = 60;
const SHORT_TEXT_LIMIT = 160;

/**
 * @param {object[]} events
 * @returns {string|null} the session id the CLI named itself
 */
export function reportedSessionId(events) {
  return events.find(event => event.session_id)?.session_id ?? null;
}

/**
 * @param {object[]} events
 * @returns {string|null}
 */
export function extractSessionId(events) {
  return reportedSessionId(events)
    ?? events.find(event => event.message?.id)?.message?.id
    ?? null;
}

/**
 * @param {object[]} events
 * @returns {boolean} whether the last turn ended with its result
 */
export function hasFinalResult(events) {
  let last = events.findLast(event => ['assistant', 'user', 'result'].includes(event.type));
  return last?.type === 'result' && !last.is_error;
}

export function isMissingTranscript(events, result, sessionId, stderr) {
  if (!sessionId || events.length > 1 || !Number.isInteger(result.exitCode)) return false;
  let failure = events[0];
  let marker = failure?.startup_failure_reason;
  if (marker && marker !== 'resume_target_not_found') return false;
  if (failure && (failure.type !== 'result' || failure.is_error !== true
    || failure.num_turns || failure.subtype === 'success')) return false;
  let matches = message => typeof message === 'string'
    && message.trim().replace(/^Error:\s*/i, '') === `No conversation found with session ID: ${sessionId}`;
  if (stderr.trim() && !matches(stderr)) return false;
  if (!result.errors.every(message => matches(message) || (marker && message === marker))) {
    return false;
  }
  return marker === 'resume_target_not_found' || (result.exitCode > 0 && result.errors.length > 0);
}

/**
 * A result marked as an error replaces the answer texts of the run, so work that only they show would be lost. The CLI
 * prints its own error as an assistant message too: that one is no answer.
 *
 * @param {object[]} events
 * @returns {boolean}
 */
export function hasAnswerBeforeError(events) {
  let last = events.findLast(event => event.type === 'result');
  if (!last?.is_error) return false;
  let isOwnText = text => typeof last.result === 'string' && last.result.includes(text.trim());
  return events.some(({ type, message }) => type === 'assistant' && message?.model !== '<synthetic>'
    && Array.isArray(message?.content)
    && message.content.some(({ type: kind, text }) => kind === 'text' && text?.trim() && !isOwnText(text)));
}

/**
 * The error the run ended with, as an event for `reportedLimit`: an error event, or a result the CLI marked as an error.
 * The text of such a result can also quote a tool, so only one that starts like an error of the CLI counts.
 *
 * @param {object[]} events
 * @returns {object[]}
 */
export function finalError(events) {
  let last = events.findLast(event => ['assistant', 'user', 'result', 'error'].includes(event.type)
    && !event.unreadable && !event.plainText);
  if (last?.type === 'error') return [last];
  if (last?.type !== 'result' || !last.is_error) return [];
  let texts = Array.isArray(last.errors) && last.errors.length ? last.errors : [last.result];
  let message = texts.find(text => typeof text === 'string' && limitExcerpt(ownError(text.trim().split('\n')[0])));
  return message ? [{ type: 'error', message }] : [];
}

/**
 * @param {object[]} events
 * @param {string} stderrData
 * @returns {string[]}
 */
export function extractStreamErrors(events, stderrData) {
  let errors = events
    .filter(event => event.type === 'error')
    .map(event => event.error?.message ?? event.message ?? JSON.stringify(event.error ?? event));
  for (let event of events) {
    if (event.type !== 'result' || !event.is_error) continue;
    if (Array.isArray(event.errors) && event.errors.length) {
      errors.push(...event.errors);
    } else {
      errors.push(event.startup_failure_reason || event.result || 'Claude reported a failed result.');
    }
  }
  let filtered = stderrData
    .split('\n')
    .filter(line => line.trim() && !line.includes('MCP server'))
    .join('\n')
    .trim();
  if (filtered) errors.push(filtered);
  return errors;
}

/**
 * @param {unknown} value
 * @param {number} [limit]
 * @returns {string|null}
 */
function shortText(value, limit = SHORT_TEXT_LIMIT) {
  if (typeof value !== 'string') return null;
  let text = value.replace(/\s+/g, ' ').trim();
  if (!text) return null;
  return text.length > limit ? `${text.slice(0, limit - 3)}...` : text;
}

/**
 * @param {unknown} value
 * @returns {number|null}
 */
function count(value) {
  let number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

/**
 * @param {unknown} list
 * @returns {string[]}
 */
function names(list) {
  if (!Array.isArray(list)) return [];
  return list
    .map(item => typeof item === 'string' ? item : item?.name)
    .filter(name => typeof name === 'string' && name)
    .slice(0, NAME_LIST_LIMIT);
}

/**
 * The text of one `tool_result` block: a string, or the text parts of a content list.
 *
 * @param {object} block
 * @returns {string}
 */
export function toolResultText(block) {
  let content = block?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map(part => typeof part === 'string' ? part : part?.type === 'text' ? part.text ?? '' : `[${part?.type ?? 'part'}]`)
      .join('');
  }
  return '';
}

/**
 * The `tool_result` blocks of a `user` event with their permission decision.
 *
 * @param {object} event
 * @returns {{block: object, permission: object|null}[]}
 */
function toolResultBlocks(event) {
  if (event?.type !== 'user' || !Array.isArray(event.message?.content)) return [];
  let meta = Array.isArray(event.tool_result_meta) ? event.tool_result_meta : [];
  return event.message.content
    .filter(block => block?.type === 'tool_result')
    .map((block) => {
      let entry = meta.find(item => item?.id === block.tool_use_id) ?? (meta.length === 1 ? meta[0] : null);
      let decision = entry?.permission_decision ?? null;
      let refusedBy = entry?.refused_by ?? event.refused_by ?? null;
      return {
        block,
        permission: decision || refusedBy ? {
          decision: decision?.decision ?? null,
          source: refusedBy ?? decision?.source ?? null,
        } : null,
      };
    });
}

/**
 * @param {object} event system/init
 */
function runInitEvent(event) {
  let lists = {
    tools: names(event.tools),
    skills: names(event.skills),
    agents: names(event.agents),
    plugins: names(event.plugins),
    mcpServers: names(event.mcp_servers),
  };
  return {
    type: 'run_init',
    model: typeof event.model === 'string' ? event.model : null,
    permissionMode: typeof event.permissionMode === 'string' ? event.permissionMode : null,
    version: typeof event.claude_code_version === 'string' ? event.claude_code_version : null,
    counts: {
      tools: Array.isArray(event.tools) ? event.tools.length : 0,
      skills: Array.isArray(event.skills) ? event.skills.length : 0,
      agents: Array.isArray(event.agents) ? event.agents.length : 0,
      plugins: Array.isArray(event.plugins) ? event.plugins.length : 0,
      mcpServers: Array.isArray(event.mcp_servers) ? event.mcp_servers.length : 0,
    },
    names: lists,
  };
}

/**
 * The `model` of an assistant message Claude Code writes itself (an API error, a usage limit): no model
 * answered, so it is no evidence of one.
 */
const CLI_MESSAGE_MODEL = '<synthetic>';

/**
 * @param {unknown} model
 * @returns {boolean} whether an assistant message's `model` names a model that answered
 */
export function isReportedModel(model) {
  return typeof model === 'string' && model !== '' && model !== CLI_MESSAGE_MODEL;
}

/**
 * A stateful normalizer for one run: it remembers the model of each thread (main, and each native sub-agent
 * by its Agent call id) to report a model only when it first appears or changes, and the tool name of each
 * call so its result names it.
 *
 * @param {object} [options]
 * @param {string|null} [options.requestedModel] the route's model
 * @param {string|null} [options.subagentModel] the policy's native sub-agent model
 * @returns {{normalize: (event: object) => object[]}}
 */
export function createClaudeStreamNormalizer({ requestedModel = null, subagentModel = null } = {}) {
  /** @type {Map<string, string>} */
  let threadModels = new Map();
  /** @type {Map<string, string>} */
  let toolNames = new Map();
  /** @type {string|null} the last reported rate limit status and window */
  let rateLimitState = null;

  function modelEvent(model, parentToolUseId) {
    if (!isReportedModel(model)) return null;
    let thread = parentToolUseId || 'main';
    let previous = threadModels.get(thread) ?? null;
    if (previous === model) return null;
    threadModels.set(thread, model);
    return {
      type: 'model_observed',
      model,
      previous,
      thread: parentToolUseId ? 'subagent' : 'main',
      ...(parentToolUseId ? { parent_tool_use_id: parentToolUseId } : {}),
      requested: (parentToolUseId ? subagentModel : requestedModel) ?? null,
    };
  }

  /**
   * @param {object} event one stream-json event
   * @returns {object[]}
   */
  function normalize(event) {
    if (!event || typeof event !== 'object') return [];
    let parent = event.parent_tool_use_id ?? null;
    let tagged = parent ? { parent_tool_use_id: parent } : {};

    if (event.type === 'assistant' && Array.isArray(event.message?.content)) {
      let normalized = [];
      let observed = modelEvent(event.message.model, parent);
      if (observed) normalized.push(observed);
      for (let block of event.message.content) {
        if (block?.type === 'text' && block.text?.trim()) {
          normalized.push({
            type: 'message',
            role: 'assistant',
            content: block.text,
            ...tagged,
          });
        } else if (block?.type === 'tool_use') {
          let name = block.name ?? 'unknown';
          if (block.id) toolNames.set(block.id, name);
          normalized.push({
            type: 'tool_use',
            id: block.id ?? null,
            name,
            parameters: block.input ?? {},
            ...tagged,
          });
        }
      }
      return normalized;
    }

    if (event.type === 'user') {
      return toolResultBlocks(event).map(({ block, permission }) => {
        let output = toolResultText(block);
        let refused = permission?.decision === 'reject' || permission?.decision === 'deny';
        return {
          type: 'tool_result',
          tool_use_id: block.tool_use_id ?? null,
          name: toolNames.get(block.tool_use_id) ?? null,
          status: block.is_error || refused ? 'error' : 'success',
          output: output.length > TOOL_OUTPUT_LIMIT ? `${output.slice(0, TOOL_OUTPUT_LIMIT)}...` : output,
          outputChars: output.length,
          ...(permission ? { permission } : {}),
          ...tagged,
        };
      });
    }

    if (event.type === 'system') {
      if (event.subtype === 'init') {
        let observed = modelEvent(event.model, null);
        return [runInitEvent(event), ...(observed ? [observed] : [])];
      }
      if (event.subtype === 'task_started' || event.subtype === 'task_notification') {
        let usage = event.usage ?? null;
        return [{
          type: 'subagent',
          status: event.subtype === 'task_started' ? 'started' : shortText(event.status, 40) ?? 'reported',
          task_id: event.task_id ?? null,
          tool_use_id: event.tool_use_id ?? null,
          subagent_type: shortText(event.subagent_type, 80),
          description: shortText(event.description),
          ...(usage ? {
            usage: {
              totalTokens: count(usage.total_tokens),
              toolUses: count(usage.tool_uses),
              durationMs: count(usage.duration_ms),
            },
          } : {}),
        }];
      }
      if (event.subtype === 'compact_boundary') {
        return [{
          type: 'compaction',
          trigger: shortText(event.compact_metadata?.trigger, 40),
          preTokens: count(event.compact_metadata?.pre_tokens),
        }];
      }
      if (event.subtype === 'api_retry') {
        return [{
          type: 'api_retry',
          attempt: count(event.attempt),
          maxRetries: count(event.max_retries),
          retryDelayMs: count(event.retry_delay_ms),
          errorStatus: count(event.error_status),
          error: shortText(event.error, 80),
        }];
      }
      return [];
    }

    if (event.type === 'rate_limit_event') {
      // Reported on every turn; forwarded only when the status or its window changes.
      let info = event.rate_limit_info ?? {};
      let status = shortText(info.status, 40);
      let window = shortText(info.rateLimitType, 40);
      let state = `${status}|${window}`;
      if (!status || state === rateLimitState) return [];
      rateLimitState = state;
      return [{
        type: 'rate_limit',
        status,
        rateLimitType: window,
        resetsAt: count(info.resetsAt),
        overageStatus: shortText(info.overageStatus, 40),
        usingOverage: info.isUsingOverage === true,
      }];
    }

    if (event.type === 'error') {
      let message = event.error?.message ?? event.message ?? JSON.stringify(event.error ?? event);
      return [{
        type: 'error',
        message,
        error: message,
      }];
    }

    return [];
  }

  return {
    normalize,
  };
}

/**
 * The run's tool calls with their ids.
 *
 * @param {object[]} events
 * @returns {{id: string|null, name: string, args: object}[]}
 */
export function extractToolCalls(events) {
  return events
    .filter(event => event?.type === 'assistant' && Array.isArray(event.message?.content))
    .flatMap(event => event.message.content)
    .filter(block => block?.type === 'tool_use')
    .map(block => ({
      id: block.id ?? null,
      name: block.name ?? 'unknown',
      args: block.input ?? {},
    }));
}

/**
 * The run's tool results, matched to their calls by `tool_use_id`.
 *
 * @param {object[]} events
 * @returns {{id: string|null, name: string, status: 'success'|'error', output: string}[]}
 */
export function extractToolResults(events) {
  let callNames = new Map(extractToolCalls(events).map(call => [call.id, call.name]));
  return events.flatMap(event => toolResultBlocks(event).map(({ block, permission }) => ({
    id: block.tool_use_id ?? null,
    name: callNames.get(block.tool_use_id) ?? 'tool',
    status: block.is_error || permission?.decision === 'reject' || permission?.decision === 'deny' ? 'error' : 'success',
    output: toolResultText(block).substring(0, 500),
  })));
}

/**
 * The task event of a run the live model check stopped (model-watch.js), on every launch path.
 *
 * @param {import('./model-watch.js').RunStop} stop
 * @param {{model?: string|null, tier?: string|null}|null} route
 */
export function routeViolationEvent(stop, route) {
  return {
    type: 'route_violation',
    reason: stop.reason,
    message: stop.message,
    failed: true,
    stopped: true,
    requested: route?.model ?? null,
    actual: stop.model ? [stop.model] : [],
    source: 'model_watch',
  };
}

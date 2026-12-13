/**
 * Run outcome and token accounting from a Claude Code `stream-json` event list.
 *
 * Claude Code ends each query with a `result` event. A run whose agent starts background sub-agents
 * has several queries: the first ends with an interim line while the sub-agents work, and later
 * queries continue on their completion notices. The run's answer is therefore the LAST result.
 *
 * Usage facts Claude Code reports (verified with Claude Code 2.1):
 * - `result.usage` covers the main thread of that query only; summed over all results it is the
 *   run's main-thread usage, also for a resumed session.
 * - `result.modelUsage` and `result.total_cost_usd` are session totals per model, including
 *   sub-agents and helper calls; on `--resume` they include the earlier runs of the session.
 * - A sub-agent reports its own total in `system/task_notification.usage.total_tokens` (background)
 *   or in the Agent tool result `tool_use_result.totalTokens` (foreground).
 *
 * So a new session takes the exact per-model session totals; a resumed session sums the main
 * thread and the sub-agent reports, and leaves the per-model split and the cost unknown (null).
 *
 * @module agent-pool/runner/claude-usage
 */

/**
 * @typedef {object} TokenBreakdown
 * @property {number} input
 * @property {number} output
 * @property {number} cacheRead
 * @property {number} cacheWrite
 * @property {number} total
 */

/**
 * @param {unknown} value
 * @returns {number}
 */
function count(value) {
  let number = Number(value);
  return Number.isFinite(number) && number > 0 ? Math.floor(number) : 0;
}

/**
 * @param {number} input
 * @param {number} output
 * @param {number} cacheRead
 * @param {number} cacheWrite
 * @returns {TokenBreakdown}
 */
function breakdown(input, output, cacheRead, cacheWrite) {
  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    total: input + output + cacheRead + cacheWrite,
  };
}

/**
 * @param {object} [usage] a `result.usage` object
 * @returns {TokenBreakdown}
 */
function fromResultUsage(usage = {}) {
  return breakdown(
    count(usage.input_tokens),
    count(usage.output_tokens),
    count(usage.cache_read_input_tokens),
    count(usage.cache_creation_input_tokens),
  );
}

/**
 * @param {object} [usage] one model entry of `result.modelUsage`
 * @returns {TokenBreakdown}
 */
function fromModelUsage(usage = {}) {
  return breakdown(
    count(usage.inputTokens),
    count(usage.outputTokens),
    count(usage.cacheReadInputTokens),
    count(usage.cacheCreationInputTokens),
  );
}

/**
 * @param {TokenBreakdown[]} items
 * @returns {TokenBreakdown}
 */
function sum(items) {
  return breakdown(
    items.reduce((total, item) => total + item.input, 0),
    items.reduce((total, item) => total + item.output, 0),
    items.reduce((total, item) => total + item.cacheRead, 0),
    items.reduce((total, item) => total + item.cacheWrite, 0),
  );
}

/**
 * @param {object[]} events
 * @returns {object[]}
 */
function resultEvents(events) {
  return events.filter(event => event?.type === 'result');
}

/**
 * The run's final answer: the last result event that carries text, else the assistant text.
 *
 * @param {object[]} events
 * @returns {string}
 */
export function extractClaudeResponseText(events) {
  let last = resultEvents(events).findLast(event => typeof event.result === 'string' && event.result);
  if (last) return last.result;
  return events
    .filter(event => event?.type === 'assistant' && event.message?.content)
    .flatMap(event => event.message.content)
    .filter(block => block.type === 'text' && block.text)
    .map(block => block.text)
    .join('\n');
}

/**
 * Sub-agent totals reported in the stream, keyed by sub-agent id; a repeated report of the same
 * sub-agent (it was continued) replaces the earlier one.
 *
 * @param {object[]} events
 * @returns {Map<string, number>}
 */
function subagentReports(events) {
  let reports = new Map();
  for (let event of events) {
    if (event?.type === 'system' && event.subtype === 'task_notification' && event.usage) {
      let id = event.task_id ?? event.tool_use_id;
      if (id) reports.set(id, count(event.usage.total_tokens));
      continue;
    }
    let toolResult = event?.type === 'user' ? event.tool_use_result : null;
    if (toolResult && typeof toolResult === 'object' && !toolResult.isAsync && toolResult.totalTokens !== undefined) {
      let id = toolResult.agentId ?? event.message?.content?.find?.(block => block?.tool_use_id)?.tool_use_id;
      if (id) reports.set(id, count(toolResult.totalTokens));
    }
  }
  return reports;
}

/**
 * Run statistics in the pool's common `stats` shape (`tokens.total` and `cost` are what the task
 * records read), or null when the run reported no result at all (usage unknown, not zero).
 *
 * @param {object[]} events
 * @param {{ resumed?: boolean }} [options] resumed: the run continued an existing session
 * @returns {object|null}
 */
export function extractClaudeStats(events, { resumed = false } = {}) {
  let results = resultEvents(events);
  if (results.length === 0) return null;
  let last = results.at(-1);
  let main = sum(results.map(result => fromResultUsage(result.usage)));
  let reports = subagentReports(events);
  let reportedSubagentTokens = [...reports.values()].reduce((total, tokens) => total + tokens, 0);
  let modelEntries = Object.entries(last.modelUsage ?? {});

  let tokens;
  let subagentTokens;
  let models = null;
  let cost = null;
  if (!resumed && modelEntries.length > 0) {
    models = Object.fromEntries(modelEntries.map(([model, usage]) => [model, {
      ...fromModelUsage(usage),
      costUsd: Number.isFinite(Number(usage.costUSD)) ? Number(usage.costUSD) : null,
    }]));
    tokens = sum(Object.values(models));
    subagentTokens = Math.max(0, tokens.total - main.total);
  } else {
    subagentTokens = reportedSubagentTokens;
    tokens = {
      ...main,
      total: main.total + subagentTokens,
    };
  }

  if (!resumed) cost = last.total_cost_usd ?? last.cost_usd ?? null;

  return {
    tokens,
    main,
    subagents: {
      count: reports.size,
      tokens: subagentTokens,
    },
    models,
    scope: resumed ? 'resumed_session' : 'new_session',
    cost,
    costUsd: cost,
    durationMs: last.duration_ms ?? null,
    turns: results.reduce((total, result) => total + count(result.num_turns), 0) || null,
    results: results.length,
    usage: last.usage ?? null,
  };
}

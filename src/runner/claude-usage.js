/**
 * Run outcome and token accounting from a Claude Code `stream-json` event list.
 *
 * Claude Code ends each query with a `result` event. A run whose agent starts background work (a
 * sub-agent or a shell command) has several queries: later ones continue on its completion notice.
 * Either side can hold the report: the first query may end with an interim line, or it may end with
 * the report and the notice add one closing remark. The run's answer is therefore the text of EVERY
 * result, in order (run-answer.js). The event list holds one run, so earlier runs of a resumed
 * session are never part of it.
 *
 * Usage facts Claude Code reports (verified with Claude Code 2.1):
 * - `result.usage` covers the main thread of that query only; summed over all results it is the
 *   run's main-thread usage, also for a resumed session.
 * - `result.modelUsage` and `result.total_cost_usd` are session totals per model, including
 *   sub-agents and helper calls; on `--resume` they include the earlier runs of the session.
 * - A sub-agent reports its own total in `system/task_notification.usage.total_tokens` (background)
 *   or in the Agent tool result `tool_use_result.totalTokens` (foreground).
 * - Every assistant message carries the usage of its own model call, so the last one of the main thread
 *   gives the size of the session's context.
 *
 * - The non-main usage of a run is its sub-agents (their reports) plus Claude Code's helper calls on the
 *   small-fast model, which no sub-agent report covers; the helper share is the remainder.
 *
 * So a new session takes the exact per-model session totals. A resumed session takes its own share as
 * the difference between its session totals and the totals stored after the session's previous run
 * (claude-session-usage.js; verified with Claude Code 2.1.341: `modelUsage` and `total_cost_usd`
 * accumulate over the resumed runs, also when another session ran in the same directory in between).
 * Without that snapshot it sums the main thread and the sub-agent reports and leaves the per-model
 * split, the helper share and the cost unknown (null).
 *
 * @module agent-pool/runner/claude-usage
 */

import { isReportedModel } from './claude-stream-events.js';
import { joinAnswerTurns } from './run-answer.js';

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
 * The run's final answer: the texts of its result events in order, else the main thread's assistant text
 * (a native sub-agent's text is its report to the main thread, not the answer).
 *
 * @param {object[]} events
 * @returns {string}
 */
export function extractClaudeResponseText(events) {
  let answers = resultEvents(events)
    .map(event => event.result)
    .filter(text => typeof text === 'string' && text.trim());
  if (answers.length) return joinAnswerTurns(answers);
  return events
    .filter(event => event?.type === 'assistant' && event.message?.content && !event.parent_tool_use_id)
    .flatMap(event => event.message.content)
    .filter(block => block.type === 'text' && block.text)
    .map(block => block.text)
    .join('\n');
}

/**
 * Sub-agent totals reported in the stream, keyed by sub-agent id, with the Agent call that started it;
 * a repeated report of the same sub-agent (it was continued) replaces the earlier total.
 *
 * @param {object[]} events
 * @returns {Map<string, {tokens: number, toolUseId: string|null}>}
 */
function subagentReports(events) {
  let reports = new Map();
  let report = (id, tokens, toolUseId) => reports.set(id, {
    tokens,
    toolUseId: toolUseId ?? reports.get(id)?.toolUseId ?? null,
  });
  for (let event of events) {
    if (event?.type === 'system' && event.subtype === 'task_notification' && event.usage) {
      let id = event.task_id ?? event.tool_use_id;
      if (id) report(id, count(event.usage.total_tokens), event.tool_use_id);
      continue;
    }
    let toolResult = event?.type === 'user' ? event.tool_use_result : null;
    if (toolResult && typeof toolResult === 'object' && !toolResult.isAsync && toolResult.totalTokens !== undefined) {
      let toolUseId = event.message?.content?.find?.(block => block?.tool_use_id)?.tool_use_id ?? null;
      let id = toolResult.agentId ?? toolUseId;
      if (id) report(id, count(toolResult.totalTokens), toolUseId);
    }
  }
  return reports;
}

const SUBAGENT_ITEMS_KEPT = 20;
const DESCRIPTION_CHARS = 120;

/**
 * The reported sub-agents as execution tree nodes: id, agent type and task description of the Agent
 * call that started each, and its tokens (at most SUBAGENT_ITEMS_KEPT).
 *
 * @param {object[]} events
 * @param {Map<string, {tokens: number, toolUseId: string|null}>} reports
 * @returns {Array<{id: string, type: string|null, description: string|null, tokens: number}>}
 */
function subagentItems(events, reports) {
  let calls = new Map();
  for (let event of events) {
    if (event?.type !== 'assistant') continue;
    for (let block of event.message?.content ?? []) {
      if (block?.type === 'tool_use' && (block.name === 'Agent' || block.name === 'Task')) calls.set(block.id, block.input ?? {});
    }
  }
  return [...reports].slice(0, SUBAGENT_ITEMS_KEPT).map(([id, report]) => {
    let input = calls.get(report.toolUseId) ?? {};
    return {
      id,
      type: typeof input.subagent_type === 'string' ? input.subagent_type : null,
      description: typeof input.description === 'string' ? input.description.slice(0, DESCRIPTION_CHARS) : null,
      tokens: report.tokens,
    };
  });
}

/**
 * @typedef {TokenBreakdown & {costUsd: number|null}} ModelUsage
 *
 * The cumulative totals of a Claude Code session after a run: usage per model and cost.
 * @typedef {object} SessionTotals
 * @property {Record<string, ModelUsage>} models
 * @property {number|null} costUsd
 */

/**
 * @param {unknown} value
 * @returns {number|null}
 */
function usd(value) {
  if (value === null || value === undefined || value === '') return null;
  let number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : null;
}

/**
 * The session totals a result event reports, or null when it reports no per-model usage.
 *
 * @param {object} result
 * @returns {SessionTotals|null}
 */
function sessionTotalsOf(result) {
  let entries = Object.entries(result.modelUsage ?? {});
  if (entries.length === 0) return null;
  return {
    models: Object.fromEntries(entries.map(([model, usage]) => [model, {
      ...fromModelUsage(usage),
      costUsd: usd(usage.costUSD),
    }])),
    costUsd: usd(result.total_cost_usd ?? result.cost_usd),
  };
}

/**
 * One run's share of a session: the current totals minus the totals after the previous run. Null when
 * they do not fit together (a model shrank or disappeared), so the share stays unknown.
 *
 * @param {SessionTotals} current
 * @param {SessionTotals} previous
 * @returns {SessionTotals|null}
 */
function sessionShare(current, previous) {
  let models = {};
  for (let model of new Set([...Object.keys(current.models), ...Object.keys(previous.models ?? {})])) {
    let now = current.models[model];
    let before = previous.models?.[model] ?? breakdown(0, 0, 0, 0);
    if (!now) return null;
    let delta = breakdown(
      now.input - before.input,
      now.output - before.output,
      now.cacheRead - before.cacheRead,
      now.cacheWrite - before.cacheWrite,
    );
    if ([delta.input, delta.output, delta.cacheRead, delta.cacheWrite].some(value => value < 0)) return null;
    let costUsd = now.costUsd !== null && (before.costUsd ?? 0) !== null
      ? now.costUsd - (before.costUsd ?? 0)
      : null;
    if (delta.total > 0 || (costUsd ?? 0) > 0) models[model] = { ...delta, costUsd };
  }
  let costUsd = current.costUsd !== null && previous.costUsd !== null && previous.costUsd !== undefined
    ? current.costUsd - previous.costUsd
    : null;
  if (costUsd !== null && costUsd < 0) return null;
  return {
    models,
    costUsd,
  };
}

/**
 * The size of the session's context after the run: the prompt and the answer of the main thread's last model
 * call, and its size after the first call. A sub-agent has its own context. Null when no call reported usage
 * (unknown, not zero).
 *
 * @param {object[]} events
 * @returns {{first: number|null, last: number|null}}
 */
function sessionContextTokens(events) {
  let sizes = events.filter(event => event?.type === 'assistant' && !event.parent_tool_use_id)
    .map(event => fromResultUsage(event.message?.usage ?? {}).total)
    .filter(total => total > 0);
  return {
    first: sizes.at(0) ?? null,
    last: sizes.at(-1) ?? null,
  };
}

/**
 * The context window Claude Code reports for the model of the main thread, under the names a route can use
 * for it: the requested and the served one. Null when it reports none for that model (unknown, not guessed).
 *
 * @param {object[]} events
 * @param {string|null} requestedModel
 * @returns {{provider: string, models: string[], tokens: number, maxOutputTokens: number|null}|null}
 */
function mainContextWindow(events, requestedModel) {
  let usage = resultEvents(events).at(-1)?.modelUsage ?? {};
  let exact = events.find(event => event?.type === 'system' && event.subtype === 'init')?.model;
  let named = exact
    ?? events.findLast(event => event?.type === 'assistant' && !event.parent_tool_use_id && isReportedModel(event.message?.model))?.message.model;
  if (!named) return null;
  // Claude Code marks a larger window with a suffix. The init event names it, the answering model does not.
  let baseName = model => model.replace(/\[.*\]$/, '');
  let variants = Object.keys(usage).filter(model => (exact ? model === exact : baseName(model) === baseName(named)));
  if (variants.length !== 1) return null;
  let [served] = variants;
  let tokens = count(usage[served]?.contextWindow);
  if (!tokens) return null;
  return {
    provider: 'claude',
    models: [...new Set([requestedModel, served].filter(Boolean))],
    tokens,
    maxOutputTokens: count(usage[served].maxOutputTokens) || null,
  };
}

/**
 * Run statistics in the pool's common `stats` shape (`tokens.total` and `cost` are what the task
 * records read), or null when the run reported no result at all (usage unknown, not zero).
 *
 * `tokens` is the run's own usage: main thread, sub-agents and helper calls. `subagents.tokens` and
 * `helper.tokens` are shares of it, never added on top. `sessionTotals` is what the next resumed run of
 * the session needs as `previousSession`.
 *
 * @param {object[]} events
 * @param {{ resumed?: boolean, previousSession?: SessionTotals|null, requestedModel?: string|null }} [options]
 *   resumed: the run continued an existing session; previousSession: that session's totals after its previous
 *   run; requestedModel: the model name the run was started with
 * @returns {object|null}
 */
export function extractClaudeStats(events, { resumed = false, previousSession = null, requestedModel = null } = {}) {
  let results = resultEvents(events);
  if (results.length === 0) return null;
  let last = results.at(-1);
  let main = sum(results.map(result => fromResultUsage(result.usage)));
  let reports = subagentReports(events);
  let reportedSubagentTokens = [...reports.values()].reduce((total, report) => total + report.tokens, 0);
  let totals = sessionTotalsOf(last);

  let share = null;
  if (!resumed) share = totals;
  else if (totals && previousSession) share = sessionShare(totals, previousSession);
  let shareTokens = share ? sum(Object.values(share.models)) : null;
  if (shareTokens && shareTokens.total < main.total) share = null;

  let tokens;
  let subagentTokens = reportedSubagentTokens;
  let helperTokens = null;
  if (share) {
    tokens = shareTokens;
    let nonMain = tokens.total - main.total;
    subagentTokens = Math.min(reportedSubagentTokens, nonMain);
    helperTokens = nonMain - subagentTokens;
  } else {
    tokens = {
      ...main,
      total: main.total + reportedSubagentTokens,
    };
  }
  let context = sessionContextTokens(events);
  let cost = resumed
    ? share?.costUsd ?? null
    : usd(last.total_cost_usd ?? last.cost_usd);

  return {
    tokens,
    main,
    subagents: {
      count: reports.size,
      tokens: subagentTokens,
    },
    helper: {
      tokens: helperTokens,
    },
    subagentItems: subagentItems(events, reports),
    models: share ? share.models : null,
    scope: resumed ? 'resumed_session' : 'new_session',
    cost,
    costUsd: cost,
    contextTokens: context.last,
    // The size a new session begins with: instructions, tools and the first prompt.
    contextStartTokens: resumed ? null : context.first,
    contextWindow: mainContextWindow(events, requestedModel),
    sessionTotals: totals,
    durationMs: last.duration_ms ?? null,
    turns: results.reduce((total, result) => total + count(result.num_turns), 0) || null,
    results: results.length,
    usage: last.usage ?? null,
  };
}

import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

import { findCodexSessionFile } from './codex-effective-effort.js';
import { PORTAL_EXECUTION_MODE_PREAMBLE } from './team-instructions.js';

const MEMORY_BLOCK = /^\[TEAM MEMORY [^\n]+\]\n[\s\S]*?^\[\/TEAM MEMORY\]$/gm;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TURN_RECORD = /task_started|task_complete|token_usage_record|token_count|compacted|AGENT PORTAL EXECUTION MODE/;

/**
 * @param {string|null} threadId
 * @param {string} [home]
 * @returns {object[]} local records needed to resume or account for a turn
 */
export function readTurnRecords(threadId, home = process.env.CODEX_HOME || join(homedir(), '.codex')) {
  if (!threadId || !SESSION_ID.test(threadId)) return [];
  let file = findCodexSessionFile(threadId, home);
  if (!file) return [];
  try {
    let records = [];
    for (let line of readFileSync(file, 'utf8').split('\n')) {
      if (!TURN_RECORD.test(line) && !line.includes('blocked by PreToolUse hook')
        && !line.includes('exec_command failed: CreateProcess { message: ')
        && !line.includes('apply_patch verification failed: Failed to find expected lines in ')) continue;
      records.push(JSON.parse(line));
    }
    return records;
  } catch (error) {
    if (error.code !== 'ENOENT') console.warn('[codex] Session evidence unavailable:', error.code ?? error.name);
    return [];
  }
}

// A resumed thread can span logins. Only a plan reported during this invocation is evidence.
const ACCOUNT_PLANS = new Set([
  'free', 'go', 'plus', 'pro', 'prolite', 'team', 'business', 'enterprise', 'edu',
]);

/**
 * Classify the login observed in one turn. This does not identify the amount charged.
 * @param {object[]} records
 * @param {number} startedAt
 * @returns {'subscription'|'api'|'unknown'}
 */
export function codexBilling(records, startedAt) {
  let active = false;
  let mode;
  for (let { type, timestamp, payload } of records) {
    if (type !== 'event_msg') continue;
    let time = Date.parse(timestamp);
    if (!Number.isFinite(time) || time < startedAt) continue;
    if (payload?.type === 'task_started') {
      if (active) return 'unknown';
      active = true;
    }
    if (!active || payload?.type !== 'token_count') continue;
    let plan = payload.rate_limits?.plan_type;
    if (!plan) continue;
    let observed = ACCOUNT_PLANS.has(plan) ? 'subscription' : 'unknown';
    if (plan === 'api' || plan === 'api_key') observed = 'api';
    if (mode && mode !== observed) return 'unknown';
    mode = observed;
  }
  return mode ?? 'unknown';
}

function instructionPrefix(text) {
  let end = text.indexOf('\n\nTask:\n');
  return text.startsWith(PORTAL_EXECUTION_MODE_PREAMBLE) && end > 0 ? text.slice(0, end) : '';
}

export function resumePrompt(prompt, records) {
  let prefix = instructionPrefix(prompt);
  if (!prefix) return prompt;
  let active = new Map();
  for (let { type, payload } of records) {
    if (type === 'compacted') active.clear();
    if (type !== 'response_item' || payload?.role !== 'user') continue;
    let prior = instructionPrefix(payload.content?.[0]?.text ?? '');
    for (let [block] of prior.matchAll(MEMORY_BLOCK)) {
      active.set(block.split(' rev ')[0], block);
    }
  }
  let compact = prefix.replace(MEMORY_BLOCK, block => {
    if (active.get(block.split(' rev ')[0]) !== block) return block;
    return block.split('\n')[0].replace('[TEAM MEMORY ', '[REUSE ') + ' (unchanged, use the earlier instructions in this session)';
  });
  return compact + prompt.slice(prefix.length);
}

export function responseTokens(records, startedAt) {
  let turns = new Set();
  let responses = new Set();
  let tokens = { input: 0, cachedInput: 0, output: 0, reasoning: 0, total: 0 };
  for (let { type, timestamp, payload } of records) {
    if (type === 'event_msg' && payload?.type === 'task_started' && Date.parse(timestamp) >= startedAt) {
      turns.add(payload.turn_id);
    }
    if (type !== 'token_usage_record' || !turns.has(payload.turn_id)) continue;
    let { response_id: id, usage } = payload;
    if (!id) return null;
    if (responses.has(id)) continue;
    if (!Number.isFinite(usage?.input_tokens) || !Number.isFinite(usage.output_tokens)) return null;
    responses.add(id);
    tokens.input += usage.input_tokens;
    tokens.cachedInput += usage.cached_input_tokens ?? 0;
    tokens.output += usage.output_tokens;
    tokens.reasoning += usage.reasoning_output_tokens ?? 0;
  }
  tokens.total = tokens.input + tokens.output;
  return turns.size === 1 && responses.size ? tokens : null;
}

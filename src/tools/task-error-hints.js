/**
 * Retry hints for failed tasks and coaching hints shown while a task runs.
 *
 * @module agent-pool/tools/task-error-hints
 */

import { isOutOfCredits, isRateLimitDiagnostic } from '../runner/process-manager.js';

/**
 * Classify error text and return a retry hint for the calling agent.
 * @param {string} errorText
 * @param {string|null} [provider] CLI used by the failed attempt
 * @param {object} [run]
 * @param {boolean} [run.hasNextProfile] whether the resource group has a profile that was not tried
 * @param {import('../runner/process-manager.js').ProviderLimitReport} [run.providerLimit] the limit the run ended on: it comes before the text
 * @returns {string} Retry instruction
 */
export function classifyError(errorText, provider = null, { hasNextProfile = false, providerLimit } = {}) {
  let lower = errorText.toLowerCase();

  if (providerLimit ? providerLimit.kind === 'credits' : isOutOfCredits(errorText)) {
    return hasNextProfile
      ? 'The provider account has no credits left, and this run was not moved to the next profile of its resource group by itself. Check what it did, then continue with that profile.'
      : 'The provider account has no credits left and no profile of the resource group could take the work. A person must add credits or choose another provider; waiting does not help.';
  }
  if (providerLimit || isRateLimitDiagnostic(errorText)) {
    let end = providerLimit?.until ? ` The provider is held back until ${new Date(providerLimit.until).toISOString()}.` : '';
    return `🔄 **Rate limited.**${end} Check the provider reset time and task status before retrying.`;
  }
  if (lower.includes('bootstrap stalled') || lower.includes('no substantive jsonl event')) {
    return '🔄 **Bootstrap stalled.** Retry the task; if it repeats, inspect Codex CLI auth, stale session state, and the runner stderr.';
  }
  if (lower.includes('network') || lower.includes('econnrefused') || lower.includes('econnreset') || lower.includes('etimedout') || lower.includes('fetch failed') || lower.includes('socket hang up')) {
    return '🔄 **Network error.** Check connectivity and retry the task. This is usually transient.';
  }
  if (/\b401\b|unauthenticated|not authenticated/.test(lower)) {
    if (provider === 'codex') {
      return 'Check `codex login status` in the task profile. If signed out, run `codex login`.';
    }
    if (provider === 'antigravity') return 'Run `agy` in the task profile to sign in, then retry.';
    return 'Check authentication for the selected provider in the task profile before retrying.';
  }
  if (/\b403\b|permission denied/.test(lower)) {
    return 'Check the task permissions and access to the requested resource before retrying.';
  }
  if (lower.includes('enomem') || lower.includes('out of memory') || lower.includes('heap')) {
    return '💾 **Out of memory.** Too many parallel workers. Cancel some tasks with `cancel_task`, then retry.';
  }
  if (lower.includes('spawn') || lower.includes('enoent')) {
    return 'Check the selected provider CLI and its PATH in the task profile.';
  }
  return '🔄 **Unexpected error.** You can retry the task with `delegate_task`. If the error persists, try a simpler prompt or check `npx agent-pool-mcp --check`.';
}

// Coaching hints — nudge the agent to think about delegation
export const COACHING_HINTS = [
  'Think: what else can you do in parallel while this task runs? Delegate another task or work on something independent.',
  'This worker is busy — don\'t wait idle. Check your plan: is there another step you can start now?',
  'Pro tip: batch your delegation. Send 2-3 tasks at once, then collect results when all are done.',
  'Instead of polling, make progress on your main task. Come back to check results after a few steps.',
  'While the worker handles this, consider: is there a subtask you can delegate to another worker?',
  'Your time is valuable. Use delegate_task_readonly with resource_group: "review" to validate your next architectural decision while this runs.',
  'Polling too often wastes tokens. Do meaningful work first, then check results.',
  'Is there a code review, analysis, or research task you can delegate right now?',
];

/**
 * Retry hints for failed tasks and coaching hints shown while a task runs.
 *
 * @module agent-pool/tools/task-error-hints
 */

// ─── Error classification for retry hints ───────────────────

/**
 * Classify error text and return a retry hint for the calling agent.
 * @param {string} errorText
 * @returns {string} Retry instruction
 */
export function classifyError(errorText) {
  const lower = errorText.toLowerCase();

  if (lower.includes('bootstrap stalled') || lower.includes('no substantive jsonl event')) {
    return '🔄 **Bootstrap stalled.** Retry the task; if it repeats, inspect Codex CLI auth, stale session state, and the runner stderr.';
  }
  if (lower.includes('429') || lower.includes('too many requests') || lower.includes('rate limit') ||
      lower.includes('quota') || lower.includes('resource_exhausted') || lower.includes('resource exhausted')) {
    return '🔄 **Rate limited.** Wait 30-60 seconds, then retry the same task with `delegate_task`.';
  }
  if (lower.includes('network') || lower.includes('econnrefused') || lower.includes('econnreset') || lower.includes('etimedout') || lower.includes('fetch failed') || lower.includes('socket hang up')) {
    return '🔄 **Network error.** Check connectivity and retry the task. This is usually transient.';
  }
  if (lower.includes('401') || lower.includes('403') || lower.includes('unauthenticated') || lower.includes('permission denied') || lower.includes('not authenticated')) {
    return '🔑 **Authentication error.** Run `agy` in terminal to re-authenticate, then retry.';
  }
  if (lower.includes('enomem') || lower.includes('out of memory') || lower.includes('heap')) {
    return '💾 **Out of memory.** Too many parallel workers. Cancel some tasks with `cancel_task`, then retry.';
  }
  if (lower.includes('spawn') || lower.includes('enoent')) {
    return '⚙️ **Antigravity CLI not found.** Install: `curl -fsSL https://antigravity.google/cli/install.sh | bash`';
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

/**
 * Run guard of the Codex runs: the PreToolUse hook of claude-run-guard.js, installed for one `codex exec`
 * invocation through Codex's hook configuration (`hooks.PreToolUse`). The decisions are the same rules,
 * applied to the tool names Codex reports (Bash, apply_patch); Codex runs its hooks only once the
 * invocation trusts them, so the Agent Pool command is passed with the trust bypass flag.
 *
 * @module agent-pool/runner/codex-run-guard
 */

import { accessEnv } from './agent-access.js';
import { ALL_TOOLS_MATCHER, hookMatchers, RUN_GUARD_ENV, runGuardHookCommand } from './claude-run-guard.js';

const CODEX_EDIT_TOOL = 'apply_patch';

/**
 * Environment and CLI arguments that apply a guard to one `codex exec` run.
 *
 * @param {import('./claude-run-guard.js').RunGuard} guard
 * @param {object} [options]
 * @param {string} [options.hookCommand]
 * @returns {{env: Record<string, string|undefined>, args: string[]}}
 */
export function codexRunControls(guard, { hookCommand = runGuardHookCommand() } = {}) {
  let matchers = hookMatchers(guard);
  let editing = guard.orchestrateOnly || guard.readOnly ? [CODEX_EDIT_TOOL] : [];
  // The all-tools matcher already covers the edit tool; joined with other names it is not a valid pattern.
  let matcher = matchers.includes(ALL_TOOLS_MATCHER) ? ALL_TOOLS_MATCHER : [...new Set([...matchers, ...editing])].join('|');
  let hook = `[{ matcher = ${JSON.stringify(matcher)}, hooks = [{ type = "command", command = ${JSON.stringify(hookCommand)} }] }]`;
  return {
    env: {
      ...accessEnv(guard.access, null),
      [RUN_GUARD_ENV]: JSON.stringify({ ...guard, slotDir: null, controlFile: null }),
    },
    args: ['-c', `hooks.PreToolUse=${hook}`, '--dangerously-bypass-hook-trust'],
  };
}

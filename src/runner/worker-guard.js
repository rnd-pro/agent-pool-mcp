/**
 * Git history guard of workflow workers. Claude Code, Codex and Antigravity runs carry a pre-tool hook
 * that refuses shell git history writes (claude-run-guard.js, codex-run-guard.js, antigravity-run-guard.js).
 * OpenCode uses process-local permissions. A sandbox alone cannot prevent Git history writes inside a
 * writable checkout. Runners without that protection cannot execute a workflow card, and cannot take a
 * read-only, audit or orchestrate-only run: they apply neither the run guard nor the approval mode.
 *
 * @module agent-pool/runner/worker-guard
 */

import { isModellessProvider } from './model-routing.js';
import { SHARED_COPY_PROVIDERS } from './shared-copy-guard.js';

export const HOOK_GUARDED_PROVIDERS = Object.freeze(['claude', 'codex', 'opencode', 'antigravity']);

/**
 * @param {string[]} providers providers the launch may run on (the route and its fallbacks)
 * @param {{stage: string|null, workItemId: string|null, restricted?: boolean, sharedCopy?: boolean}} run `restricted`: it may not write;
 *   `sharedCopy`: other cards work in its checkout
 * @returns {{kind: 'routing', reason: string, message: string, provider: string, stage: string}|null}
 */
export function unguardedWorkerRefusal(providers, { stage, workItemId, restricted = false, sharedCopy = false }) {
  let unhooked = sharedCopy && providers.find(name => !SHARED_COPY_PROVIDERS.includes(name) && !isModellessProvider(name));
  if (unhooked) {
    return {
      kind: 'routing',
      reason: 'unguarded_shared_copy',
      message: `The ${unhooked} runner has no hook that checks each edit and Git command, so it cannot work in a copy that several cards share. `
        + 'Route the run to a Claude Code, Codex or Antigravity provider.',
      provider: unhooked,
      stage,
    };
  }
  if (!restricted && (stage !== 'execute' || !workItemId)) return null;
  let provider = providers.find(name => !HOOK_GUARDED_PROVIDERS.includes(name) && !isModellessProvider(name));
  if (!provider) return null;
  return {
    kind: 'routing',
    reason: 'unguarded_worker',
    message: `Agent Pool installs no pre-tool hook for the ${provider} runner, so it cannot run ${restricted ? 'a read-only or orchestrate-only turn: it could change files' : 'the execute stage of a card: it could write git history'}. `
      + 'Route the run to a Claude Code, Codex, OpenCode or Antigravity provider.',
    provider,
    stage,
  };
}

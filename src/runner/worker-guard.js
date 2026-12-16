/**
 * Git history guard of workflow workers. Claude Code and Codex runs carry a pre-tool hook that refuses shell
 * git history writes (claude-run-guard.js, codex-run-guard.js). Agent Pool installs no pre-tool hook for the
 * other runners, so a worker on them cannot be guarded: it is refused for the execute stage of a workflow
 * card, where it changes the card's checkout.
 *
 * @module agent-pool/runner/worker-guard
 */

export const HOOK_GUARDED_PROVIDERS = Object.freeze(['claude', 'codex', 'opencode', 'antigravity']);

/**
 * @param {string[]} providers providers the launch may run on (the route and its fallbacks)
 * @param {{stage: string|null, workItemId: string|null}} run
 * @returns {{kind: 'routing', reason: string, message: string, provider: string, stage: string}|null}
 */
export function unguardedWorkerRefusal(providers, { stage, workItemId }) {
  if (stage !== 'execute' || !workItemId) return null;
  let provider = providers.find(name => !HOOK_GUARDED_PROVIDERS.includes(name));
  if (!provider) return null;
  return {
    kind: 'routing',
    reason: 'unguarded_worker',
    message: `Agent Pool installs no pre-tool hook for the ${provider} runner, so it cannot run the execute stage of a card: `
      + 'it could write git history. Route the card to a Claude Code or Codex provider.',
    provider,
    stage,
  };
}

/** Workspace guidance shared by the delegation tools and the assigned agent. */
export const WORKSPACE_GUIDANCE =
  'Use existing project permissions within the assigned task and the active tool limits. '
  + 'For missing input, use an authorized project source or report the specific gap to the orchestrator. '
  + 'Respect a refusal across tools.';

/**
 * Build the final delegated-agent prompt in the required orchestration order.
 * @param {object} input
 * @returns {string}
 */
export function buildDelegatePrompt(input = {}) {
  let {
    resolvedMode,
    modeNotice,
    workspaceDirs = [],
    resolvedContextPackage,
    hasRunContext = false,
    agentContext,
    prompt,
  } = input;

  let promptParts = [`[Agent Mode: ${String(resolvedMode || '').toUpperCase()}] ${modeNotice || ''}`];
  if (workspaceDirs.length) {
    promptParts.push([
      '[Workspace Scope]', ...workspaceDirs.map(dir => '  - ' + dir), WORKSPACE_GUIDANCE,
    ].join('\n'));
  }
  if (resolvedContextPackage) promptParts.push(resolvedContextPackage);
  if (agentContext) {
    let contextPrecedence = resolvedContextPackage && !hasRunContext
      ? 'Context routing note: role instructions in this section do not override [Resolved Context Package] metadata, focus files, or context-loading policy.'
      : '';
    promptParts.push(`[Agent Context]\n${[contextPrecedence, agentContext].filter(Boolean).join('\n\n')}\n[/Agent Context]`);
  }
  promptParts.push(prompt || '');
  return promptParts.join('\n\n');
}

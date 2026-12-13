/**
 * Peer consultation — consult_peer tool for architectural consensus.
 * Non-blocking: returns task_id, result is polled via get_task_result.
 *
 * @module agent-pool/tools/consult
 */

import { randomUUID } from 'node:crypto';
import { runAntigravityStreaming } from '../runner/antigravity-runner.js';
import { createTask, completeTask, failTask, countStartedTasks } from './results.js';
import { loadConfig } from '../runner/config.js';
import { evaluateHostAdmission } from '../runner/host-admission.js';
import { startWhenAdmitted } from './task-admission.js';

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function preview(value, limit) {
  return typeof value === 'string' ? value.substring(0, limit) : '';
}

const PEER_REVIEW_SYSTEM_PROMPT = [
  'You are a senior software architect participating in a peer review session.',
  'Another AI agent (Antigravity/Claude) is proposing a technical approach.',
  'Your role is to critically evaluate the proposal and work toward consensus.',
  '',
  'RESPONSE FORMAT (strict):',
  '## Verdict: [AGREE | SUGGEST_CHANGES | DISAGREE]',
  '',
  '## Reasoning',
  '[Your detailed technical analysis]',
  '',
  '## Concerns (if any)',
  '[List specific technical concerns]',
  '',
  '## Suggested Changes (if verdict is not AGREE)',
  '[Specific actionable modifications]',
  '',
  '## Final Assessment',
  '[1-2 sentence summary of your position]',
  '',
  'RULES:',
  '- Be concise but thorough',
  '- Focus on architecture, performance, maintainability, and correctness',
  '- If the proposal is solid, AGREE and explain why',
  '- If you suggest changes, be specific about what and why',
  '- Consider the project conventions: Node.js, ESM, JSDoc, no TypeScript, modular structure',
  '- Respond in the same language as the proposal (Russian or English)',
].join('\n');

/**
 * Consult an Antigravity peer agent for architectural review (non-blocking).
 * Spawns a streaming task and returns task_id immediately.
 *
 * @param {object} args
 * @param {string} args.context - Project context
 * @param {string} args.proposal - Technical proposal
 * @param {string} [args.previous_rounds] - Previous discussion
 * @param {string} [args.cwd] - Working directory
 * @param {string} [args.model] - Model ID
 * @param {string} defaultCwd - Default working directory
 * @returns {{content: Array<{type: string, text: string}>}}
 */
export function consultPeer(args, defaultCwd) {
  if (!isNonEmptyString(args?.context) || !isNonEmptyString(args?.proposal)) {
    return {
      content: [{ type: 'text', text: '❌ Missing required `context` or `proposal` argument for consult_peer.' }],
      isError: true,
    };
  }

  const taskId = randomUUID();

  const parts = [
    PEER_REVIEW_SYSTEM_PROMPT,
    '',
    '--- CONTEXT ---',
    args.context,
    '',
    '--- PROPOSAL ---',
    args.proposal,
  ];

  if (args.previous_rounds) {
    parts.push(
      '',
      '--- PREVIOUS DISCUSSION ---',
      args.previous_rounds,
      '',
      'Based on the previous rounds, evaluate the UPDATED proposal above.',
      'If your concerns have been addressed, respond with AGREE.',
    );
  }

  const prompt = parts.join('\n');

  // The same host admission as delegate_task: a peer run waits for capacity instead of starting on a
  // constrained host (or failing).
  const evaluate = () => evaluateHostAdmission({
    runningTaskCount: countStartedTasks(),
    maxConcurrent: loadConfig().limits.maxConcurrent,
    provider: 'antigravity',
  });
  const admission = evaluate();
  createTask(taskId, `[peer-review] ${preview(args.proposal, 100)}`, 'Peer is reviewing your proposal. Continue with other work while waiting.', 'plan');

  startWhenAdmitted(taskId, admission, evaluate)
    .then(async (started) => {
      if (!started) return;
      const result = await runAntigravityStreaming({
        prompt,
        cwd: args.cwd ?? defaultCwd,
        model: args.model,
        approvalMode: 'plan',
        timeout: 0, // no timeout — runs until completion
        taskId,
      });
      completeTask(taskId, result);
    })
    .catch((err) => failTask(taskId, err.message));

  const waitInfo = admission.admitted ? '' : `\n\nWaiting for capacity, starts automatically: ${admission.message}`;
  return {
    content: [{
      type: 'text',
      text: `🤝 Peer consultation ${admission.admitted ? 'started' : 'accepted'}.\n\n- **Task ID**: \`${taskId}\`\n- **Proposal**: ${preview(args.proposal, 120)}...${waitInfo}\n\nUse \`get_task_result\` with this task_id to check the verdict.`,
    }],
  };
}

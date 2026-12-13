/**
 * Peer consultation — consult_peer tool for architectural consensus.
 * Non-blocking: returns task_id, result is polled via get_task_result. The peer runs on the route the
 * Portal resolved (`route`), or on the global `consult` stage route of the resource policy, checked
 * against the policy when accepted and again right before it starts (src/runner/execution-route.js,
 * launch-preflight.js), in plan mode, within the route's run limits. A consultation is a child of its initiator's task (`parent_task_id`): its
 * usage and cost are added to the initiator's record as a separate share (results.js recordConsultation).
 *
 * @module agent-pool/tools/consult
 */

import { randomUUID } from 'node:crypto';
import { selectStreamingRunner } from '../runner/provider-runners.js';
import { getTaskSecretStore } from '../runner/task-secret-store.js';
import { resolveExecutionRoute, routeRefusalResult } from '../runner/execution-route.js';
import { checkAttemptRoute, preflightAttempt } from '../runner/launch-preflight.js';
import { claudeRunGuard } from '../runner/claude-run-guard.js';
import { createTask, completeTask, failTask, countStartedTasks, getTask, recordConsultation } from './results.js';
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
  'Another AI agent is proposing a technical approach.',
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
 * The peer's run time in seconds: the requested time within the hard limit, else the default run time.
 *
 * @param {unknown} requested
 * @param {{timeout: number, hardTimeoutMax: number}} limits
 * @returns {number}
 */
export function consultTimeout(requested, limits) {
  let seconds = Number(requested);
  if (!Number.isFinite(seconds) || seconds <= 0) return limits.timeout;
  return Math.min(Math.floor(seconds), limits.hardTimeoutMax);
}

/**
 * Consult a peer agent for architectural review (non-blocking).
 * Spawns a streaming task and returns task_id immediately.
 *
 * @param {object} args
 * @param {string} args.context - Project context
 * @param {string} args.proposal - Technical proposal
 * @param {string} [args.previous_rounds] - Previous discussion
 * @param {string} [args.cwd] - Working directory
 * @param {string} [args.provider] - Peer provider; default: the installation default provider
 * @param {string} [args.model] - Model override; default: the routing policy model of the consult stage
 * @param {object} [args.route] - Route resolved by the Portal; checked, never re-resolved
 * @param {object} [args.model_authorization] - {approvedBy, reason} for a model above the approved tier
 * @param {number} [args.timeout] - Run time in seconds, at most the hard limit; default: the run time limit
 * @param {string} [args.parent_task_id] - The initiator's task: the consultation is its child and its cost
 *   is added to that task's record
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

  const route = resolveExecutionRoute({
    source: 'consult_peer',
    route: args.route && typeof args.route === 'object' ? { ...args.route, stage: 'consult' } : null,
    provider: args.provider,
    stage: 'consult',
    model: args.model,
    approvalMode: 'plan',
    authorization: args.model_authorization ?? null,
  });
  if (!route.ok) return routeRefusalResult(route.refusal);

  const taskId = randomUUID();
  const parentId = isNonEmptyString(args.parent_task_id) && getTask(args.parent_task_id) ? args.parent_task_id : null;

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
    provider: route.provider,
  });
  const admission = evaluate();
  const cwd = args.cwd ?? defaultCwd;
  const limits = route.routing.limits ?? { softSeconds: loadConfig().limits.timeout, hardSeconds: loadConfig().limits.hardTimeoutMax };
  const timeout = consultTimeout(args.timeout, {
    timeout: limits.softSeconds,
    hardTimeoutMax: limits.hardSeconds,
  });
  createTask(taskId, `[peer-review] ${preview(args.proposal, 100)}`, 'Peer is reviewing your proposal. Continue with other work while waiting.', 'plan', cwd, 'peer-reviewer', parentId, null, null, null, null, {
    provider: route.provider,
    model: route.model,
    routing: route.routing,
  });

  startWhenAdmitted(taskId, admission, evaluate)
    .then(async (started) => {
      if (!started) return;
      const preflight = preflightAttempt({
        route: route.routing,
        approvalMode: 'plan',
        authorization: args.model_authorization ?? null,
        source: 'consult_peer',
      });
      if (!preflight.ok) {
        failTask(taskId, preflight.message);
        return;
      }
      const runGuard = claudeRunGuard({
        stage: 'consult',
        provider: route.provider,
      });
      // A verified identity for the hub, so the consultation's Docs and Drive calls run under its own route.
      let taskSecret = null;
      try {
        taskSecret = getTaskSecretStore().mint({
          taskId,
          serverAssignedSlug: 'peer-reviewer',
        }).secret;
      } catch {
        taskSecret = null;
      }
      const result = await selectStreamingRunner(route.provider, taskId)({
        prompt,
        cwd,
        taskSecret,
        model: route.model,
        stage: 'consult',
        runGuard,
        approvalMode: 'plan',
        timeout,
        hardTimeoutSeconds: limits.hardSeconds,
        taskId,
      });
      const routeCheck = checkAttemptRoute(result, route.routing, runGuard);
      if (routeCheck.fail || result?.routeViolation) {
        failTask(taskId, routeCheck.message ?? result.routeViolation.message, result);
        return;
      }
      completeTask(taskId, result);
      if (parentId) recordConsultation(parentId, taskId, result?.stats);
    })
    .catch((err) => failTask(taskId, err.message));

  const waitInfo = admission.admitted ? '' : `\n\nWaiting for capacity, starts automatically: ${admission.message}`;
  return {
    content: [{
      type: 'text',
      text: `🤝 Peer consultation ${admission.admitted ? 'started' : 'accepted'}.\n\n- **Task ID**: \`${taskId}\`\n- **Peer**: ${route.provider}/${route.model}\n- **Time limit**: ${timeout}s${parentId ? `\n- **Initiator task**: \`${parentId}\`` : ''}\n- **Proposal**: ${preview(args.proposal, 120)}...${waitInfo}\n\nUse \`get_task_result\` with this task_id to check the verdict.`,
    }],
    structuredContent: {
      taskId,
      parentTaskId: parentId,
      timeoutSeconds: timeout,
      routing: route.routing,
    },
  };
}

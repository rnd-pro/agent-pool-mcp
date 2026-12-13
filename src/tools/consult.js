/**
 * Peer consultation — consult_peer tool for architectural consensus.
 * The peer runs on the route the Portal resolved (`route`), or on the global `consult` stage route of the
 * resource policy, checked against the policy when accepted and again right before it starts
 * (src/runner/execution-route.js, launch-preflight.js), in plan mode, within the route's run limits.
 *
 * A consultation is a bounded child request of its initiator's task (`parent_task_id`): its usage and
 * cost are added to the initiator's record as a separate share (results.js recordConsultation), and the
 * initiator owns the decision. With `wait`, the call returns the peer's verdict to the initiator when the
 * peer settles, within the peer's own time limit; without it, the call returns the task id at once and
 * the result is read with get_task_result. The delegation limits of the policy (delegation-limits.js)
 * bound each initiator: a consultation cannot start another one, and the count and recorded cost of its
 * consultations stay within `maxConsultations` and `maxSpendUsd`.
 *
 * @module agent-pool/tools/consult
 */

import { randomUUID } from 'node:crypto';
import { selectStreamingRunner } from '../runner/provider-runners.js';
import { getTaskSecretStore } from '../runner/task-secret-store.js';
import { resolveExecutionRoute, routeRefusalResult } from '../runner/execution-route.js';
import { checkAttemptRoute, preflightAttempt } from '../runner/launch-preflight.js';
import { claudeRunGuard } from '../runner/claude-run-guard.js';
import { accessOfTaskScope, consultationScope } from '../runner/agent-access.js';
import { createTask, completeTask, failTask, getTask, listAllTasks, recordConsultation } from './results.js';
import { loadConfig } from '../runner/config.js';
import { readModelRouting } from '../runner/model-routing.js';
import { effectiveDelegationLimits } from '../runner/delegation-limits.js';
import { admitAgent } from '../runner/admission-queue.js';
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

const PEER_SLUG = 'peer-reviewer';

/** Extra time a waiting caller gives a peer beyond its hard limit (admission and settling). */
const WAIT_MARGIN_SECONDS = 60;

/**
 * Why an initiator may not start another consultation, or null. A caller-supplied limit can only
 * lower the policy's.
 *
 * @param {object|null} parent the initiator's task record
 * @param {string|null} parentId
 * @param {{maxConsultations: number, maxSpendUsd: number|null}} limits
 * @returns {{reason: string, message: string}|null}
 */
export function consultationRefusal(parent, parentId, limits) {
  if (!parent) return null;
  if (parent.agentSlug === PEER_SLUG) {
    return {
      reason: 'consultation_cycle',
      message: 'A consultation cannot start another consultation. Return your verdict to the initiator, who decides.',
    };
  }
  let started = listAllTasks().filter(task => task.parentId === parentId && task.agentSlug === PEER_SLUG).length;
  if (started >= limits.maxConsultations) {
    return {
      reason: 'consultation_limit',
      message: `The initiator has used its ${limits.maxConsultations} consultations (delegation.maxConsultations). Decide with the verdicts you have.`,
    };
  }
  let spent = Number(parent.consultations?.costUsd ?? 0);
  if (limits.maxSpendUsd !== null && Number.isFinite(spent) && spent >= limits.maxSpendUsd) {
    return {
      reason: 'spend_limit',
      message: `The initiator's consultations cost $${spent.toFixed(4)}, at the limit of $${limits.maxSpendUsd} (delegation.maxSpendUsd).`,
    };
  }
  return null;
}

/**
 * @param {{reason: string, message: string}} refusal
 * @param {string|null} parentId
 * @returns {object}
 */
function refusalResult(refusal, parentId) {
  return {
    content: [{ type: 'text', text: `❌ ${refusal.message}` }],
    structuredContent: {
      refused: true,
      ...refusal,
      parentTaskId: parentId,
    },
    isError: true,
  };
}

/**
 * The initiator's limits: the policy's for the project, lowered by the caller's `limits`.
 *
 * @param {object} args
 * @returns {{maxConsultations: number, maxSpendUsd: number|null}}
 */
function initiatorLimits(args) {
  let { limits } = effectiveDelegationLimits(readModelRouting(), args.project_id ?? null);
  let requested = args.limits && typeof args.limits === 'object' ? args.limits : {};
  let lower = (value, current) => {
    let number = Number(value);
    if (value === null || value === undefined || !Number.isFinite(number) || number < 0) return current;
    return current === null ? number : Math.min(current, number);
  };
  return {
    maxConsultations: lower(requested.maxConsultations, limits.maxConsultations),
    maxSpendUsd: lower(requested.maxSpendUsd, limits.maxSpendUsd),
  };
}

/**
 * The peer's answer for its initiator once the peer has settled.
 *
 * @param {string} taskId
 * @param {string|null} parentId
 * @returns {{content: Array<{type: string, text: string}>, structuredContent: object, isError?: boolean}}
 */
export function consultationAnswer(taskId, parentId) {
  let task = getTask(taskId);
  let status = task?.status ?? 'unknown';
  let response = String(task?.result?.response ?? '');
  let verdict = /##\s*Verdict:\s*\[?\s*(AGREE|SUGGEST_CHANGES|DISAGREE)/i.exec(response)?.[1]?.toUpperCase() ?? null;
  let stats = task?.result?.stats ?? null;
  let tokens = Number(stats?.tokens?.total ?? stats?.total_tokens);
  let structured = {
    taskId,
    parentTaskId: parentId,
    status,
    verdict,
    response,
    error: task?.error ?? null,
    tokens: Number.isFinite(tokens) ? tokens : null,
    costUsd: stats?.cost ?? null,
  };
  let texts = {
    done: `Consultation ${taskId} finished. Verdict: ${verdict ?? 'not stated'}. The decision stays with the initiator.\n\n${response}`,
    running: `Consultation ${taskId} is still running past its time limit. Read its verdict later with get_task_result.`,
  };
  let text = texts[status] ?? `Consultation ${taskId} ended with status ${status}: ${task?.error ?? 'no result'}. The decision stays with the initiator.`;
  return {
    content: [{ type: 'text', text }],
    structuredContent: structured,
    ...(status === 'done' ? {} : { isError: true }),
  };
}

/**
 * The answer once the peer settles, or its running state past its hard limit and the wait margin. The
 * limit counts from the start of the run: a wait for capacity before it is not part of it.
 *
 * @param {Promise<unknown>} settled
 * @param {Promise<boolean>} admitted resolves when the run may start (false: it never starts)
 * @param {string} taskId
 * @param {string|null} parentId
 * @param {number} hardSeconds
 * @returns {Promise<object>}
 */
export function awaitVerdict(settled, admitted, taskId, parentId, hardSeconds) {
  let timer;
  let deadline = admitted.then(() => new Promise((resolve) => {
    timer = setTimeout(resolve, (hardSeconds + WAIT_MARGIN_SECONDS) * 1000);
    timer.unref?.();
  }));
  return Promise.race([settled, deadline]).then(() => {
    clearTimeout(timer);
    return consultationAnswer(taskId, parentId);
  });
}

/**
 * @param {{context: string, proposal: string, previous_rounds?: string}} args
 * @returns {string} the peer's prompt
 */
function peerPrompt(args) {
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

  return parts.join('\n');
}

// A verified identity for the hub, so the consultation's Docs and Drive calls run under its own route: the
// initiator's task scope, read-only.
function consultationSecret(taskId, scope) {
  try {
    return getTaskSecretStore().mint({
      taskId,
      serverAssignedSlug: PEER_SLUG,
      scope,
    }).secret;
  } catch {
    return null;
  }
}

/**
 * @param {{parent_task_id?: string}} args
 * @returns {string|null} the initiator's task id when that task exists
 */
function initiatorOf(args) {
  return isNonEmptyString(args.parent_task_id) && getTask(args.parent_task_id) ? args.parent_task_id : null;
}

/**
 * Consult a peer agent for architectural review.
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
 * @param {string} [args.project_id] - The initiator's project, for its delegation limits
 * @param {{maxConsultations?: number, maxSpendUsd?: number}} [args.limits] - Lower limits from the caller
 * @param {boolean} [args.wait] - Return the verdict when the peer settles, instead of the task id now
 * @param {string} defaultCwd - Default working directory
 * @returns {object|Promise<object>} the MCP result; a promise with `wait`
 */
export async function consultPeer(args, defaultCwd) {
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
  const parentId = initiatorOf(args);
  const refusal = consultationRefusal(parentId ? getTask(parentId) : null, parentId, initiatorLimits(args));
  if (refusal) return refusalResult(refusal, parentId);

  const prompt = peerPrompt(args);

  // The same admission queue as delegate_task: a peer run takes a slot of the shared ledger or waits
  // for one in order instead of starting on a constrained host (or failing). It waits with its
  // initiator, so it is not adopted after a restart.
  const evaluate = () => admitAgent({
    admissionId: taskId,
    project: args.project ?? null,
    provider: route.provider,
    maxConcurrent: loadConfig().limits.maxConcurrent,
    taskId,
  });
  const admission = await evaluate();
  const cwd = args.cwd ?? defaultCwd;
  const limits = route.routing.limits ?? { softSeconds: loadConfig().limits.timeout, hardSeconds: loadConfig().limits.hardTimeoutMax };
  const timeout = consultTimeout(args.timeout, {
    timeout: limits.softSeconds,
    hardTimeoutMax: limits.hardSeconds,
  });
  createTask(taskId, `[peer-review] ${preview(args.proposal, 100)}`, 'Peer is reviewing your proposal. Continue with other work while waiting.', 'plan', cwd, PEER_SLUG, parentId, null, null, null, null, {
    provider: route.provider,
    model: route.model,
    routing: route.routing,
    admissionId: taskId,
  });

  const admitted = startWhenAdmitted(taskId, admission, evaluate);
  const settled = admitted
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
      const scope = consultationScope(parentId ? getTask(parentId)?.accessScope ?? null : null, PEER_SLUG);
      const runGuard = claudeRunGuard({
        stage: 'consult',
        provider: route.provider,
        access: accessOfTaskScope(scope),
      });
      const taskSecret = consultationSecret(taskId, scope);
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
        route: route.routing,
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

  if (args.wait === true) return awaitVerdict(settled, admitted.catch(() => false), taskId, parentId, limits.hardSeconds);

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

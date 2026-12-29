/**
 * Peer consultation — consult_peer tool for architectural consensus.
 * The peer uses the Portal route or a direct consult route. Both select the active group's consult
 * profile when configured and check it against policy when accepted and again right before it starts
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
 * Modes (consultation-modes.js, resolved from the resource policy layers and the initiator's task scope):
 * advisory (default) answers from the context it was given, without tools; investigative reads the granted
 * resources and returns its evidence; review is an independent check of an artifact against its acceptance
 * criteria, with findings and evidence. Every mode runs read-only under the run guard
 * (consultation-guard.js), in a session of its own, and never acts for the initiator.
 *
 * @module agent-pool/tools/consult
 */

import { createHash, randomUUID } from 'node:crypto';
import { selectStreamingRunner } from '../runner/provider-runners.js';
import { getTaskSecretStore } from '../runner/task-secret-store.js';
import { routeRefusalResult } from '../runner/execution-route.js';
import { resolveConsultationRoute } from './consult-route.js';
import { checkAttemptRoute, preflightAttempt } from '../runner/launch-preflight.js';
import { claudeRunGuard } from '../runner/claude-run-guard.js';
import { accessOfTaskScope, consultationScope } from '../runner/agent-access.js';
import { resolveConsultation } from '../runner/consultation-modes.js';
import { isFailedRunResult, resultFailureReason } from '../runner/run-result.js';
import { createTask, completeTask, failTask, getTask, listAllTasks, recordConsultation } from './results.js';
import { loadConfig, runCeilingSeconds } from '../runner/config.js';
import { readModelRouting } from '../runner/model-routing.js';
import { effectiveDelegationLimits } from '../runner/delegation-limits.js';
import { admitAgent, registerAdmission } from '../runner/admission-queue.js';
import { isShuttingDown } from '../runner/process-shutdown.js';
import { startWhenAdmitted } from './task-admission.js';
import { lastTurnMatching } from '../runner/run-answer.js';

const VERDICT_PATTERN = /##\s*Verdict:\s*\[?\s*(AGREE|SUGGEST_CHANGES|DISAGREE)/i;

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function preview(value, limit) {
  return typeof value === 'string' ? value.substring(0, limit) : '';
}

const EVIDENCE_SECTION = [
  '## Evidence',
  '[Each source you read: path, git commit or document revision, Project Graph query or Team Memory document,',
  'and what it showed. Write "none" when you read nothing. Never claim a check you did not run.]',
];

const MODE_INSTRUCTIONS = {
  advisory: [
    'MODE: advisory. You have no tools: answer only from the context and proposal above.',
    'Say which facts you could not verify.',
  ],
  investigative: [
    'MODE: investigative. You may read the resources granted to you ({resources}), read-only.',
    'Check the claims of the proposal against the sources before you answer. You may not write, change',
    'the board or a tracker, start work, or act for the initiator: the initiator decides and implements.',
  ],
  review: [
    'MODE: independent review. You may read the resources granted to you ({resources}), read-only.',
    'Review the artifact against its acceptance criteria yourself: treat the initiator\'s statements as',
    'claims to check, not as facts. Report each finding with its evidence. You may not write, change the',
    'board or a tracker, start work, or act for the initiator.',
  ],
};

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
  ...EVIDENCE_SECTION,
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
      message: `The initiator's consultations reached an API-equivalent estimate of $${spent.toFixed(4)}, at the limit of $${limits.maxSpendUsd} (delegation.maxSpendUsd).`,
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
 * @param {string} response
 * @returns {string|null} the peer's evidence section
 */
export function evidenceOf(response) {
  let match = /##\s*Evidence\s*\n([\s\S]*?)(?=\n##\s|$)/i.exec(response);
  let text = match?.[1]?.trim() ?? '';
  return text || null;
}

/**
 * The peer's answer for its initiator once the peer has settled.
 *
 * @param {string} taskId
 * @param {string|null} parentId
 * @param {import('../runner/consultation-modes.js').ConsultationGrant|null} [grant]
 * @returns {{content: Array<{type: string, text: string}>, structuredContent: object, isError?: boolean}}
 */
export function consultationAnswer(taskId, parentId, grant = null) {
  let task = getTask(taskId);
  let status = task?.status ?? 'unknown';
  let response = String(task?.result?.response ?? '');
  let verdictTurn = lastTurnMatching(response, VERDICT_PATTERN);
  let verdict = VERDICT_PATTERN.exec(verdictTurn)?.[1]?.toUpperCase() ?? null;
  let stats = task?.result?.stats ?? null;
  let tokens = Number(stats?.tokens?.total ?? stats?.total_tokens);
  let structured = {
    taskId,
    parentTaskId: parentId,
    consultationGrant: task?.result?.consultationGrant ?? null,
    sessionId: task?.result?.sessionId ?? task?.sessionId ?? null,
    status,
    verdict,
    mode: grant?.mode ?? null,
    resources: grant?.resources ?? null,
    evidence: evidenceOf(verdictTurn),
    guardRefusals: stats?.guard?.refused ?? null,
    // The route the peer ran on: provider, exact model, tier, and the executor requirement it met.
    routing: task?.routing ?? null,
    response,
    error: task?.error ?? null,
    tokens: Number.isFinite(tokens) ? tokens : null,
    costUsd: stats?.cost ?? null,
  };
  let texts = {
    done: `Consultation ${taskId}${grant ? ` (${grant.mode})` : ''} finished. Verdict: ${verdict ?? 'not stated'}. The decision stays with the initiator.\n\n${response}`,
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
 * @param {number} ceilingSeconds the run ceiling: a progressing run is not waited on past it
 * @param {import('../runner/consultation-modes.js').ConsultationGrant|null} [grant]
 * @returns {Promise<object>}
 */
export function awaitVerdict(settled, admitted, taskId, parentId, ceilingSeconds, grant = null) {
  let timer;
  let deadline = admitted.then(() => new Promise((resolve) => {
    timer = setTimeout(resolve, (ceilingSeconds + WAIT_MARGIN_SECONDS) * 1000);
    timer.unref?.();
  }));
  return Promise.race([settled, deadline]).then(() => {
    clearTimeout(timer);
    return consultationAnswer(taskId, parentId, grant);
  });
}

/**
 * @param {{context: string, proposal: string, previous_rounds?: string, acceptance?: string, artifacts?: string}} args
 * @param {import('../runner/consultation-modes.js').ConsultationGrant} grant
 * @returns {string} the peer's prompt
 */
export function peerPrompt(args, grant) {
  const review = grant.mode === 'review';
  const parts = [
    PEER_REVIEW_SYSTEM_PROMPT,
    '',
    MODE_INSTRUCTIONS[grant.mode].join('\n').replace('{resources}', grant.resources.join(', ') || 'none'),
    '',
    '--- CONTEXT ---',
    args.context,
    '',
    review ? '--- ARTIFACT UNDER REVIEW (the initiator\'s description) ---' : '--- PROPOSAL ---',
    args.proposal,
  ];
  if (isNonEmptyString(args.acceptance)) parts.push('', '--- ACCEPTANCE CRITERIA ---', args.acceptance);
  if (isNonEmptyString(args.artifacts)) parts.push('', '--- ARTIFACT REVISIONS ---', args.artifacts);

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
 * @param {string} [args.provider] - Explicit provider override
 * @param {string} [args.model] - Explicit model override
 * @param {object} [args.route] - Route resolved by the Portal; checked, never re-resolved
 * @param {number} [args.timeout] - Run time in seconds, at most the hard limit; default: the run time limit
 * @param {string} [args.parent_task_id] - The initiator's task: the consultation is its child and its cost
 *   is added to that task's record
 * @param {string} [args.project_id] - The initiator's project, for its delegation limits
 * @param {{maxConsultations?: number, maxSpendUsd?: number}} [args.limits] - Lower limits from the caller
 * @param {string} [args.mode] - advisory | investigative | review; default: the resource policy's
 * @param {string[]} [args.resources] - Resources to read, within the granted ones; default: every granted one
 * @param {string} [args.acceptance] - Acceptance criteria of the artifact (review)
 * @param {string} [args.artifacts] - Artifact paths and revisions (review)
 * @param {string} [args.session_id]
 * @param {string} [args.consultation_grant]
 * @param {boolean} [args.wait] - Return the verdict when the peer settles, instead of the task id now
 * @param {string} defaultCwd - Default working directory
 * @param {{guardProvider?: (provider: string) => object|null, selectRunner?: typeof selectStreamingRunner}} [options]
 * @returns {object|Promise<object>} the MCP result; a promise with `wait`
 */
export async function consultPeer(args, defaultCwd, { guardProvider, selectRunner = selectStreamingRunner } = {}) {
  if (isShuttingDown()) {
    return { content: [{ type: 'text', text: '❌ Agent Pool is shutting down. No task was created; send it again after the restart.' }], isError: true };
  }
  if (!isNonEmptyString(args?.context) || !isNonEmptyString(args?.proposal)) {
    return {
      content: [{ type: 'text', text: '❌ Missing required `context` or `proposal` argument for consult_peer.' }],
      isError: true,
    };
  }

  let route = resolveConsultationRoute(args, 'plan');
  if (!route.ok) return routeRefusalResult(route.refusal);

  const parentId = initiatorOf(args);
  const parent = parentId ? getTask(parentId) : null;
  const initiatorScope = parent?.accessScope ?? null;
  const grant = resolveConsultation(readModelRouting(), {
    projectId: initiatorScope?.projectId ?? args.project_id ?? null,
    role: initiatorScope?.role ?? parent?.agentSlug ?? null,
    stage: initiatorScope?.stage ?? null,
    task: initiatorScope?.consultation ?? null,
    mode: args.mode ?? null,
    resources: Array.isArray(args.resources) ? args.resources.map(String) : null,
  });
  if (!grant.ok) return refusalResult(grant, parentId);
  // Shell reads run only outside plan mode, so a reading mode needs the stage's tool ceiling to allow it;
  // the run guard keeps the run read-only.
  const approvalMode = grant.resources.length ? 'yolo' : 'plan';
  if (approvalMode !== 'plan') {
    route = resolveConsultationRoute({ ...args, route: route.routing }, approvalMode);
    if (!route.ok) return routeRefusalResult(route.refusal);
  }

  const taskId = randomUUID();
  const refusal = consultationRefusal(parent, parentId, initiatorLimits(args));
  if (refusal) return refusalResult(refusal, parentId);
  let providerError = guardProvider?.(route.provider);
  if (providerError) return providerError;

  const prompt = peerPrompt(args, grant);

  // The same admission queue as delegate_task: a peer run takes a slot of the shared ledger or waits
  // for one in order instead of starting on a constrained host (or failing). It waits with its
  // initiator, so it is not adopted after a restart.
  const evaluate = () => admitAgent({
    admissionId: taskId,
    project: args.project ?? null,
    provider: route.provider,
    model: route.model,
    groupKey: route.routing.groupLimit ? route.routing.resourceGroup : null,
    groupLimit: route.routing.groupLimit ?? null,
    maxConcurrent: loadConfig().limits.maxConcurrent,
    taskId,
  });
  const admission = await evaluate();
  const cwd = args.cwd ?? defaultCwd;
  let grantKey = createHash('sha256').update(JSON.stringify([
    initiatorScope?.projectId ?? args.project_id, initiatorScope?.workItemId, initiatorScope?.fingerprint,
    route.provider, route.model, cwd, grant.mode, [...grant.resources].sort(),
  ])).digest('hex');
  const limits = route.routing.limits ?? { softSeconds: loadConfig().limits.timeout, hardSeconds: loadConfig().limits.hardTimeoutMax };
  let timeout = consultTimeout(args.timeout ?? route.routing.groupTimeout, {
    timeout: limits.softSeconds,
    hardTimeoutMax: limits.hardSeconds,
  });
  await registerAdmission(taskId, taskId, () => {
    createTask(
      taskId,
      `[peer-${grant.mode}] ${preview(args.proposal, 100)}`,
      'Peer is reviewing your proposal. Continue with other work while waiting.',
      approvalMode, cwd, PEER_SLUG, parentId, null, null, null, null,
      {
        provider: route.provider,
        model: route.model,
        routing: route.routing,
        admissionId: taskId,
      },
    );
  });

  const admitted = startWhenAdmitted(taskId, admission, evaluate);
  const settled = admitted
    .then(async (started) => {
      if (!started) return;
      const preflight = preflightAttempt({
        route: route.routing,
        approvalMode,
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
        consultation: {
          mode: grant.mode,
          resources: grant.resources,
          root: cwd,
        },
      });
      const taskSecret = consultationSecret(taskId, scope);
      let result = await selectRunner(route.provider, taskId)({
        prompt,
        cwd,
        taskSecret,
        model: route.model,
        reasoningEffort: route.routing.reasoningEffort,
        stage: 'consult',
        ...(parent && args.session_id && args.consultation_grant === grantKey ? { sessionId: args.session_id } : {}),
        runGuard,
        approvalMode,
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
      let answer = { ...result, consultationGrant: grantKey };
      if (isFailedRunResult(result)) failTask(taskId, resultFailureReason(result), answer);
      else completeTask(taskId, answer);
      if (parentId && !result?.unpackFailed) recordConsultation(parentId, taskId, result?.stats);
    })
    .catch((err) => failTask(taskId, err.message));

  if (args.wait === true) return awaitVerdict(settled, admitted.catch(() => false), taskId, parentId, runCeilingSeconds(limits.hardSeconds), grant);

  const waitInfo = admission.admitted ? '' : `\n\nWaiting for capacity, starts automatically: ${admission.message}`;
  return {
    content: [{
      type: 'text',
      text: `🤝 Peer consultation ${admission.admitted ? 'started' : 'accepted'}.\n\n- **Task ID**: \`${taskId}\`\n- **Peer**: ${route.provider}/${route.model}\n- **Mode**: ${grant.mode}${grant.resources.length ? ` (${grant.resources.join(', ')})` : ''}\n- **Time limit**: ${timeout}s${parentId ? `\n- **Initiator task**: \`${parentId}\`` : ''}\n- **Proposal**: ${preview(args.proposal, 120)}...${waitInfo}\n\nUse \`get_task_result\` with this task_id to check the verdict.`,
    }],
    structuredContent: {
      taskId,
      parentTaskId: parentId,
      timeoutSeconds: timeout,
      mode: grant.mode,
      resources: grant.resources,
      routing: route.routing,
    },
  };
}

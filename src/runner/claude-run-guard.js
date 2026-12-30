/**
 * Run guard of the Claude Code runs Agent Pool starts: the routing policy applied inside the run, where
 * Claude Code's own delegation and tools would otherwise escape it.
 *
 * Native sub-agents (the Agent tool, built-in Explore and Plan included) are allowed, under the policy:
 * - model: `CLAUDE_CODE_SUBAGENT_MODEL` names the exact model of the policy's sub-agent tier and
 *   `CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1` makes Claude Code ignore the model of an agent definition and
 *   the model parameter of an Agent call, so no sub-agent inherits the run's (or a premium) model;
 * - limit: `CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS` caps the sub-agents running at once in the run;
 * - admission: a PreToolUse hook on the Agent tool refuses a new sub-agent while the host is constrained
 *   (host-admission.js, the same host policy every launch path uses);
 * - routing: the same hook refuses a sub-agent type outside the policy's native types, a higher tier
 *   than the sub-agent tier, and any sub-agent past the run's total (`maxPerRun`), pointing to a managed
 *   Claude Code child through the Portal (subagent-routing.js);
 * - accounting: their usage is counted in the run's stats (claude-usage.js).
 * Claude Code's helper model (`ANTHROPIC_SMALL_FAST_MODEL`) is the sub-agent model too, never the run's.
 *
 * Orchestrate-only stages (planning and delegation, `orchestrateOnlyStages` of the routing policy) cannot
 * execute: the file-writing tools are removed from the run (`--disallowedTools`) and the same PreToolUse
 * hook refuses them, any shell command that is not read-only, and any MCP tool that is not a read (the
 * Portal hub's `call_tool` is judged by the tool it calls), also inside native sub-agents. The workflow
 * board's decompose action stays open: it is the delegation path, and the run may record its planning and
 * answer the owner on its own card, and move that card through `transition`. A hook that cannot read its event or
 * the run's guard refuses the call.
 *
 * The orchestrator takes a commit decision on its waiting card only. Separate gitPrepare and gitMerge requests
 * on its own card go to the Portal for authorization even outside that decision. Workflow workers (execute or
 * audit stage, or a run on a card) cannot write Git history through the shell.
 *
 * Read-only runs (`readOnlyStages` of the routing policy, and every independent audit) may not edit: the
 * edit tools are removed and refused, and so are MCP tools that are not reads and shell commands that are
 * neither reads nor checks. An audit runs what the review needs: its shell is open (builds, tests, browser
 * checks, temporary files, screenshots) and it may Write outside the checkout. What stays closed is the code
 * under review: the Portal compares the checkout before and after the run and does not accept a run that
 * changed it, whatever command did it.
 *
 * Consultation runs (consult_peer) are read-only too, and the mode and resources the resource policy granted
 * narrow them further (consultation-guard.js): an advisory consultation runs no tool; an investigative or
 * review one reads only the granted resources, in its checkout, and never the board or a tracker.
 *
 * Process protection (process-guard.js): no run stops the Portal's desktop app, backend or their children, by PID, name
 * or port; every run carries this rule.
 *
 * Broad searches (broad-search-guard.js): no run searches the whole disk, a system folder or the home folder itself
 * recursively, by shell command or by the Grep and Glob tools; the refusal names the configured projects root.
 *
 * Google access (agent-access.js): with the Portal's agent scope on, every run refuses shell commands that
 * reach Google directly and any call that names a denied file, and starts without the profile's Google
 * credentials.
 *
 * Tool record (tool-record.js): a call of a hub tool that the task's record refuses is refused with the layer that
 * decided. Handed-over folders (read-dirs.js): no link out of them and no write into them.
 *
 * Shared copy (shared-copy-guard.js): a run in a checkout that several cards use edits only the paths its card holds, and
 * its shell runs no Git command that changes files, index or branches, and no installation.
 *
 * Suspension: a run with a control file stops at its next safe checkpoint once Agent Pool writes the file
 * (`suspend_task`, an owner pause): the hook refuses the next tool call before it starts and ends the turn
 * (`continue: false`), so no tool is cut off and Claude Code keeps the session for a resume.
 *
 * Operation guard (off by default; `agentPortal.hostResources.shellOperations: "require"` or
 * AGENT_POOL_OPERATION_GUARD=require): the hook refuses an unwrapped heavy shell command (tests, builds,
 * installs, browsers; operations/command-classes.js) with the `agent-pool op run` command to use instead,
 * so the run's heavy work queues for host capacity. It sees only the command text (and the Monitor tool's
 * command with the Bash matcher), never what a script starts inside itself.
 *
 * Reasoning effort (`reasoningEffort` of the routing policy): the stage's standing effort caps what the launch
 * asks for, is passed as `--effort`, and is set as `CLAUDE_CODE_EFFORT_LEVEL`, which Claude Code puts above the
 * flag, the profile's settings and the `effort` of a native sub-agent or skill definition.
 *
 * Disabled models (`disabledModels` of the routing policy): the run's `--settings` lists the models it may
 * use (`availableModels`, enforced for the default model too) with no fallback chain, so Claude Code cannot
 * reach a disabled model through the profile's default, fallback or a sub-agent override.
 *
 * Instructions and attribution: the same settings leave out the instruction files above the run's repository
 * (instruction-files.js) and Claude Code's own attribution of commits and pull requests.
 *
 * Every control is a per-run flag or environment variable: the user's Claude Code settings stay untouched.
 * Run as a script, this module is the hook: it reads the PreToolUse event on stdin and the run's guard
 * from `AGENT_POOL_RUN_GUARD`.
 *
 * @module agent-pool/runner/claude-run-guard
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { accessEnv, deniedIdIn, googleShellRefusal, readAgentAccess } from './agent-access.js';
import { exactModel, modelTierOf, readModelRouting } from './model-routing.js';
import { boundedEffort, standingEffort } from './reasoning-effort.js';
import { isModelDisabled } from './model-restrictions.js';
import { evaluateHostAdmission } from './host-admission.js';
import { gitDeliveryHint } from './git-calls.js';
import {
  BOARD_TOOL, gitHistoryWrite, isCardOrderingCall, isCommitDecisionCall, isOwnCardTransitionCall, isOwnStageRequestCall, isProposalCall,
  isMainRightsCall, isOwnerAnswerCall, isPlanningRecordCall, isReadOnlyCheckCommand, isReadOnlyCommand,
  isWrappedCheckCommand,
  isReadOnlyMcpCall, mcpCallTarget, decomposeCarriesApproval, PORTAL_SERVERS, validGitMergeCall, validGitPrepareCall,
} from './read-only-calls.js';
import { claimSubagentSlot, managedChildReason, MANAGED_CHILD_HINT, routeSubagentCall } from './subagent-routing.js';
import { consultationBuiltInTools, decideConsultationTool } from './consultation-guard.js';
import { SINGLE_WRAPPED_CHECK, operationGuardRefusal } from '../operations/command-classes.js';
import { readPortalConfig, readProjectsRoot } from '../runtime/paths.js';
import { broadSearchRefusal, searchToolStarts } from './broad-search-guard.js';
import { claudeShellEnv } from './shell-environment.js';
import { processStopRefusal, readProtectedProcesses } from './process-guard.js';
import { takeWakes } from './run-wakes.js';
import { FOLDER_TOOLS, handedFolderRefusal, READ_DIRS_PROVIDER, readDirRules } from './read-dirs.js';
import { SHARED_COPY_EDIT_TOOLS, sharedCopyRefusal } from './shared-copy-guard.js';
import { recordRefusal } from './tool-record.js';
import { instructionExcludes } from './instruction-files.js';

export { isReadOnlyCheckCommand, isReadOnlyCommand, isReadOnlyMcpCall };

export const RUN_GUARD_ENV = 'AGENT_POOL_RUN_GUARD';
export const RUN_GUARD_MARK = '[agent-pool run guard]';

/** Settings of every run that do not depend on this machine, a remote step included. */
export const RUN_SETTINGS = Object.freeze({
  attribution: {
    commit: '',
    pr: '',
    sessionUrl: false,
  },
});

const AGENT_TOOLS = new Set([
  'Agent',
  'Task',
]);

const WRITE_TOOLS = [
  'Edit',
  'MultiEdit',
  'Write',
  'NotebookEdit',
];

const EDIT_TOOLS = [
  ...WRITE_TOOLS,
  'apply_patch',
];

const SHELL_TOOLS = [
  'Bash',
  'Monitor',
];

const SEARCH_TOOLS = [
  'Grep',
  'Glob',
];

const MCP_TOOL_MATCHER = 'mcp__.*';
const PORTAL_BOARD_MATCHER = 'mcp__(?:agent-portal|agent_portal_chat)__(?:workflow_board|call_tool)';
export const ALL_TOOLS_MATCHER = '*';
const WORKER_STAGES = ['execute', 'audit'];
export const SUSPEND_REACHED_SUFFIX = '.reached';

/**
 * @typedef {object} SubagentPolicy
 * @property {string} model exact model every native sub-agent runs on
 * @property {string} tier
 * @property {number} maxConcurrent sub-agents running at once in one run
 * @property {boolean} admission refuse new sub-agents while the host is constrained
 * @property {number} maxPerRun sub-agents the run may start in total
 * @property {string[]} types sub-agent types that run natively
 *
 * @typedef {object} RunGuard
 * @property {string|null} stage
 * @property {boolean} orchestrateOnly
 * @property {boolean} workerRun a workflow worker (execute or audit stage, or a run on a card): its shell may not write git history
 * @property {string[]|null} [availableModels] the only Claude models the run may use (disabledModels set)
 * @property {string} [effort] the stage's standing reasoning effort, when the policy sets one
 * @property {boolean} [readOnly] edit tools, MCP writes and writing shell commands refused; reads and checks run (an
 *   audit's shell is open, see isAuditGuard)
 * @property {SubagentPolicy|null} subagents null when the provider has no model for the sub-agent tier
 * @property {import('./agent-access.js').AgentAccess} [access] Google access outside the Portal hub
 * @property {import('./consultation-guard.js').ConsultationGuard|null} [consultation] a consultation run's grant
 * @property {string|null} [slotDir] the run's sub-agent slot directory (claudeRunControls)
 * @property {string|null} [controlFile] the run's suspension file (claudeRunControls)
 * @property {{mode: 'require', wrapper: string, wakes?: boolean}|null} [operations] heavy shell commands must use `op run`; `wakes`: the runner starts a turn when a background command ends
 * @property {number} [launcherPid] the process that starts the run: it, what is above it and its other children are protected
 * @property {string|null} [workItemId] the workflow card the run works on; the role choice may only target it
 * @property {string|null} [commitDecisionCardId] the card whose commit decision the orchestrator may make
 * @property {{provider: string, record: import('./tool-record.js').ToolRecord}} [tools] the tool record that binds the run
 * @property {import('./shared-copy-guard.js').SharedCopyScope} [sharedCopy] the checkout the run shares with other cards
 * @property {string[]} [handedFolders] folders handed over to the card, for reading only
 */

/** Command a pool-launched run uses to call the operation wrapper. */
export function operationWrapperCommand() {
  return `${shellQuote(process.execPath)} ${shellQuote(fileURLToPath(new URL('../operations/cli.js', import.meta.url)))} op run`;
}

/**
 * The operation guard of runs: on only when the policy or AGENT_POOL_OPERATION_GUARD says `require`.
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {{mode: 'require', wrapper: string}|null}
 */
export function readOperationGuard(env = process.env) {
  let mode = env.AGENT_POOL_OPERATION_GUARD ?? readPortalConfig(env)?.agentPortal?.hostResources?.shellOperations;
  return mode === 'require' ? {
    mode: 'require',
    wrapper: operationWrapperCommand(),
  } : null;
}

/**
 * The guard of one Claude Code run from the routing policy.
 *
 * @param {object} run
 * @param {string|null} [run.stage]
 * @param {string} [run.provider]
 * @param {boolean} [run.readOnly] a read-only run whatever its stage (an independent audit)
 * @param {import('./agent-access.js').AgentAccess} [run.access]
 * @param {import('./consultation-guard.js').ConsultationGuard|null} [run.consultation] a consultation run: always read-only
 * @param {{mode: 'require', wrapper: string}|null} [run.operations] the operation guard (readOperationGuard)
 * @param {string|null} [run.workItemId] the workflow card the run works on; its role choice is the only card write allowed
 * @param {string|null} [run.commitDecisionCardId] the card the run's commit decision is open on (task scope)
 * @param {import('./agent-access.js').TaskScope|null} [run.scope] the task scope, for its tool record and folders
 * @param {ReturnType<typeof readModelRouting>} [policy]
 * @returns {RunGuard}
 */
export function claudeRunGuard({
  stage = null,
  provider = 'claude',
  readOnly = false,
  access = readAgentAccess(),
  consultation = null,
  operations = readOperationGuard(),
  workItemId = null,
  commitDecisionCardId = null,
  scope = null,
} = {}, policy = readModelRouting()) {
  let native = policy.nativeSubagents;
  let model = policy.models[provider]?.[native.tier] ?? null;
  let orchestrateOnly = Boolean(stage) && policy.orchestrateOnlyStages.includes(stage);
  let effort = standingEffort(policy, stage);
  let handedFolders = provider === READ_DIRS_PROVIDER
    ? (scope?.folders ?? []).filter(folder => folder.handedOver).map(folder => folder.path) : [];
  return {
    stage,
    ...(scope?.working && scope.tools ? {
      tools: {
        provider,
        record: refusingRecord(scope.tools, provider),
      },
    } : {}),
    ...(handedFolders.length ? {
      handedFolders,
    } : {}),
    ...(scope?.sharedCopy ? {
      sharedCopy: scope.sharedCopy,
    } : {}),
    launcherPid: process.pid,
    ...(effort ? { effort } : {}),
    availableModels: provider === 'claude' ? claudeAvailableModels(policy) : null,
    orchestrateOnly,
    workerRun: Boolean(workItemId) || WORKER_STAGES.includes(stage),
    readOnly: Boolean(consultation) || readOnly === true || (!orchestrateOnly && Boolean(stage) && (policy.readOnlyStages ?? []).includes(stage)),
    access,
    consultation,
    operations: operations && {
      ...operations,
      // Only Claude Code starts a turn when a background command of the run ends.
      wakes: provider === 'claude',
    },
    workItemId,
    commitDecisionCardId: commitDecisionCardId === workItemId ? commitDecisionCardId : null,
    subagents: model ? {
      model,
      tier: native.tier,
      maxConcurrent: native.maxConcurrent,
      admission: native.admission,
      maxPerRun: native.maxPerRun,
      types: native.types,
    } : null,
  };
}

// The hook reads the guard from an environment variable: it needs the refused tools of its provider only.
function refusingRecord(record, provider) {
  return {
    groups: record.groups.filter(group => group.provider === provider && !group.callable),
    warnings: [],
  };
}

/**
 * @param {RunGuard} guard
 * @returns {boolean} a read-only audit: it may run any check and write outside the checkout, not edit the checkout
 */
export function isAuditGuard(guard) {
  return Boolean(guard.readOnly) && guard.stage === 'audit' && !guard.consultation;
}

/**
 * The Claude models a run may use when the policy disables some: the exact tier models and stage or role
 * pins that are not disabled (premium only with allowPremium). Null when nothing is disabled, so Claude
 * Code's own model list stays as it is.
 *
 * @param {ReturnType<typeof readModelRouting>} policy
 * @returns {string[]|null}
 */
export function claudeAvailableModels(policy) {
  if (!policy.disabledModels?.length) return null;
  let candidates = [
    ...Object.values(policy.models.claude ?? {}),
    ...Object.values(policy.overrides.stages),
    ...Object.values(policy.overrides.roles),
  ].map(model => exactModel('claude', model, policy));
  return [...new Set(candidates)].filter(model => !isModelDisabled(model, policy)
    && (policy.allowPremium || modelTierOf('claude', model, policy) !== 'premium'));
}

/**
 * @param {string} value
 * @returns {string}
 */
function shellQuote(value) {
  return `'${String(value).replace(/'/g, `'\\''`)}'`;
}

/**
 * The hook command: this module run by the current Node.js binary.
 *
 * @returns {string}
 */
export function runGuardHookCommand() {
  return `${shellQuote(process.execPath)} ${shellQuote(fileURLToPath(import.meta.url))}`;
}

/**
 * The tool names the PreToolUse hook sees for a guard: every tool when the run is suspendable or a consultation,
 * else the tools the guard's rules judge. Shared by the Claude and the Codex runs.
 *
 * @param {RunGuard} guard
 * @param {string|null} [controlFile]
 * @returns {string[]}
 */
export function hookMatchers(guard, controlFile = null) {
  if (controlFile || guard.consultation) return [ALL_TOOLS_MATCHER];
  let everyMcpTool = guard.orchestrateOnly || guard.readOnly || guard.access?.enforced
    || (guard.access?.working && guard.access.deniedIds.length > 0) || Boolean(guard.tools);
  return [...new Set([
    ...AGENT_TOOLS,
    ...SHELL_TOOLS,
    ...SEARCH_TOOLS,
    ...(guard.orchestrateOnly || guard.readOnly ? WRITE_TOOLS : []),
    ...(guard.handedFolders ? FOLDER_TOOLS : []),
    ...(guard.sharedCopy ? SHARED_COPY_EDIT_TOOLS : []),
    ...(everyMcpTool ? [MCP_TOOL_MATCHER] : []),
    ...(guard.workItemId && !everyMcpTool ? [PORTAL_BOARD_MATCHER] : []),
  ])];
}

/**
 * Environment and CLI arguments that apply a guard to one `claude -p` run.
 *
 * @param {RunGuard} guard
 * @param {object} [options]
 * @param {string} [options.hookCommand]
 * @param {string|null} [options.slotDir] directory the hook claims the run's sub-agent slots in
 * @param {string|null} [options.controlFile] the run's suspension file: the hook then sees every tool call
 * @param {string|null} [options.effort] the reasoning effort the launch asks for, capped by the guard's
 * @param {string[]|null} [options.readDirs] directories the run may read besides its working directory
 * @param {string} [options.cwd] the run's working directory
 * @returns {{env: Record<string, string|undefined>, args: string[]}}
 */
export function claudeRunControls(guard, {
  hookCommand = runGuardHookCommand(),
  slotDir = null,
  controlFile = null,
  effort: requestedEffort = null,
  readDirs = null,
  cwd = process.cwd(),
} = {}) {
  let env = {
    ...accessEnv(guard.access, slotDir),
    // The guard names the run's suspension file, which is in the state folder.
    ...claudeShellEnv([RUN_GUARD_ENV]),
    [RUN_GUARD_ENV]: JSON.stringify({
      ...guard,
      slotDir,
      controlFile,
    }),
  };
  if (guard.subagents) {
    env.CLAUDE_CODE_SUBAGENT_MODEL = guard.subagents.model;
    env.CLAUDE_CODE_SUBAGENT_MODEL_FORCE = '1';
    env.CLAUDE_CODE_MAX_CONCURRENT_SUBAGENTS = String(guard.subagents.maxConcurrent);
    env.ANTHROPIC_SMALL_FAST_MODEL = guard.subagents.model;
  }
  let matchers = hookMatchers(guard, controlFile);
  let args = [];
  let { effort } = boundedEffort(requestedEffort, guard.effort);
  if (effort) args.push('--effort', effort);
  if (guard.effort) env.CLAUDE_CODE_EFFORT_LEVEL = effort;
  let settings = {
    ...RUN_SETTINGS,
    claudeMdExcludes: instructionExcludes(cwd),
  };
  if (guard.availableModels?.length) {
    settings.availableModels = guard.availableModels;
    settings.enforceAvailableModels = true;
    settings.fallbackModel = [];
  }
  if (matchers.length) {
    settings = {
      ...settings,
      hooks: {
        PreToolUse: [
          {
            matcher: matchers.join('|'),
            hooks: [
              {
                type: 'command',
                command: hookCommand,
              },
            ],
          },
        ],
      },
    };
  }
  let allow = readDirRules(readDirs);
  if (allow.length) {
    settings.permissions = {
      allow,
    };
  }
  args.push('--settings', JSON.stringify(settings));
  if (guard.orchestrateOnly || guard.readOnly) {
    args.push('--disallowedTools', ...WRITE_TOOLS.filter(tool => tool !== 'Write' || !isAuditGuard(guard)));
  }
  if (guard.consultation) args.push('--tools', consultationBuiltInTools(guard.consultation));
  return {
    env,
    args,
  };
}

/**
 * Decide one PreToolUse event. Null allows the call; a reason refuses it.
 *
 * @param {{tool_name?: string, tool_input?: object}} event
 * @param {RunGuard} guard
 * @param {object} [options]
 * @param {() => ReturnType<typeof evaluateHostAdmission>} [options.admit]
 * @param {() => ReturnType<typeof readProtectedProcesses>} [options.readProtected]
 * @param {() => string|null} [options.readRoot] the configured projects root
 * @param {string|null} [options.searchCwd] the directory a search without a path starts in
 * @returns {string|null}
 */
export function decideToolUse(event, guard, {
  admit = () => evaluateHostAdmission(),
  readProtected = () => readProtectedProcesses(guard.launcherPid ?? null),
  readRoot = () => readProjectsRoot(),
  searchCwd = event?.cwd ?? null,
} = {}) {
  return decidePolicy(event, guard, {
    admit,
    readProtected,
    shellCwd: searchCwd,
  }) ?? decideRecord(event, guard) ?? decideBroadSearch(event, searchCwd, readRoot);
}

/**
 * The tool record, after the run's own rules: a rule that explains the call better answers first.
 *
 * @param {{tool_name?: string, tool_input?: any}} event
 * @param {RunGuard} guard
 * @returns {string|null}
 */
function decideRecord(event, guard) {
  if (!guard.tools) return null;
  let refusal = recordRefusal(String(event?.tool_name ?? ''), event?.tool_input, guard.tools.record, guard.tools.provider);
  return refusal ? `${RUN_GUARD_MARK} ${refusal}` : null;
}

/**
 * A broad search (broad-search-guard.js). It is judged last and an error in it is no opinion, so it never takes the
 * place of the run's own rules.
 *
 * @param {{tool_name?: string, tool_input?: any}} event
 * @param {string|null} cwd
 * @param {() => string|null} readRoot
 * @returns {string|null}
 */
function decideBroadSearch(event, cwd, readRoot) {
  let tool = String(event?.tool_name ?? '');
  let input = event?.tool_input;
  if (!SHELL_TOOLS.includes(tool) && !SEARCH_TOOLS.includes(tool)) return null;
  try {
    let refusal = broadSearchRefusal({
      cwd,
      ...(SEARCH_TOOLS.includes(tool) ? { starts: searchToolStarts(tool, input) } : { command: input?.command }),
    }, readRoot);
    return refusal ? `${RUN_GUARD_MARK} ${refusal}` : null;
  } catch {
    return null;
  }
}

/**
 * The routing policy, access, process and stage rules of a run.
 *
 * @param {{tool_name?: string, tool_input?: any, cwd?: string}} event
 * @param {RunGuard} guard
 * @param {{admit: () => ReturnType<typeof evaluateHostAdmission>, readProtected: () => ReturnType<typeof readProtectedProcesses>, shellCwd: string|null}} options
 * @returns {string|null}
 */
function decidePolicy(event, guard, { admit, readProtected, shellCwd }) {
  let tool = String(event?.tool_name ?? '');
  let accessRefusal = decideAccess(tool, event?.tool_input, guard);
  if (accessRefusal) return accessRefusal;
  let folderRefusal = handedFolderRefusal(tool, event?.tool_input, guard.handedFolders, event?.cwd);
  if (folderRefusal) return `${RUN_GUARD_MARK} ${folderRefusal}`;
  let sharedRefusal = sharedCopyRefusal(tool, event?.tool_input, guard, event?.cwd);
  if (sharedRefusal) return `${RUN_GUARD_MARK} ${sharedRefusal}`;
  if (SHELL_TOOLS.includes(tool)) {
    let refusal = processStopRefusal(event?.tool_input?.command, readProtected);
    if (refusal) return `${RUN_GUARD_MARK} ${refusal}`;
  }
  if (tool.startsWith('mcp__')) {
    let target = mcpCallTarget(tool, event?.tool_input);
    if (target.name === BOARD_TOOL && (Object.hasOwn(target.args, 'gitMerge') || Object.hasOwn(target.args, 'gitPrepare'))) {
      if (guard.stage !== 'orchestrate' || guard.readOnly || guard.consultation || !guard.workItemId
        || guard.workItemId !== target.args.cardId || !PORTAL_SERVERS.has(target.server)) {
        return `${RUN_GUARD_MARK} Only the orchestrator of this card can prepare or request a merge in a writable turn.`;
      }
      let input = event.tool_input;
      if ((!validGitMergeCall(target.args) && !validGitPrepareCall(target.args))
        || (target.forwarded && (input.name !== BOARD_TOOL || Object.keys(input).length !== 2))) {
        return `${RUN_GUARD_MARK} Use commit_card with cardId, runId and exactly one of gitPrepare (number, head, base, optional receipt) `
          + 'or gitMerge (number, head, base, auditCardId).';
      }
      return null;
    }
    if (guard.stage !== 'orchestrate' && target.name === BOARD_TOOL && target.args.action === 'request_stage') {
      return `${RUN_GUARD_MARK} Only the orchestrate stage may request a stage.`;
    }
  }
  if (tool.startsWith('mcp__') && decomposeCarriesApproval(tool, event?.tool_input)) {
    return `${RUN_GUARD_MARK} A child card cannot carry modelAuthorization: only a person approves a model. A standing approval of the owner for the role (premiumRoles in the model routing) applies by itself; leave the field out, and report a missing one as a missing setting.`;
  }
  if (guard.workerRun && SHELL_TOOLS.includes(tool)) {
    let write = gitHistoryWrite(event?.tool_input?.command);
    if (write) {
      let hint = gitDeliveryHint(write);
      if (hint) return `${RUN_GUARD_MARK} Git history writes are refused in this run. ${hint}`;
      return `${RUN_GUARD_MARK} Git history writes (commit, push, merge, rebase, tag) are refused in this run: `
        + 'report the change in your answer, and the project orchestrator commits it through workflow_board commit_card.';
    }
  }
  if (guard.consultation) {
    return decideReadOnly(tool, event?.tool_input, guard) ?? decideConsultationTool(tool, event?.tool_input, guard.consultation, RUN_GUARD_MARK);
  }
  if (guard.operations && SHELL_TOOLS.includes(tool)) {
    // A read-only run first hears that a command writes; its tests then queue like every other.
    let refusal = (guard.readOnly && decideReadOnly(tool, event?.tool_input, guard, event?.cwd))
      || operationGuardRefusal(event?.tool_input?.command, RUN_GUARD_MARK, {
        ...guard.operations,
        cwd: shellCwd,
        single: Boolean(guard.readOnly) && !isAuditGuard(guard),
      });
    if (refusal) return refusal;
  }
  if (AGENT_TOOLS.has(tool)) {
    let refusal = decideSubagent(event?.tool_input, guard, admit);
    if (refusal) return refusal;
  }
  if (guard.readOnly) {
    if (guard.orchestrateOnly) {
      if (AGENT_TOOLS.has(tool)) return RUN_GUARD_MARK + ' A read-only orchestrator cannot delegate.';
      if (tool.startsWith('mcp__')) {
        let target = mcpCallTarget(tool, event?.tool_input);
        if (target.name === BOARD_TOOL && ['decompose', 'claim_files'].includes(target.args.action)) {
          return RUN_GUARD_MARK + ' A read-only orchestrator cannot order work or claim files.';
        }
      }
    }
    let refusal = decideReadOnly(tool, event?.tool_input, guard, event?.cwd);
    if (refusal || !guard.orchestrateOnly) return refusal;
  }
  if (!guard.orchestrateOnly) return null;
  let orchestrateOnly = `${RUN_GUARD_MARK} The ${guard.stage} stage plans and delegates; it does not execute.`;
  let redirect = 'Put the plan in your answer (the execute stage runs it) or create child cards with the workflow_board decompose action.';
  if (EDIT_TOOLS.includes(tool)) return `${orchestrateOnly} ${tool} is refused. ${redirect}`;
  if (SHELL_TOOLS.includes(tool) && !isReadOnlyCommand(event?.tool_input?.command)) {
    return `${orchestrateOnly} Only read-only shell commands run here. ${redirect}`;
  }
  if (tool.startsWith('mcp__') && !isReadOnlyMcpCall(tool, event?.tool_input)
    && !isPlanningRecordCall(tool, event?.tool_input, guard.workItemId)
    && !isOwnerAnswerCall(tool, event?.tool_input, guard.workItemId)
    && !isOwnCardTransitionCall(tool, event?.tool_input, guard.workItemId)
    && !(guard.stage === 'orchestrate' && isCardOrderingCall(tool, event?.tool_input, guard.workItemId))
    && !(guard.stage === 'orchestrate' && isOwnStageRequestCall(tool, event?.tool_input, guard.workItemId))
    && !(guard.stage === 'orchestrate' && isProposalCall(tool, event?.tool_input))
    && !(guard.stage === 'orchestrate' && isMainRightsCall(tool, event?.tool_input))
    && !isCommitDecisionCall(tool, event?.tool_input, guard.commitDecisionCardId)) {
    let order = guard.stage === 'orchestrate' && mcpCallTarget(tool, event?.tool_input).name === BOARD_TOOL
      ? ' Start or order a card with transition (cardId, toColumnId) or link_dependency (cardId, dependsOn), without other arguments.' : '';
    return `${orchestrateOnly} Only reading MCP tools run here. ${redirect}${order}`;
  }
  return null;
}

/**
 * Google access outside the hub (agent-access.js): a shell command that reaches Google directly, or a
 * shell command or MCP call naming a denied file.
 *
 * @param {string} tool
 * @param {object|undefined} input
 * @param {RunGuard} guard
 * @returns {string|null}
 */
function decideAccess(tool, input, guard) {
  if (SHELL_TOOLS.includes(tool)) {
    let refusal = googleShellRefusal(input?.command ?? input?.ws?.url, guard.access);
    return refusal ? `${RUN_GUARD_MARK} This shell command is refused: ${refusal}.` : null;
  }
  let denied = deniedIdIn(input, guard.access);
  if (denied) {
    return `${RUN_GUARD_MARK} ${tool} names ${denied}, a file outside every agent route (task trackers are read and written only by the Portal's intake and reporting path).`;
  }
  return null;
}

/**
 * A read-only run: no edit tool, no MCP write and no shell command that writes; reads and checks run
 * (the Portal's worktree check catches a write by the code a check runs). An audit's shell is open.
 *
 * @param {string} tool
 * @param {object|undefined} input
 * @param {RunGuard} guard
 * @param {string} [cwd] the run's working directory, as the hook reports it
 * @returns {string|null}
 */
function decideReadOnly(tool, input, guard, cwd) {
  let audit = isAuditGuard(guard);
  if (audit && tool === 'Write' && outsideCheckout(input?.file_path, cwd)) return null;
  let readOnly = `${RUN_GUARD_MARK} This ${guard.stage ?? 'review'} run is read-only.`;
  if (EDIT_TOOLS.includes(tool)) return `${readOnly} ${tool} is refused; report the change you would make in your answer.`;
  if (tool.startsWith('mcp__') && !isReadOnlyMcpCall(tool, input)) {
    return `${readOnly} Only reading MCP tools run here; report what should be written in your answer.`;
  }
  if (SHELL_TOOLS.includes(tool) && !audit && !isReadOnlyCheckCommand(input?.command)
    && !(guard.operations && isWrappedCheckCommand(input?.command, guard.operations.wrapper))) {
    return `${readOnly} Only reads and checks (tests, lint, type checks, git log and diff, Project Graph reads) run here, without redirections; report the change you would make in your answer.`
      + (guard.operations ? ` ${SINGLE_WRAPPED_CHECK}` : '');
  }
  return null;
}

/**
 * @param {string|undefined} file
 * @param {string|undefined} cwd
 * @returns {boolean} false when either is unknown
 */
function outsideCheckout(file, cwd) {
  if (!file || !cwd) return false;
  let relative = path.relative(cwd, path.resolve(cwd, file));
  return relative.split(path.sep)[0] === '..';
}

/**
 * An Agent call: a native sub-agent when its type, tier, the host load and the run's total allow it,
 * else a refusal that points to a managed child. The slot is claimed last, so a refused call uses none.
 *
 * @param {object|undefined} input
 * @param {RunGuard} guard
 * @param {() => ReturnType<typeof evaluateHostAdmission>} admit
 * @returns {string|null}
 */
function decideSubagent(input, guard, admit) {
  let decision = routeSubagentCall(input, guard.subagents);
  if (decision.route === 'managed') return `${RUN_GUARD_MARK} ${managedChildReason(decision, guard.subagents)}`;
  if (guard.subagents?.admission) {
    let admission = admit();
    if (!admission.admitted) {
      return `${RUN_GUARD_MARK} No new sub-agent now: ${admission.message} Continue the step in this session, or delegate it through the Portal.`;
    }
  }
  let slot = claimSubagentSlot(guard.slotDir, guard.subagents?.maxPerRun);
  if (!slot.claimed) {
    return `${RUN_GUARD_MARK} This run has started its ${slot.used} sub-agents. ${MANAGED_CHILD_HINT}`;
  }
  return null;
}

/**
 * The PreToolUse hook answer that refuses a call.
 *
 * @param {string} reason
 * @returns {object}
 */
export function denyOutput(reason) {
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  };
}

/**
 * Number of tool calls the guard refused in a run, from its stream events.
 *
 * @param {object[]} events
 * @returns {number}
 */
export function countGuardRefusals(events) {
  let refused = 0;
  for (let event of events) {
    if (event?.type !== 'user' || !Array.isArray(event.message?.content)) continue;
    for (let block of event.message.content) {
      if (block?.type !== 'tool_result' || !block.is_error) continue;
      let text = typeof block.content === 'string'
        ? block.content
        : (Array.isArray(block.content) ? block.content.map(part => part?.text ?? '').join('') : '');
      if (text.includes(RUN_GUARD_MARK)) refused += 1;
    }
  }
  return refused;
}

/**
 * The hook's answer for its raw input: a refusal, or null to allow. Fails closed: an event or a guard it
 * cannot read refuses the call (the hook is only configured on guarded runs).
 *
 * @param {string} input PreToolUse event JSON from stdin
 * @param {string|undefined} guardJson the run's guard from `AGENT_POOL_RUN_GUARD`
 * @returns {object|null}
 */
export function hookResponse(input, guardJson) {
  let guard;
  let event;
  try {
    guard = JSON.parse(guardJson ?? '');
    event = JSON.parse(input);
  } catch {
    guard = null;
  }
  if (!guard || typeof guard !== 'object' || !event || typeof event !== 'object') {
    return denyOutput(`${RUN_GUARD_MARK} The run guard could not read this tool call, so it is refused.`);
  }
  let suspended = suspendOutput(guard);
  if (suspended) return suspended;
  let reason = decideToolUse(event, guard);
  return reason ? denyOutput(reason) : wakeOutput(event, guard);
}

/**
 * The pending Portal wakes of a task, added to the context of the main agent's allowed tool call. A sub-agent
 * call (it carries `agent_id`) never takes a wake: the wake is for the orchestrating session.
 *
 * @param {object} event PreToolUse event
 * @param {RunGuard} guard
 * @returns {object|null}
 */
export function wakeOutput(event, guard) {
  if (event.agent_id) return null;
  let messages = takeWakes(guard.controlFile);
  if (!messages.length) return null;
  return {
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      additionalContext: `Message from the Portal while you work:\n\n${messages.join('\n\n')}`,
    },
  };
}

/**
 * The safe checkpoint of a suspended run: the next tool call is refused before it starts and the turn
 * ends (`continue: false`); the hook records that the checkpoint was reached next to the control file.
 *
 * @param {RunGuard} guard
 * @returns {object|null}
 */
export function suspendOutput(guard) {
  if (!guard.controlFile) return null;
  let request;
  try {
    request = JSON.parse(fs.readFileSync(guard.controlFile, 'utf8'));
  } catch {
    return null;
  }
  let reason = `${RUN_GUARD_MARK} Suspended at a safe checkpoint: ${request?.reason ?? 'the owner paused this task'}. Stop here; the task resumes this session later.`;
  try {
    fs.writeFileSync(`${guard.controlFile}${SUSPEND_REACHED_SUFFIX}`, JSON.stringify({
      at: Date.now(),
      reason: request?.reason ?? null,
    }));
  } catch { /* the stop itself still holds */ }
  return {
    continue: false,
    stopReason: reason,
    ...denyOutput(reason),
  };
}

async function runHook() {
  let input = '';
  for await (let chunk of process.stdin) input += chunk;
  let response = hookResponse(input, process.env[RUN_GUARD_ENV]);
  if (response) process.stdout.write(JSON.stringify(response));
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await runHook();
}

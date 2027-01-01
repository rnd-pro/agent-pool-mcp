/**
 * Which MCP tool calls only read, for the run guard's orchestrate-only and read-only runs (claude-run-guard.js): an MCP
 * call is judged by the tool it reaches (the Portal hub's `call_tool` by the tool it forwards). Shell commands are in
 * read-only-shell.js.
 *
 * @module agent-pool/runner/read-only-calls
 */

import { isProjectGraphMcpRead } from './project-graph-reads.js';
import { BOARD_TOOL } from './read-only-shell.js';

export { gitHistoryWrite, isReadOnlyCheckCommand, isReadOnlyCommand, isWrappedCheckCommand, readCommandResources } from './read-only-shell.js';

// MCP tools an orchestrate-only stage may call: reads by name, and the board actions that read or delegate.
const READ_ONLY_MCP_TOOL = /^(get|list|read|search|find|discover|describe|recall|download)(_|$)/;
// The Portal hub names the Google Workspace tools `google_<product>_<tool>`: judged by the Workspace tool.
const WORKSPACE_TOOL_PREFIX = /^google_(docs|drive|sheets)_/;
const BOARD_READ_OR_DELEGATE_ACTIONS = new Set([
  'help',
  'list_boards',
  'get_board',
  'queue',
  'recovery',
  'list_events',
  'decompose',
  // Records which files a card may change; the board decides who may ask for it.
  'claim_files',
  'copies',
]);
const CHILD_ITEM_KEYS = ['childItems', 'child_items', 'children', 'items', 'subtasks'];
const MODEL_APPROVAL_KEYS = ['modelAuthorization', 'model_authorization'];
const HUB_CALL_TOOL = 'call_tool';
export const PORTAL_SERVERS = new Set(['agent-portal', 'agent_portal_chat']);
const PLANNING_RECORD_PATCH_KEYS = new Set(['metadata', 'skillSelections', 'skill_selections']);
const PROPOSAL_ACTIONS = new Set([
  'list_proposals',
  'record_proposal',
  'revise_proposal',
]);
const MAIN_RIGHTS_TOOL = 'main_rights';
const MAIN_RIGHTS_ACTIONS = new Set([
  'list',
  'preview',
  'prepare',
  'apply',
  'undo',
]);
const COMMIT_DECISION_ACTIONS = new Set([
  'commit_review',
  'commit_card',
  'complete_card',
]);
const MERGE_CALL_KEYS = ['action', 'cardId', 'runId', 'gitMerge'];
const PREPARE_CALL_KEYS = ['action', 'cardId', 'runId', 'gitPrepare'];
const PULL_KEYS = ['number', 'head', 'base'];
const MERGE_KEYS = [...PULL_KEYS, 'auditCardId'];
const RECEIPT_KEYS = [...PULL_KEYS, 'receipt'];
const COMPACT_RECEIPT = /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{86}$/;
const FULL_SHA = /^[0-9a-f]{40}$/;

/**
 * Whether an MCP tool call only reads (or delegates through the workflow board). `mcp__<server>__<tool>`;
 * the hub's `call_tool` is judged by the tool and arguments it forwards. A Project Graph tool is judged by its action.
 *
 * @param {string} tool
 * @param {object} [input]
 * @returns {boolean}
 */
export function isReadOnlyMcpCall(tool, input = {}) {
  let name = String(tool).split('__').slice(2).join('__');
  let args = input && typeof input === 'object' ? input : {};
  if (name === HUB_CALL_TOOL) {
    name = String(args.name ?? '');
    args = args.arguments && typeof args.arguments === 'object' ? args.arguments : {};
  }
  if (name === BOARD_TOOL) return BOARD_READ_OR_DELEGATE_ACTIONS.has(String(args.action ?? ''));
  if (isProjectGraphMcpRead(name, String(args.action ?? ''))) return true;
  return READ_ONLY_MCP_TOOL.test(name.replace(WORKSPACE_TOOL_PREFIX, ''));
}

/**
 * Whether a `workflow_board` decompose call writes a model approval on a child card. Only a person writes one.
 *
 * @param {string} tool
 * @param {object} [input]
 * @returns {boolean}
 */
export function decomposeCarriesApproval(tool, input = {}) {
  let { name, args } = mcpCallTarget(tool, input);
  if (name !== BOARD_TOOL || args.action !== 'decompose') return false;
  return CHILD_ITEM_KEYS.flatMap(key => (Array.isArray(args[key]) ? args[key] : []))
    .some(child => child && typeof child === 'object' && MODEL_APPROVAL_KEYS.some(key => Object.hasOwn(child, key)));
}

/**
 * Whether an MCP call only records the orchestrator's planning on the card the run works on: `workflow_board`
 * `update_item` for that card, whose patch holds `metadata.roleChoice`, `metadata.modelChoice` and/or the top-level `skillSelections`
 * (`skill_selections` too) and nothing else. The hub's `call_tool` is judged by what it forwards.
 *
 * @param {string} tool
 * @param {object} [input]
 * @param {string|null} [workItemId] the card the run works on; no card means no planning record
 * @returns {boolean}
 */
export function isPlanningRecordCall(tool, input = {}, workItemId = null) {
  let target = mcpCallTarget(tool, input);
  if (target.name !== BOARD_TOOL || target.args.action !== 'update_item') return false;
  if (!workItemId || target.args.cardId !== workItemId) return false;
  let patch = target.args.patch && typeof target.args.patch === 'object' ? target.args.patch : {};
  let patchKeys = Object.keys(patch);
  if (patchKeys.length === 0 || patchKeys.some(key => !PLANNING_RECORD_PATCH_KEYS.has(key))) return false;
  if (!patchKeys.includes('metadata')) return true;
  let metadata = patch.metadata && typeof patch.metadata === 'object' ? patch.metadata : {};
  let metadataKeys = Object.keys(metadata);
  return metadataKeys.length > 0 && metadataKeys.every(key => key === 'roleChoice' || key === 'modelChoice');
}

/**
 * Whether an MCP call is the project orchestrator's answer to the owner on the card the run works on: `workflow_board`
 * `answer_owner` for `workItemId`. The hub's `call_tool` is judged by what it forwards.
 *
 * @param {string} tool
 * @param {object} [input]
 * @param {string|null} [workItemId] the card the run works on; no card means no owner answer
 * @returns {boolean}
 */
export function isOwnerAnswerCall(tool, input = {}, workItemId = null) {
  let target = mcpCallTarget(tool, input);
  if (target.name !== BOARD_TOOL || target.args.action !== 'answer_owner') return false;
  return Boolean(workItemId) && target.args.cardId === workItemId;
}

/**
 * Whether an MCP call moves the run's own card through the board's transition engine (`workflow_board` `transition`
 * for `workItemId`, e.g. routing it back to audit). The engine still gates the target column; other cards stay refused,
 * and so does a `force` transition, which would start an orchestration past the card's active run.
 *
 * @param {string} tool
 * @param {object} [input]
 * @param {string|null} [workItemId] the card the run works on; no card means no transition
 * @returns {boolean}
 */
export function isOwnCardTransitionCall(tool, input = {}, workItemId = null) {
  let target = mcpCallTarget(tool, input);
  if (target.name !== BOARD_TOOL || target.args.action !== 'transition' || target.args.force) return false;
  return Boolean(workItemId) && target.args.cardId === workItemId;
}

const ORDER_KEYS = {
  link_dependency: new Set(['action', 'boardId', 'cardId', 'runId', 'dependsOn']),
  transition: new Set(['action', 'boardId', 'cardId', 'runId', 'toColumnId', 'reason', 'expectedVersion']),
};

/**
 * Whether an MCP call has the shape of a card order on the Portal's `workflow_board`: a `link_dependency` or a
 * `transition` with known keys only, so a new argument or `force` cannot ride along unseen. The board resolves the run
 * from the verified task binding and decides which cards the run may order.
 *
 * @param {string} tool
 * @param {object} [input]
 * @param {string|null} [workItemId] the card the orchestrator run works on; no card means no order
 * @returns {boolean}
 */
export function isCardOrderingCall(tool, input = {}, workItemId = null) {
  let { server, name, args } = mcpCallTarget(tool, input);
  if (!PORTAL_SERVERS.has(server) || name !== BOARD_TOOL || !workItemId) return false;
  if (typeof args.cardId !== 'string' || !args.cardId) return false;
  if (args.runId !== undefined && (typeof args.runId !== 'string' || !args.runId.trim())) return false;
  if (Object.hasOwn(args, 'expectedVersion')
    && (args.action !== 'transition' || !Number.isSafeInteger(args.expectedVersion) || args.expectedVersion < 1)) return false;
  let keys = Object.hasOwn(ORDER_KEYS, args.action) ? ORDER_KEYS[args.action] : null;
  return Boolean(keys) && Object.keys(args).every(key => keys.has(key));
}

function hasExactKeys(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));
}

function validRecordId(value) {
  return typeof value === 'string' && /^[^\s/\p{Cc}]+$/u.test(value)
    && !['__proto__', 'constructor', 'prototype'].includes(value);
}

/**
 * @param {any} args
 * @param {string[]} keys
 * @returns {boolean}
 */
function validGitCall(args, keys) {
  return hasExactKeys(args, keys) && args.action === 'commit_card'
    && validRecordId(args.cardId) && validRecordId(args.runId);
}

/**
 * @param {any} pull
 * @returns {boolean}
 */
function validPull(pull) {
  let { number, head, base } = pull;
  return Number.isSafeInteger(number) && number > 0
    && typeof head === 'string' && FULL_SHA.test(head)
    && typeof base === 'string' && FULL_SHA.test(base) && head !== base;
}

/**
 * The shape shared by the run guard and the Portal. Only the Portal can verify the live turn,
 * project permissions, current revisions and independent audit.
 *
 * @param {any} args
 * @returns {boolean}
 */
export function validGitMergeCall(args) {
  return validGitCall(args, MERGE_CALL_KEYS) && hasExactKeys(args.gitMerge, MERGE_KEYS)
    && validPull(args.gitMerge) && validRecordId(args.gitMerge.auditCardId);
}

/**
 * Accept the compact receipt format only. The Portal verifies its signature and evidence.
 * @param {any} args
 * @returns {boolean}
 */
export function validGitPrepareCall(args) {
  if (!validGitCall(args, PREPARE_CALL_KEYS)) return false;
  let pull = args.gitPrepare;
  if (hasExactKeys(pull, PULL_KEYS)) return validPull(pull);
  return hasExactKeys(pull, RECEIPT_KEYS) && validPull(pull)
    && typeof pull.receipt === 'string' && pull.receipt.length <= 8192 && COMPACT_RECEIPT.test(pull.receipt);
}

/**
 * @param {string} tool
 * @param {object} [input]
 * @param {string|null} [cardId] the card the commit decision is open on; null when none is open
 * @returns {boolean}
 */
export function isCommitDecisionCall(tool, input = {}, cardId = null) {
  let target = mcpCallTarget(tool, input);
  if (Object.hasOwn(target.args, 'gitMerge') || Object.hasOwn(target.args, 'gitPrepare')) return false;
  if (target.name !== BOARD_TOOL || !COMMIT_DECISION_ACTIONS.has(String(target.args.action ?? ''))) return false;
  return Boolean(cardId) && target.args.cardId === cardId;
}

/**
 * Whether an MCP call notes an improvement proposal for the owner on the Portal's `workflow_board`. It changes no card
 * and starts no run; the Portal checks who calls and refuses it while the owner's switch is off.
 *
 * @param {string} tool
 * @param {object} [input]
 * @returns {boolean}
 */
export function isProposalCall(tool, input = {}) {
  let { server, name, args } = mcpCallTarget(tool, input);
  return PORTAL_SERVERS.has(server) && name === BOARD_TOOL && PROPOSAL_ACTIONS.has(String(args.action ?? ''));
}

/**
 * Whether an MCP call is a known step of the Portal's `main_rights` tool. The Portal accepts it only from the live MAIN
 * run and refuses and records every other orchestrator.
 *
 * @param {string} tool
 * @param {object} [input]
 * @returns {boolean}
 */
export function isMainRightsCall(tool, input = {}) {
  let { server, name, args } = mcpCallTarget(tool, input);
  return PORTAL_SERVERS.has(server) && name === MAIN_RIGHTS_TOOL
    && typeof args.action === 'string' && MAIN_RIGHTS_ACTIONS.has(args.action);
}

const REQUEST_STAGE_TESTING_MODES = new Set([
  'neutral',
  'none',
  'required',
]);

/**
 * @param {string} tool
 * @param {object} input
 * @param {string|null} workItemId
 * @returns {boolean}
 */
export function isOwnStageRequestCall(tool, input, workItemId) {
  let { server, name, args } = mcpCallTarget(tool, input);
  let required = ['action', 'cardId', 'runId', 'stage', 'plan'];
  if (!PORTAL_SERVERS.has(server) || name !== BOARD_TOOL || Array.isArray(args)) return false;
  let argKeys = Object.keys(args);
  if (!required.every(key => Object.hasOwn(args, key))) return false;
  if (argKeys.some(key => !required.includes(key) && key !== 'testingMode')) return false;
  if (Object.hasOwn(args, 'testingMode') && !REQUEST_STAGE_TESTING_MODES.has(args.testingMode)) return false;
  let nonblank = value => typeof value === 'string' && Boolean(value.trim());
  return nonblank(workItemId) && args.cardId === workItemId && args.action === 'request_stage'
    && nonblank(args.runId) && nonblank(args.plan) && ['execute', 'audit'].includes(args.stage);
}

/**
 * The tool an MCP call reaches: `mcp__<server>__<tool>`, the hub's `call_tool` by the tool it forwards.
 *
 * @param {string} tool
 * @param {object} [input]
 * @returns {{server: string, name: string, forwarded: boolean, args: object}}
 */
export function mcpCallTarget(tool, input = {}) {
  let [, server = '', ...rest] = String(tool).split('__');
  let name = rest.join('__');
  let args = input && typeof input === 'object' ? input : {};
  let forwarded = name === HUB_CALL_TOOL;
  if (forwarded) {
    name = String(args.name ?? '');
    args = args.arguments && typeof args.arguments === 'object' ? args.arguments : {};
  }
  return {
    server,
    name,
    forwarded,
    args,
  };
}

/**
 * @param {string} name a tool name as the hub forwards it
 * @returns {boolean} a Google Workspace tool of the hub
 */
export function isWorkspaceToolName(name) {
  return WORKSPACE_TOOL_PREFIX.test(name);
}

export { BOARD_TOOL };

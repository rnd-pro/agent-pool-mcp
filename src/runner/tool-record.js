/**
 * The tools one run can call, as the Agent Portal derived them for the task scope (agent-access.js TaskScope
 * `tools`): every tool connected to the hub, per CLI provider, with the layer that decides and its reason. The
 * record only narrows. The `--allowedTools` list, the run guard, the hub and the run context read it.
 *
 * @module agent-pool/runner/tool-record
 */

import { mcpCallTarget, PORTAL_SERVERS } from './read-only-calls.js';

export const TOOL_LAYERS = Object.freeze({
  RUN_GUARD: 'run_guard',
  ROLE_LIST: 'role_list',
  GOOGLE_SCOPE: 'google_scope',
});

const LAYER_LABELS = Object.freeze({
  [TOOL_LAYERS.RUN_GUARD]: 'the run guard of its stage',
  [TOOL_LAYERS.ROLE_LIST]: 'the allowed tools of its role in the resource group',
  [TOOL_LAYERS.GOOGLE_SCOPE]: 'the Google scope of the Portal',
});

const HUB_PREFIX = 'mcp__agent-portal__';
const HUB_SERVER = 'mcp__agent-portal';

/**
 * @typedef {object} ToolGroup tools of one provider with the same decision
 * @property {string} provider the CLI provider of the run
 * @property {boolean} callable
 * @property {string|null} layer the layer that decides, null when no layer has a rule
 * @property {string|null} reason
 * @property {string[]} names tool names as the hub lists them
 * @property {number} [count] how many tools the decision covers when they are not named: it is information, and no layer
 *   of the Portal applies it
 *
 * @typedef {object} ToolWarning
 * @property {string} code
 * @property {string} name the entry of the role list
 * @property {string|null} layer
 *
 * @typedef {object} ToolRecord
 * @property {ToolGroup[]} groups
 * @property {ToolWarning[]} warnings
 */

function text(value) {
  return typeof value === 'string' && value ? value : null;
}

/**
 * A tool record from untrusted input, or null.
 *
 * @param {any} value
 * @returns {ToolRecord|null}
 */
export function toolRecordOf(value) {
  if (!value || typeof value !== 'object' || !Array.isArray(value.groups)) return null;
  return {
    groups: value.groups
      .filter(group => text(group?.provider) && Array.isArray(group.names))
      .map(group => ({
        provider: group.provider,
        callable: group.callable === true,
        layer: text(group.layer),
        reason: text(group.reason),
        names: group.names.filter(text),
        ...(Number.isInteger(group.count) ? { count: group.count } : {}),
      })),
    warnings: (Array.isArray(value.warnings) ? value.warnings : [])
      .filter(warning => text(warning?.code) && text(warning.name))
      .map(warning => ({
        code: warning.code,
        name: warning.name,
        layer: text(warning.layer),
      })),
  };
}

/**
 * @param {ToolRecord|null|undefined} record
 * @returns {Array<{name: string, provider: string, callable: boolean, layer: string|null, reason: string|null}>}
 */
export function toolEntries(record) {
  return (record?.groups ?? []).flatMap(({ names, count, ...decision }) => names.map(name => ({
    name,
    ...decision,
  })));
}

/**
 * The decision that refuses a tool, or null. Without a provider the tool is refused only when every provider of
 * the record refuses it: the hub does not know which attempt of the run calls.
 *
 * @param {ToolRecord|null|undefined} record
 * @param {string} name tool name as the hub lists it
 * @param {string|null} [provider]
 * @returns {ToolGroup|null}
 */
export function refusedTool(record, name, provider = null) {
  let groups = (record?.groups ?? []).filter(group => (!provider || group.provider === provider) && group.names.includes(name));
  if (!groups.length || groups.some(group => group.callable)) return null;
  return groups[0];
}

/**
 * @param {string} name
 * @param {{layer: string|null, reason: string|null}} decision
 * @returns {string} the refusal, naming the layer
 */
export function toolRefusalText(name, { layer, reason }) {
  return `${name} is not available to this run. Refused by ${LAYER_LABELS[layer] ?? layer ?? 'the tool record'}: ${reason ?? 'no reason recorded'}. Another way to call it is refused as well; report what is missing in your answer.`;
}

/**
 * Whether an entry of an allowed tools list names a hub tool: exactly, by its server, or with a trailing wildcard.
 *
 * @param {string} entry
 * @param {string} name tool name as the hub lists it
 * @returns {boolean}
 */
export function listEntryNames(entry, name) {
  if (entry === HUB_SERVER || entry === `${HUB_PREFIX}*`) return true;
  if (entry.endsWith('*')) return entry.startsWith(HUB_PREFIX) && `${HUB_PREFIX}${name}`.startsWith(entry.slice(0, -1));
  return entry === `${HUB_PREFIX}${name}`;
}

/**
 * An allowed tools list without the hub tools the record refuses. An entry that names several tools becomes the
 * callable ones; every other entry stays as it is.
 *
 * @param {string[]} list
 * @param {ToolRecord|null|undefined} record
 * @param {string} provider
 * @returns {string[]}
 */
export function narrowedToolList(list, record, provider) {
  if (!record) return list;
  let entries = toolEntries(record).filter(entry => entry.provider === provider);
  return [...new Set(list.flatMap((item) => {
    let named = entries.filter(entry => listEntryNames(item, entry.name));
    if (!named.length) return [item];
    return named.filter(entry => entry.callable).map(entry => `${HUB_PREFIX}${entry.name}`);
  }))];
}

/**
 * Why the record refuses an MCP call of a run, or null. The hub's `call_tool` is judged by the tool it forwards too.
 *
 * @param {string} tool
 * @param {object|undefined} input
 * @param {ToolRecord|null|undefined} record
 * @param {string} provider
 * @returns {string|null}
 */
export function recordRefusal(tool, input, record, provider) {
  if (!record || !tool.startsWith('mcp__')) return null;
  let target = mcpCallTarget(tool, input);
  if (!PORTAL_SERVERS.has(target.server)) return null;
  let names = target.forwarded ? [tool.split('__').slice(2).join('__'), target.name] : [target.name];
  for (let name of names) {
    let refused = refusedTool(record, name, provider);
    if (refused) return toolRefusalText(name, refused);
  }
  return null;
}

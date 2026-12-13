/**
 * The run guard's rules for a consultation run (claude-run-guard.js), on top of its read-only rules: the
 * mode and resources the resource policy granted (consultation-modes.js) decide which reads run.
 * - advisory: no tool runs;
 * - investigative and review: file reads (`projectFiles`) under the consultation's checkout, shell reads
 *   by the resources they use (git, Project Graph, files; no checks, since a check runs code), the hub's
 *   Google tools (`teamMemory`, still checked by the hub against the initiator's task scope) and Project
 *   Graph reads (`projectGraph`). The board and trackers, sub-agents, web access and every other tool
 *   are refused.
 * A path outside the checkout, a home path or a shell variable is refused. A path the shell builds in
 * another way is not recognized; the read-only rules still hold for it.
 *
 * @module agent-pool/runner/consultation-guard
 */

import os from 'node:os';
import path from 'node:path';
import { BOARD_TOOL, isWorkspaceToolName, mcpCallTarget, readCommandResources } from './read-only-calls.js';

/**
 * @typedef {object} ConsultationGuard
 * @property {string} mode advisory | investigative | review
 * @property {string[]} resources granted resources (consultation-modes.js)
 * @property {string|null} root the checkout the consultation may read
 */

const FILE_TOOLS = new Set([
  'Read',
  'Glob',
  'Grep',
  'LS',
  'NotebookRead',
]);
const FILE_INPUTS = [
  'file_path',
  'path',
  'notebook_path',
];
const SHELL_RESOURCES = [
  'projectFiles',
  'git',
  'projectGraph',
];
const HUB_DISCOVERY = 'discover_tools';
const PROJECT_GRAPH_SERVER = 'project-graph';
const PATH_WORD = /(?:^|[\s=:'"(])(~[^\s'";|&)]*|\/[^\s'";|&)]*|\.\.(?:\/[^\s'";|&)]*)?)/g;

/**
 * The built-in tools a consultation run starts with (`--tools`): none for an advisory one.
 *
 * @param {ConsultationGuard} consultation
 * @returns {string}
 */
export function consultationBuiltInTools(consultation) {
  let tools = [];
  if (consultation.mode === 'advisory') return '';
  if (consultation.resources.includes('projectFiles')) tools.push('Read', 'Glob', 'Grep');
  if (consultation.resources.some(resource => SHELL_RESOURCES.includes(resource))) tools.push('Bash');
  return tools.join(',');
}

/**
 * @param {string} value
 * @param {string} root
 * @returns {boolean}
 */
function insideRoot(value, root) {
  let expanded = value.startsWith('~') ? path.join(os.homedir(), value.slice(1)) : value;
  let resolved = path.resolve(root, expanded);
  return resolved === root || resolved.startsWith(`${root}${path.sep}`);
}

/**
 * @param {string[]} values
 * @param {ConsultationGuard} consultation
 * @returns {string|null} the first path outside the checkout
 */
function outsidePath(values, consultation) {
  if (!consultation.root) return null;
  let root = path.resolve(consultation.root);
  return values.find(value => value && !insideRoot(value, root)) ?? null;
}

/**
 * Decide one tool call of a consultation run after the read-only rules allowed it. Null allows it.
 *
 * @param {string} tool
 * @param {object|undefined} input
 * @param {ConsultationGuard} consultation
 * @param {string} mark the run guard's mark
 * @returns {string|null}
 */
export function decideConsultationTool(tool, input, consultation, mark) {
  let label = `${mark} This ${consultation.mode} consultation`;
  let answer = 'answer from what you can read and say what you could not check';
  if (consultation.mode === 'advisory') {
    return `${label} runs no tools; answer from the context and proposal you were given and say what you could not check.`;
  }
  let needs = (resource) => consultation.resources.includes(resource)
    ? null
    : `${label} may not read ${resource} (granted: ${consultation.resources.join(', ') || 'none'}); ${answer}.`;

  if (FILE_TOOLS.has(tool)) {
    let refused = needs('projectFiles');
    if (refused) return refused;
    let values = FILE_INPUTS.map(key => input?.[key]).filter(value => typeof value === 'string');
    if (tool === 'Glob' && typeof input?.pattern === 'string' && /^[~/]/.test(input.pattern)) values.push(input.pattern);
    let outside = outsidePath(values, consultation);
    return outside ? `${label} reads only its checkout; ${outside} is outside it.` : null;
  }
  if (tool === 'Bash') {
    let command = String(input?.command ?? '');
    let used = readCommandResources(command);
    if (!used) return `${label} runs only reads in the shell: no checks, writes, board commands or command substitution; ${answer}.`;
    let missing = used.find(resource => !consultation.resources.includes(resource));
    if (missing) return needs(missing);
    if (consultation.root && command.includes('$')) return `${label} does not expand shell variables; name paths inside its checkout.`;
    let outside = outsidePath([...command.matchAll(PATH_WORD)].map(match => match[1].replace(/^['"]|['"]$/g, '')), consultation);
    return outside ? `${label} reads only its checkout; ${outside} is outside it.` : null;
  }
  if (tool.startsWith('mcp__')) {
    let target = mcpCallTarget(tool, input);
    if (target.name === BOARD_TOOL) return `${label} does not use the board: cards, trackers and delegation stay with the initiator and the Portal.`;
    if (isWorkspaceToolName(target.name)) return needs('teamMemory');
    if (target.server === PROJECT_GRAPH_SERVER || target.forwarded) {
      let refused = needs('projectGraph');
      if (refused) return refused;
      let outside = outsidePath(FILE_INPUTS.map(key => target.args?.[key]).filter(value => typeof value === 'string'), consultation);
      return outside ? `${label} reads only its checkout; ${outside} is outside it.` : null;
    }
    if (target.name === HUB_DISCOVERY) {
      return consultation.resources.some(resource => resource === 'teamMemory' || resource === 'projectGraph')
        ? null
        : needs('projectGraph');
    }
    return `${label} may not call ${target.name || tool}; ${answer}.`;
  }
  return `${label} may not use ${tool}; ${answer}.`;
}

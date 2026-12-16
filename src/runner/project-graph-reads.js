/**
 * The Project Graph actions and CLI commands a read-only run may use. An action or command missing here writes files,
 * changes the rules or the cache, or is not known; the run guard refuses it (read-only-calls.js).
 *
 * @module agent-pool/runner/project-graph-reads
 */

const PROJECT_GRAPH_MCP_READ_ACTIONS = {
  navigate: [
    'expand',
    'deps',
    'usages',
    'call_chain',
    'sub_projects',
  ],
  analyze: [
    'dead_code',
    'similar_functions',
    'complexity',
    'large_files',
    'outdated_patterns',
    'undocumented',
  ],
  testing: [
    'pending',
    'summary',
  ],
  filters: [
    'get',
  ],
  jsdoc: [
    'check_consistency',
    'check_types',
    'generate',
  ],
  docs: [
    'get',
    'check_stale',
    'validate_contracts',
  ],
  compact: [
    'compact_file',
    'get_mode',
  ],
  db: [
    'schema',
    'table_usage',
    'dead_tables',
  ],
  graph_metadata: [
    'get',
    'validate',
  ],
};

const PROJECT_GRAPH_CLI_READS = new Set([
  'config',
  'skeleton',
  'expand',
  'deps',
  'usages',
  'pending',
  'summary',
  'filters',
  'instructions',
  'undocumented',
  'deadcode',
  'jsdoc',
  'similar',
  'complexity',
  'largefiles',
  'outdated',
  'jsdoc-check',
  'types',
  'compress',
  'docs',
  'mode',
  'validate-ctx',
]);

/**
 * @param {string} tool a Project Graph MCP tool name, e.g. `navigate`
 * @param {string} action the tool's `action` argument
 * @returns {boolean}
 */
export function isProjectGraphMcpRead(tool, action) {
  return Object.hasOwn(PROJECT_GRAPH_MCP_READ_ACTIONS, tool) && PROJECT_GRAPH_MCP_READ_ACTIONS[tool].includes(action);
}

/**
 * @param {string|undefined} command the CLI command word, e.g. `usages`
 * @returns {boolean}
 */
export function isProjectGraphCliRead(command) {
  return PROJECT_GRAPH_CLI_READS.has(command);
}

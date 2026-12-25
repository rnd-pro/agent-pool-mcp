/**
 * Google Workspace access of agent runs outside the Portal hub (P3). With the Portal's agent scope on
 * (`plugins["google-workspace"].agentScope.enabled` in the portal config), an agent reaches Google files only
 * through the hub's Google tools, which check every call against the route's task scope and keep the task
 * trackers with the Portal's intake and reporting path. The run guard then also refuses:
 * - shell commands that reach Google directly: Google API hosts, the Google client libraries and the Google
 *   command line tools (gcloud, gsutil, ...);
 * - any shell command or MCP call that names a denied file (the task trackers, `agentScope.deny.files`);
 * and the run starts without the Google credentials of the user's profile (an empty gcloud config, no
 * application default credentials). A script on disk that calls Google by itself, or an encoded command,
 * is not recognized: that part is measured only.
 * The denied files stay denied for a working role (TaskScope `working`) while the agent scope is off.
 *
 * @module agent-pool/runner/agent-access
 */

import fs from 'node:fs';
import path from 'node:path';
import { capabilityGrantOf } from '../capabilities/grant.js';
import { readPortalConfig } from '../runtime/paths.js';
import { consultationLayerOf } from './consultation-modes.js';
import { sharedCopyScopeOf } from './shared-copy-guard.js';
import { toolRecordOf } from './tool-record.js';

/**
 * @typedef {object} AgentAccess
 * @property {boolean} enforced the Portal's agent scope is on
 * @property {string[]} deniedIds Google file ids no agent run may name
 * @property {boolean} [working] the run of a working role: deniedIds hold also while the agent scope is off
 */

export const GOOGLE_HOSTS = /\b(?:[a-z0-9-]+\.)*googleapis\.com\b|\b(?:docs|drive|sheets|script)\.google\.com\b|\baccounts\.google\.com\/o\/oauth2\b/i;
const GOOGLE_LIBRARIES = /\bgoogleapiclient\b|\bgoogle\.oauth2\b|\bgoogle-auth\b|@googleapis\/|\brequire\(\s*['"]googleapis['"]\s*\)|from\s+['"]googleapis['"]/i;
const GOOGLE_CLIS = new Set([
  'gcloud',
  'gsutil',
  'bq',
  'gam',
  'gws',
  'gdrive',
  'clasp',
]);
const CREDENTIAL_ENV = [
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_OAUTH_ACCESS_TOKEN',
  'CLOUDSDK_AUTH_ACCESS_TOKEN_FILE',
  'CLOUDSDK_AUTH_CREDENTIAL_FILE_OVERRIDE',
];
const MIN_ID_LENGTH = 10;

/**
 * Spreadsheet ids of the task trackers in the portal config (`plugins["tracker-queue"]`).
 *
 * @param {object} config portal config
 * @returns {string[]}
 */
export function trackerSpreadsheetIds(config = {}) {
  let plugin = config?.plugins?.['tracker-queue'];
  let sources = [
    plugin?.source,
    ...(Array.isArray(plugin?.sources) ? plugin.sources : []),
  ];
  return sources.map(source => source?.spreadsheetId).filter(id => typeof id === 'string' && id);
}

/**
 * The access policy of agent runs from the portal config.
 *
 * @param {object} config portal config
 * @param {{working?: boolean}} [run] whether the run belongs to a working role
 * @returns {AgentAccess}
 */
export function agentAccessFromConfig(config = {}, { working = false } = {}) {
  let scope = config?.plugins?.['google-workspace']?.agentScope ?? {};
  if (scope.enabled !== true && !working) {
    return {
      enforced: false,
      deniedIds: [],
    };
  }
  let denied = new Set(Array.isArray(scope.deny?.files) ? scope.deny.files.map(String) : []);
  if (scope.deny?.trackerSources !== false) {
    for (let id of trackerSpreadsheetIds(config)) denied.add(id);
  }
  return {
    enforced: scope.enabled === true,
    deniedIds: [...denied].filter(id => id.length >= MIN_ID_LENGTH),
  };
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @param {{working?: boolean}} [run]
 * @returns {AgentAccess}
 */
export function readAgentAccess(env = process.env, run = {}) {
  return agentAccessFromConfig(readPortalConfig(env), run);
}

/**
 * The denied file id a value names anywhere (a command, an MCP call's arguments), or null.
 *
 * @param {unknown} value
 * @param {AgentAccess|null|undefined} access
 * @returns {string|null}
 */
export function deniedIdIn(value, access) {
  if (!(access?.enforced || access?.working) || !access.deniedIds?.length) return null;
  let text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  return access.deniedIds.find(id => text.includes(id)) ?? null;
}

/**
 * Why a shell command may not run under the access policy, or null.
 *
 * @param {string} command
 * @param {AgentAccess|null|undefined} access
 * @returns {string|null}
 */
export function googleShellRefusal(command, access) {
  let text = String(command ?? '');
  let denied = deniedIdIn(text, access);
  if (denied) return `it names ${denied}, a file outside every agent route (task trackers are read and written only by the Portal's intake and reporting path)`;
  if (!access?.enforced) return null;
  if (GOOGLE_HOSTS.test(text) || GOOGLE_LIBRARIES.test(text)) {
    return 'it calls Google directly; Google files are reached only through the Portal hub\'s Google tools, which apply the task\'s scope';
  }
  let names = text.split(/&&|\|\||[;|&\n()]/).map(part => part.trim().split(/\s+/)[0]).filter(Boolean);
  let cli = names.map(name => path.basename(name)).find(name => GOOGLE_CLIS.has(name));
  if (cli) return `${cli} reaches Google directly; Google files are reached only through the Portal hub's Google tools`;
  return null;
}

/**
 * Environment of a run under the access policy: no Google credentials from the user's profile.
 *
 * @param {AgentAccess|null|undefined} access
 * @param {string|null} runDir a directory removed with the run
 * @returns {Record<string, string|undefined>}
 */
export function accessEnv(access, runDir) {
  if (!access?.enforced) return {};
  let env = Object.fromEntries(CREDENTIAL_ENV.map(key => [key, undefined]));
  if (runDir) {
    let gcloud = path.join(runDir, 'gcloud');
    fs.mkdirSync(gcloud, { recursive: true });
    env.CLOUDSDK_CONFIG = gcloud;
  }
  return env;
}

/**
 * The resolved scope of one task (schema `task-scope/v1`): built once by the Portal at intake and used by
 * every route of the task. The hub checks its Google calls against it (the per-task secret carries it), the
 * run guard denies its files in shell and MCP calls, and a consultation inherits it read-only.
 *
 * @typedef {object} TaskScope
 * @property {'task-scope/v1'} schema
 * @property {boolean} enforced the Portal's agent scope was on when the task was resolved
 * @property {string|null} role
 * @property {string|null} stage
 * @property {string|null} projectId
 * @property {string|null} workItemId
 * @property {string|null} [commitDecisionCardId] the card whose audit PASSED and waits for the orchestrator's commit decision
 * @property {string[]} taskFiles Google files and folders the task links to
 * @property {{files: string[], folders: string[]}} allow
 * @property {string[]} write Google products the route may write
 * @property {string[]} deny Google files no route of the task may name
 * @property {boolean} readOnly
 * @property {boolean} working the run of a working role: not MAIN, an audit, a consultation or a chat of the owner
 * @property {boolean|null} [linkedOnly] the metadata and download tools reach only `releasedFiles`; null in a scope written
 *   before the field existed
 * @property {string[]} [releasedFiles] the `taskFiles` whose link has a trusted source; none in a scope without the field
 * @property {ToolRecord|null} [tools] the tools of the run (tool-record.js); it binds a working role
 * @property {ReadFolder[]} [folders] local folders the run may read besides its working directory
 * @property {import('./shared-copy-guard.js').SharedCopyScope|null} [sharedCopy] the checkout the run shares with other cards
 * @property {boolean} revisionGuard
 * @property {string} fingerprint
 * @property {string|null} [parentFingerprint] the initiator's scope of a consultation
 * @property {import('./consultation-modes.js').ConsultationLayer|null} [consultation] the task layer of its
 *   consultations' modes and resources (consultation-modes.js)
 * @property {import('../capabilities/grant.js').CapabilityGrant|null} [capabilities] the capabilities the task
 *   may invoke through the hub (capabilities/grant.js); a read-only holder keeps the read ones only
 */

/**
 * @typedef {import('./tool-record.js').ToolRecord} ToolRecord
 *
 * @typedef {object} ReadFolder
 * @property {string} path
 * @property {boolean} handedOver a folder handed over to the card: links out of it and writes into it are refused
 */

export const TASK_SCOPE_SCHEMA = 'task-scope/v1';

function stringList(value) {
  return Array.isArray(value) ? value.filter(item => typeof item === 'string' && item) : [];
}

function readFolders(value) {
  return (Array.isArray(value) ? value : [])
    .filter(folder => typeof folder?.path === 'string' && folder.path)
    .map(folder => ({
      path: folder.path,
      handedOver: folder.handedOver === true,
    }));
}

/**
 * A task scope from untrusted input (tool arguments, the secret store), or null.
 *
 * @param {unknown} value
 * @returns {TaskScope|null}
 */
export function taskScopeOf(value) {
  let scope = /** @type {any} */ (value);
  if (!scope || typeof scope !== 'object' || scope.schema !== TASK_SCOPE_SCHEMA || typeof scope.fingerprint !== 'string') return null;
  return {
    schema: TASK_SCOPE_SCHEMA,
    enforced: scope.enforced === true,
    role: typeof scope.role === 'string' ? scope.role : null,
    stage: typeof scope.stage === 'string' ? scope.stage : null,
    projectId: typeof scope.projectId === 'string' ? scope.projectId : null,
    workItemId: typeof scope.workItemId === 'string' ? scope.workItemId : null,
    commitDecisionCardId: typeof scope.commitDecisionCardId === 'string' ? scope.commitDecisionCardId : null,
    taskFiles: stringList(scope.taskFiles),
    allow: {
      files: stringList(scope.allow?.files),
      folders: stringList(scope.allow?.folders),
    },
    write: scope.readOnly === true ? [] : stringList(scope.write),
    deny: stringList(scope.deny),
    readOnly: scope.readOnly === true,
    working: scope.working === true,
    linkedOnly: typeof scope.linkedOnly === 'boolean' ? scope.linkedOnly : null,
    releasedFiles: stringList(scope.releasedFiles),
    tools: toolRecordOf(scope.tools),
    folders: readFolders(scope.folders),
    sharedCopy: sharedCopyScopeOf(scope.sharedCopy),
    revisionGuard: scope.revisionGuard !== false,
    fingerprint: scope.fingerprint,
    parentFingerprint: typeof scope.parentFingerprint === 'string' ? scope.parentFingerprint : null,
    consultation: consultationLayerOf(scope.consultation),
    capabilities: capabilityGrantOf(scope.capabilities, { readOnly: scope.readOnly === true }),
  };
}

/**
 * The access policy of a run with a task scope: its denied files together with those of the current
 * config (a later deny only tightens), enforced when either is.
 *
 * @param {TaskScope|null} scope
 * @param {AgentAccess} [current] the config's policy now
 * @returns {AgentAccess}
 */
export function accessOfTaskScope(scope, current = readAgentAccess(process.env, { working: scope?.working === true })) {
  if (!scope) return current;
  return {
    enforced: scope.enforced || current.enforced,
    deniedIds: [...new Set([
      ...scope.deny,
      ...current.deniedIds,
    ])].filter(id => id.length >= MIN_ID_LENGTH),
    ...(scope.working ? {
      working: true,
    } : {}),
  };
}

/**
 * The scope of a consultation: the initiator's task scope, read-only, on the consult stage.
 *
 * @param {TaskScope|null} scope
 * @param {string} role the peer's slug
 * @returns {TaskScope|null}
 */
export function consultationScope(scope, role) {
  if (!scope) return null;
  return {
    ...scope,
    role,
    stage: 'consult',
    write: [],
    readOnly: true,
    working: false,
    linkedOnly: false,
    tools: null,
    folders: [],
    parentFingerprint: scope.fingerprint,
    fingerprint: `${scope.fingerprint}:consult`,
  };
}

import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { accessOfTaskScope, agentAccessFromConfig, consultationScope, googleShellRefusal, taskScopeOf } from '../src/runner/agent-access.js';
import { claudeRunControls, claudeRunGuard, decideToolUse, hookMatchers } from '../src/runner/claude-run-guard.js';
import { narrowedToolList, recordRefusal, refusedTool } from '../src/runner/tool-record.js';

const TRACKER = 'tracker-sheet-0000000001';
const CONFIG = {
  plugins: {
    'google-workspace': {
      agentScope: {
        enabled: false,
      },
    },
    'tracker-queue': {
      source: {
        spreadsheetId: TRACKER,
      },
    },
  },
};
const GROUPS = [
  {
    provider: 'claude',
    callable: true,
    layer: null,
    reason: null,
    names: ['google_docs_read_doc', 'call_tool'],
  },
  {
    provider: 'claude',
    callable: false,
    layer: 'role_list',
    reason: 'the role does not name it',
    names: ['google_docs_search', 'delegate_task'],
  },
  {
    provider: 'codex',
    callable: true,
    layer: null,
    reason: null,
    names: ['google_docs_read_doc', 'call_tool', 'google_docs_search', 'delegate_task'],
  },
];

function scopeOf(changes = {}) {
  return taskScopeOf({
    schema: 'task-scope/v1',
    fingerprint: 'f1',
    enforced: false,
    stage: 'execute',
    role: 'backend-engineer',
    deny: [TRACKER],
    working: true,
    tools: {
      groups: GROUPS,
    },
    ...changes,
  });
}

function guardOf(scope, options = {}) {
  return claudeRunGuard({
    stage: scope.stage,
    access: accessOfTaskScope(scope, agentAccessFromConfig(CONFIG, {
      working: scope.working,
    })),
    operations: null,
    scope,
    ...options,
  });
}

function decide(guard, tool_name, tool_input = {}, cwd = '/work/checkout') {
  return decideToolUse({
    tool_name,
    tool_input,
    cwd,
  }, guard, {
    readProtected: () => [],
    readRoot: () => null,
  });
}

describe('tool record of a run', () => {
  it('refuses a tool the record refuses, directly and through call_tool, and names the layer', () => {
    let guard = guardOf(scopeOf());
    for (let [tool, input] of [
      ['mcp__agent-portal__google_docs_search', {}],
      ['mcp__agent-portal__call_tool', { name: 'google_docs_search', arguments: {} }],
    ]) {
      assert.match(decide(guard, tool, input), /google_docs_search is not available .* allowed tools of its role/, tool);
    }
    assert.equal(decide(guard, 'mcp__agent-portal__google_docs_read_doc', { documentId: 'x' }), null);
    assert.equal(decide(guardOf(scopeOf(), { provider: 'codex' }), 'mcp__agent-portal__google_docs_search'), null);
    assert.ok(hookMatchers(guard).includes('mcp__.*'));
  });

  it('refuses for every provider only what each of them refuses', () => {
    let { tools } = scopeOf();
    assert.equal(refusedTool(tools, 'google_docs_search'), null);
    assert.equal(refusedTool({ ...tools, groups: tools.groups.slice(0, 2) }, 'google_docs_search').layer, 'role_list');
    assert.equal(refusedTool(tools, 'not_connected', 'claude'), null);
    assert.equal(recordRefusal('mcp__other__google_docs_search', {}, tools, 'claude'), null);
  });

  it('narrows an allowed tools list and never adds to it', () => {
    let { tools } = scopeOf();
    let narrowed = list => narrowedToolList(list, tools, 'claude');
    assert.deepEqual(narrowed(['Bash', 'mcp__agent-portal__google_docs_read_doc', 'mcp__agent-portal__google_docs_search']), ['Bash', 'mcp__agent-portal__google_docs_read_doc']);
    assert.deepEqual(narrowed(['mcp__agent-portal__google_docs_*']), ['mcp__agent-portal__google_docs_read_doc']);
    assert.deepEqual(narrowed(['mcp__agent-portal']), ['mcp__agent-portal__google_docs_read_doc', 'mcp__agent-portal__call_tool']);
    assert.deepEqual(narrowed([]), []);
    assert.deepEqual(narrowedToolList(['mcp__agent-portal__google_docs_search'], null, 'claude'), ['mcp__agent-portal__google_docs_search']);
  });

  it('binds working roles only: a read-only run and a consultation carry no binding record', () => {
    let audit = scopeOf({
      stage: 'audit',
      readOnly: true,
    });
    assert.equal(audit.working, false);
    assert.equal(guardOf(audit, { readOnly: true }).tools, undefined);
    let consult = consultationScope(scopeOf(), 'peer-reviewer');
    assert.equal(consult.working, false);
    assert.equal(consult.tools, null);
  });
});

describe('denied files with the agent scope off', () => {
  it('stay denied for a working role and unchanged for the others', () => {
    let working = guardOf(scopeOf());
    assert.match(decide(working, 'mcp__agent-portal__google_docs_read_doc', { documentId: TRACKER }), /outside every agent route/);
    assert.match(decide(working, 'Bash', { command: `grep ${TRACKER} notes.txt` }), /outside every agent route/);
    assert.equal(googleShellRefusal('gcloud auth list', working.access), null, 'only the deny list outlives the switch');
    for (let scope of [scopeOf({ stage: 'audit', readOnly: true }), consultationScope(scopeOf(), 'peer-reviewer'), scopeOf({ stage: null, working: false })]) {
      let access = accessOfTaskScope(scope, agentAccessFromConfig(CONFIG));
      assert.equal(googleShellRefusal(`grep ${TRACKER} notes.txt`, access), null);
    }
  });

  it('takes a tracker configured after the scope was resolved', () => {
    let access = accessOfTaskScope(scopeOf({ deny: [] }), agentAccessFromConfig(CONFIG, { working: true }));
    assert.deepEqual(access.deniedIds, [TRACKER]);
  });
});

describe('folders handed over to a card', () => {
  let root;
  let folder;
  let checkout;

  beforeEach(() => {
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'handed-folder-')));
    folder = path.join(root, 'handed');
    checkout = path.join(root, 'checkout');
    for (let dir of [folder, checkout, path.join(root, 'private')]) fs.mkdirSync(dir);
    fs.writeFileSync(path.join(folder, 'notes.md'), 'notes');
    fs.writeFileSync(path.join(root, 'private', 'secret.md'), 'secret');
    fs.symlinkSync(path.join(root, 'private'), path.join(folder, 'out'));
    fs.symlinkSync(folder, path.join(checkout, 'in'));
  });

  afterEach(() => fs.rmSync(root, {
    recursive: true,
    force: true,
  }));

  function guard(options = {}) {
    return guardOf(scopeOf({
      folders: [{
        path: folder,
        handedOver: true,
      }],
    }), options);
  }

  it('can be read, and a link out of them cannot', () => {
    assert.equal(decide(guard(), 'Read', { file_path: path.join(folder, 'notes.md') }, checkout), null);
    assert.match(decide(guard(), 'Read', { file_path: path.join(folder, 'out', 'secret.md') }, checkout), /link that leaves/);
    assert.match(decide(guard(), 'Grep', { path: path.join(folder, 'out'), pattern: 'x' }, checkout), /link that leaves/);
    assert.ok(hookMatchers(guard()).includes('Read'));
  });

  it('cannot be written, by a file tool, through a link into them or by a shell command that names them', () => {
    for (let file_path of [path.join(folder, 'new.md'), 'in/new.md', `../${path.basename(folder)}/new.md`]) {
      assert.match(decide(guard(), 'Write', { file_path }, checkout), /nothing may be written/, file_path);
    }
    assert.equal(decide(guard(), 'Write', { file_path: 'mine.md' }, checkout), null);
    for (let command of [`echo x > ${folder}/new.md`, `rm -r ${folder}`, `cd ${folder} && touch new.md`]) {
      assert.match(decide(guard(), 'Bash', { command }, checkout), /only read-only shell commands/, command);
    }
    assert.equal(decide(guard(), 'Bash', { command: `cat ${folder}/notes.md` }, checkout), null);
  });

  it('hold for an audit too, which may write elsewhere outside its checkout', () => {
    let audit = claudeRunGuard({
      stage: 'audit',
      readOnly: true,
      access: {
        enforced: false,
        deniedIds: [],
      },
      operations: null,
      scope: scopeOf({
        readOnly: true,
        folders: [{
          path: folder,
          handedOver: true,
        }],
      }),
    });
    assert.match(decide(audit, 'Write', { file_path: path.join(folder, 'new.md') }, checkout), /nothing may be written/);
    assert.equal(decide(audit, 'Write', { file_path: path.join(root, 'report.md') }, checkout), null);
  });

  it('reach the hook of the run', () => {
    let { env } = claudeRunControls(guard());
    assert.deepEqual(JSON.parse(env.AGENT_POOL_RUN_GUARD).handedFolders, [folder]);
  });
});

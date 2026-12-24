import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { openCodePermissionsForRun } from '../src/runner/opencode-runner.js';

const ENV_KEYS = [
  'AGENT_PORTAL_CONFIG_DIR',
  'PORTAL_CONFIG_DIR',
  'AGENT_PORTAL_MEMORY_ROOT',
  'AGENT_POOL_DEPTH',
  'AGENT_POOL_AVAILABILITY_FILE',
  'AGENT_POOL_ADMISSION',
  'AGENT_POOL_PROVIDERS',
  'AGENT_POOL_MODEL_ROUTING',
  'PORTAL_MCP_URL',
  'PORTAL_MODE',
  'PATH',
];

describe('launch of an audit and the mode text of a run', () => {
  let previous = {};
  let root;
  let project;
  let launches;
  let callTool;

  function writePolicy(modelRouting) {
    fs.writeFileSync(path.join(root, 'agent-portal.json'), JSON.stringify({ agentPortal: { modelRouting } }));
  }

  /** @param {object} args @returns {Promise<{mode: string, prompt: string, model: string}>} the stub CLI's launch */
  async function launch(args) {
    fs.rmSync(launches, { force: true });
    let response = await callTool('delegate_task', {
      cwd: project,
      prompt: 'review the change',
      context_mode: 'off',
      ...args,
    });
    assert.ok(!response.isError, response.content[0].text);
    let deadline = Date.now() + 10_000;
    // The file exists before its first line is complete.
    let written = () => (fs.existsSync(launches) ? fs.readFileSync(launches, 'utf8') : '');
    while (!written().includes('\n') && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
    let argv = JSON.parse(written().split('\n')[0]);
    return {
      mode: argv[argv.indexOf('--permission-mode') + 1],
      prompt: argv[argv.indexOf('-p') + 1],
      model: argv[argv.indexOf('--model') + 1],
    };
  }

  before(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'audit-launch-test-'));
    project = path.join(root, 'project');
    launches = path.join(root, 'launches.log');
    let bin = path.join(root, 'bin');
    fs.mkdirSync(project);
    fs.mkdirSync(bin);
    fs.writeFileSync(path.join(bin, 'claude'), [
      `#!${process.execPath}`,
      `require('node:fs').appendFileSync(${JSON.stringify(launches)}, JSON.stringify(process.argv.slice(2)) + '\\n');`,
      'console.log(JSON.stringify({ type: \'result\', subtype: \'success\', result: \'ok\', num_turns: 1 }));',
    ].join('\n'), { mode: 0o755 });
    for (let key of ENV_KEYS) {
      previous[key] = process.env[key];
      if (key !== 'PATH') delete process.env[key];
    }
    Object.assign(process.env, {
      AGENT_PORTAL_CONFIG_DIR: root,
      PORTAL_CONFIG_DIR: root,
      AGENT_PORTAL_MEMORY_ROOT: path.join(root, 'memory'),
      AGENT_POOL_AVAILABILITY_FILE: path.join(root, 'availability.json'),
      AGENT_POOL_ADMISSION: 'off',
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    });
    writePolicy({ readOnlyStages: ['audit'] });
    let { createServer } = await import('../src/server.js');
    let handler = createServer()._requestHandlers.get('tools/call');
    let { setNotifyCallback } = await import('../src/tools/results.js');
    setNotifyCallback(null);
    callTool = (name, args) => handler({ method: 'tools/call', params: { name, arguments: args } }, {});
  });

  after(() => {
    for (let [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, { recursive: true, force: true });
  });

  it('runs commands in a read-only audit although the card or group asks for plan mode, on the same model', async () => {
    let audit = await launch({ stage: 'audit', approval_mode: 'plan' });
    assert.equal(audit.mode, 'bypassPermissions');
    assert.match(audit.prompt, /\[Agent Mode: AUDIT\].*builds, tests, browser checks/);
    let plain = await launch({ stage: 'audit' });
    assert.equal(audit.model, plain.model);
    let research = await launch({ stage: 'execute', approval_mode: 'plan', read_only: true });
    assert.equal(research.mode, 'plan', 'only the audit opens its shell');
  });

  it('keeps the owner\'s tool ceiling of the audit stage', async () => {
    writePolicy({ readOnlyStages: ['audit'], toolCeilings: { stages: { audit: 'plan' } } });
    let audit = await launch({ stage: 'audit', approval_mode: 'plan' });
    writePolicy({ readOnlyStages: ['audit'] });
    assert.equal(audit.mode, 'plan');
    assert.match(audit.prompt, /\[Agent Mode: PLAN\]/);
  });

  it('does not tell an auto_edit run that its shell commands wait for approval', async () => {
    let { mode, prompt } = await launch({ stage: 'execute', approval_mode: 'auto_edit' });
    assert.equal(mode, 'acceptEdits');
    assert.doesNotMatch(prompt, /require approval/);
    assert.match(prompt, /run shell commands/);
  });

  it('keeps an OpenCode run in plan mode from writing', () => {
    let { edit, bash } = openCodePermissionsForRun({ approvalMode: 'plan', stage: 'delegate' });
    assert.deepEqual([edit, bash], ['deny', 'deny']);
  });

  it('gives OpenCode the process rules in execute and audit runs', () => {
    for (let run of [{ stage: 'execute' }, { runGuard: { stage: 'audit', readOnly: true } }]) {
      let { bash } = openCodePermissionsForRun(run);
      assert.equal(bash['pkill*'], 'deny');
      assert.equal(bash['kill *lsof*'], 'deny');
      assert.equal(bash[`kill *${process.pid}*`], 'deny');
      assert.equal(bash['*'], 'allow');
    }
  });
});

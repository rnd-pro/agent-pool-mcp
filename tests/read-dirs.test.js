import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { readDirRefusal, readDirRules } from '../src/runner/read-dirs.js';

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

describe('read directories of a run', () => {
  let previous = {};
  let root;
  let project;
  let card;
  let launches;
  let callTool;

  function delegate(args) {
    fs.rmSync(launches, {
      force: true,
    });
    return callTool('delegate_task', {
      cwd: project,
      prompt: 'review the files',
      context_mode: 'off',
      stage: 'orchestrate',
      ...args,
    });
  }

  /** @returns {Promise<string[]>} the arguments of the stub CLI's launch */
  async function launchedArguments() {
    let deadline = Date.now() + 10_000;
    while (!fs.existsSync(launches) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 20));
    return JSON.parse(fs.readFileSync(launches, 'utf8').split('\n')[0]);
  }

  before(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'read-dirs-test-'));
    project = path.join(root, 'project');
    card = path.join(root, 'card');
    launches = path.join(root, 'launches.log');
    let bin = path.join(root, 'bin');
    for (let dir of [project, card, bin]) fs.mkdirSync(dir);
    for (let name of ['claude', 'agy']) {
      fs.writeFileSync(path.join(bin, name), [
        `#!${process.execPath}`,
        `require('node:fs').appendFileSync(${JSON.stringify(launches)}, JSON.stringify(process.argv.slice(2)) + '\\n');`,
        'console.log(JSON.stringify({ type: \'result\', subtype: \'success\', result: \'ok\', num_turns: 1 }));',
      ].join('\n'), {
        mode: 0o755,
      });
    }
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
      AGENT_POOL_PROVIDERS: 'claude,antigravity',
      PATH: `${bin}${path.delimiter}${process.env.PATH}`,
    });
    let { createServer } = await import('../src/server.js');
    let handler = createServer()._requestHandlers.get('tools/call');
    let { setNotifyCallback } = await import('../src/tools/results.js');
    setNotifyCallback(null);
    callTool = (name, args) => handler({
      method: 'tools/call',
      params: {
        name,
        arguments: args,
      },
    }, {});
  });

  after(() => {
    for (let [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(root, {
      recursive: true,
      force: true,
    });
  });

  it('names an absolute directory in a read rule and refuses what a rule cannot name', () => {
    assert.deepEqual(readDirRules(['/work/card one/']), ['Read(//work/card one/**)']);
    assert.deepEqual(readDirRules(null), []);
    assert.equal(readDirRefusal('/work/card one'), null);
    for (let dir of ['card', './card', '~/card', '', null]) assert.match(readDirRefusal(dir), /not an absolute path/, String(dir));
    for (let dir of ['/work/*', '/work/c?rd', '/work/[card]', '/work/{a,b}', '/work/card)', '/work/a\\b', '/work/a\nb']) {
      assert.match(readDirRefusal(dir), /pattern characters/, dir);
    }
    assert.match(readDirRefusal('/work/..'), /root/);
  });

  it('gives a run a read rule for the directory and no additional working directory', async () => {
    let response = await delegate({
      provider: 'claude',
      read_dirs: [card],
    });
    assert.ok(!response.isError, response.content[0].text);
    assert.deepEqual(response.structuredContent.readDirs, {
      dirs: [card],
      applied: true,
    });
    let args = await launchedArguments();
    let settings = JSON.parse(args[args.indexOf('--settings') + 1]);
    assert.deepEqual(settings.permissions, {
      allow: [`Read(/${card}/**)`],
    });
    assert.ok(settings.hooks.PreToolUse, 'the run guard stays in the same settings');
    assert.equal(args.includes('--add-dir'), false);
    assert.ok(args[args.indexOf('-p') + 1].startsWith(`[Read directories] You may read these directories, and only read them:\n  - ${card}`));
  });

  it('starts a working role with its allowed tools narrowed by the record, and another run with its own list', async () => {
    let allowed_tools = ['google_docs_read_doc', 'google_docs_search'].map(name => `mcp__agent-portal__${name}`);
    for (let working of [true, false]) {
      let response = await delegate({
        provider: 'claude',
        allowed_tools,
        access_scope: {
          schema: 'task-scope/v1',
          fingerprint: 'f1',
          stage: 'orchestrate',
          working,
          tools: {
            groups: [{
              provider: 'claude',
              callable: false,
              layer: 'google_scope',
              reason: 'nothing is linked',
              names: ['google_docs_search'],
            }],
          },
        },
      });
      assert.ok(!response.isError, response.content[0].text);
      let args = await launchedArguments();
      assert.equal(args.includes(allowed_tools[0]), true);
      assert.equal(args.includes(allowed_tools[1]), !working, `working=${working}`);
    }
  });

  it('adds no rule to a run without the argument', async () => {
    let response = await delegate({
      provider: 'claude',
    });
    assert.ok(!response.isError, response.content[0].text);
    assert.equal(Object.hasOwn(response.structuredContent, 'readDirs'), false);
    let args = await launchedArguments();
    assert.equal(Object.hasOwn(JSON.parse(args[args.indexOf('--settings') + 1]), 'permissions'), false);
  });

  it('refuses a directory it cannot limit to reading before anything starts', async () => {
    for (let read_dirs of [['card'], [`${card}/*`], ['/'], card]) {
      let response = await delegate({
        provider: 'claude',
        read_dirs,
      });
      assert.equal(response.isError, true);
      assert.match(response.content[0].text, /read_dirs/);
    }
    assert.equal(fs.existsSync(launches), false);
  });

  it('keeps the directory from Antigravity and says so', async () => {
    let response = await delegate({
      provider: 'antigravity',
      read_dirs: [card],
    });
    assert.ok(!response.isError, response.content[0].text);
    assert.match(response.content[0].text, /Read directories\*\*: ignored, antigravity/);
    assert.equal(response.structuredContent.readDirs.applied, false);
    let args = await launchedArguments();
    assert.equal(args.some(arg => arg.includes(card)), false);
    assert.ok(args.some(arg => arg.includes('Refused by the CLI permission layer of antigravity')), 'the run reads it before any tool call');
  });
});

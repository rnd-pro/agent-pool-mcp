// How delegated runs and consultations of every provider end, with stub CLIs through the MCP handler.
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadConfig, resetConfig } from '../src/runner/config.js';
import { createServer } from '../src/server.js';
import { consultPeer } from '../src/tools/consult.js';
import { createGroup } from '../src/tools/groups.js';
import { getTask } from '../src/tools/results.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'run-outcomes-'));
const CODEX = {
  provider: 'codex',
  model: 'gpt-5.5',
};
const CLAUDE = {
  provider: 'claude',
  model: 'claude-sonnet-5-5',
};
const PREVIOUS = {
  PATH: process.env.PATH,
  AGENT_POOL_PROVIDERS: process.env.AGENT_POOL_PROVIDERS,
};

const print = (...events) => events.map(event => `console.log(${JSON.stringify(JSON.stringify(event))});`).join('\n');
const HOLD = 'setInterval(() => {}, 1000);';
const KILLED = "setTimeout(() => process.kill(process.pid, 'SIGKILL'), 50);";

function stub(name, body) {
  fs.writeFileSync(path.join(ROOT, name), `#!${process.execPath}\n${body}\n`, {
    mode: 0o755,
  });
}

async function until(read, label) {
  let deadline = Date.now() + 15_000;
  while (!read()) {
    assert.ok(Date.now() < deadline, `timed out: ${label}`);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}

describe('the end of a run', () => {
  let handler;

  before(() => {
    process.env.PATH = `${ROOT}${path.delimiter}${PREVIOUS.PATH}`;
    process.env.AGENT_POOL_PROVIDERS = 'claude,codex,opencode,kimi,antigravity';
    handler = createServer()._requestHandlers.get('tools/call');
  });

  beforeEach(() => {
    resetConfig();
    loadConfig().limits = { ...loadConfig().limits };
  });

  after(() => {
    for (let [name, value] of Object.entries(PREVIOUS)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    resetConfig();
    fs.rmSync(ROOT, {
      recursive: true,
      force: true,
    });
  });

  function call(name, args) {
    return handler({
      method: 'tools/call',
      params: {
        name,
        arguments: args,
      },
    }, {});
  }

  async function start(...profiles) {
    createGroup(ROOT, {
      name: 'outcomes',
      profiles,
    });
    let response = await call('delegate_task', {
      cwd: ROOT,
      prompt: 'go',
      context_mode: 'off',
      resource_group: 'outcomes',
    });
    assert.ok(response.structuredContent?.taskId, response.content[0].text);
    return response.structuredContent.taskId;
  }

  async function run(...profiles) {
    let task = getTask(await start(...profiles));
    await until(() => task.status !== 'running', 'the task ended');
    return task;
  }

  let fallbacks = task => task.liveEvents.filter(event => event.type === 'provider_fallback').length;

  it('goes on to the next profile after a bootstrap stall only when the run did nothing', async () => {
    loadConfig().limits.bootstrapTimeout = 0.5;
    let turn = {
      type: 'event_msg',
      payload: {
        type: 'task_started',
      },
    };
    for (let [body, next] of [['', 1], [print({ type: 'session_meta' }), 1], [print(turn), 0], ["process.stdout.write('{\"type\":');", 0]]) {
      stub('codex', body + HOLD);
      let task = await run(CODEX, { provider: 'mock' });
      assert.equal(fallbacks(task), next, body);
      assert.equal(task.status, next ? 'done' : 'error', body);
      if (!next) assert.match(task.error, /bootstrap stalled/);
    }
  });

  it('ends a failed consultation as an error with its reason, and keeps an empty answer as it is', async () => {
    let consult = profile => consultPeer({
      ...profile,
      cwd: ROOT,
      context: 'Shop',
      proposal: 'Pack the orders',
      wait: true,
    }, ROOT);
    let broken = "process.stderr.write('Error: broken setup\\n'); process.exitCode = 1;";
    for (let [name, profile] of [['claude', CLAUDE], ['codex', CODEX]]) {
      stub(name, broken);
      let answer = await consult(profile);
      assert.equal(answer.structuredContent?.status, 'error', answer.content[0].text);
      assert.match(answer.structuredContent.error, /broken setup/);
      assert.equal(answer.isError, true);
    }
    stub('claude', print({
      type: 'result',
      result: '',
      is_error: false,
    }));
    assert.equal((await consult(CLAUDE)).structuredContent.status, 'done');
  });
});

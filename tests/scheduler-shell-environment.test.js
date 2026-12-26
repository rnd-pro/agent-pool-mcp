// The scheduler daemon as a process of its own, with a stub codex: what its steps see of the installation's paths.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { RUN_HOST_ENV } from '../src/runtime/harness-isolation.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'scheduler-shell-'));
const PROJECT = path.join(ROOT, 'project');
const BIN = path.join(ROOT, 'bin');
const STATE = path.join(ROOT, 'live-state');
const PROFILE = path.join(ROOT, 'live-profile');

async function until(read, label) {
  let deadline = Date.now() + 20_000;
  for (;;) {
    let value = read();
    if (value) return value;
    assert.ok(Date.now() < deadline, `timed out: ${label}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

describe('steps of the scheduler daemon', () => {
  let previous = { ...process.env };
  let pipeline;
  let scheduler;

  before(async () => {
    for (let dir of [PROJECT, BIN, STATE, PROFILE]) fs.mkdirSync(dir);
    Object.assign(process.env, {
      PATH: `${BIN}${path.delimiter}${process.env.PATH}`,
      AGENT_PORTAL_MEMORY_ROOT: path.join(ROOT, 'memory'),
      AGENT_POOL_ADMISSION: 'off',
      AGENT_POOL_PROVIDERS: 'claude,codex',
      PORTAL_STATE_DIR: STATE,
      AGENT_POOL_PROFILE_DIR: PROFILE,
      CODEX_HOME: path.join(PROFILE, 'codex'),
      CLAUDE_CONFIG_DIR: path.join(PROFILE, 'claude'),
    });
    // Never the installed CLI, whatever a step is routed to.
    fs.writeFileSync(path.join(BIN, 'claude'), '#!/bin/sh\nexit 1\n', {
      mode: 0o755,
    });
    fs.writeFileSync(path.join(BIN, 'codex'), `#!${process.execPath}
require('node:fs').writeFileSync(${JSON.stringify(path.join(ROOT, 'codex.json'))}, JSON.stringify({ args: process.argv.slice(2), env: process.env }));
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'done' } }));
`, {
      mode: 0o755,
    });
    pipeline = await import('../src/scheduler/pipeline.js');
    scheduler = await import('../src/scheduler/scheduler.js');
  });

  after(async () => {
    // The daemon is this test's own.
    let { pid } = scheduler.getDaemonStatus(PROJECT);
    if (pid) process.kill(pid, 'SIGTERM');
    await until(() => !scheduler.getDaemonStatus(PROJECT).running, 'the daemon stopped');
    for (let name of Object.keys(process.env)) {
      if (!(name in previous)) delete process.env[name];
    }
    Object.assign(process.env, previous);
    fs.rmSync(ROOT, {
      recursive: true,
      force: true,
    });
  });

  /** Runs one step and returns what the program it started recorded. */
  async function recorded(step, name) {
    let { path: definition } = pipeline.createPipeline(PROJECT, {
      name,
      steps: [{
        name,
        trigger: 'start',
        ...step,
      }],
    });
    // A shell step is written into the definition by hand: createPipeline does not take one.
    let written = JSON.parse(fs.readFileSync(definition, 'utf8'));
    Object.assign(written.steps[0], step);
    fs.writeFileSync(definition, JSON.stringify(written));
    let file = path.join(ROOT, `${name}.json`);
    let { runId } = pipeline.runPipeline(PROJECT, name);
    await until(() => fs.existsSync(file) && fs.statSync(file).size
      || pipeline.getRun(PROJECT, runId).status === 'failed', `the ${name} step ran`);
    assert.ok(fs.existsSync(file), JSON.stringify(pipeline.getRun(PROJECT, runId).steps));
    return JSON.parse(await until(() => {
      let text = fs.readFileSync(file, 'utf8');
      return text.trim().endsWith('}') && text;
    }, 'the record is complete'));
  }

  it('a shell step gets no path of the installation, only the reference', async () => {
    let env = await recorded({
      type: 'execution_node',
      command: `"${process.execPath}" -p 'JSON.stringify(process.env)' > "${path.join(ROOT, 'shell.json')}"`,
    }, 'shell');
    let naming = Object.entries(env).filter(([, value]) => value.includes(STATE) || value.includes(PROFILE));
    assert.deepEqual(naming.map(([name]) => name), []);
    assert.ok(env[RUN_HOST_ENV]);
    assert.equal(env.PIPELINE_STEP, 'shell');
  });

  it('a Codex step keeps the paths and empties them for its shells', async () => {
    let { args, env } = await recorded({
      provider: 'codex',
      prompt: 'Say hi',
    }, 'codex');
    for (let name of ['PORTAL_STATE_DIR', 'AGENT_POOL_PROFILE_DIR', 'CODEX_HOME']) {
      assert.equal(env[name], process.env[name]);
      assert.ok(args.includes(`shell_environment_policy.set.${name}=""`), name);
    }
    assert.equal(env.CLAUDE_CONFIG_DIR, undefined);
    assert.ok(env[RUN_HOST_ENV]);
  });
});

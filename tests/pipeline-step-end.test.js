// How pipeline steps end in the scheduler daemon, with shell steps only.
import { after, afterEach, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { bounceBack, cancelRun, createPipeline, getRun, runPipeline } from '../src/scheduler/pipeline.js';
import { ensureDaemon, getDaemonStatus, stopDaemon } from '../src/scheduler/scheduler.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeline-step-end-'));

async function until(read, label) {
  let deadline = Date.now() + 20_000;
  while (!read()) {
    assert.ok(Date.now() < deadline, `timed out: ${label}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

describe('the end of a pipeline step', () => {
  let previous = {
    AGENT_POOL_ADMISSION: process.env.AGENT_POOL_ADMISSION,
    AGENT_PORTAL_MEMORY_ROOT: process.env.AGENT_PORTAL_MEMORY_ROOT,
  };
  let project;

  before(() => {
    process.env.AGENT_POOL_ADMISSION = 'off';
    process.env.AGENT_PORTAL_MEMORY_ROOT = path.join(ROOT, 'memory');
  });

  afterEach(async () => {
    await endDaemon();
  });

  after(() => {
    for (let [name, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(ROOT, {
      recursive: true,
      force: true,
    });
  });

  // The daemon is this test's own: one for each project folder.
  async function endDaemon() {
    stopDaemon(project);
    await until(() => !getDaemonStatus(project).running, 'the daemon stopped');
  }

  function start(commands, triggers = {}) {
    project = fs.mkdtempSync(path.join(ROOT, 'project-'));
    let steps = Object.entries(commands).map(([name, command]) => ({
      name,
      trigger: triggers[name] ?? 'start',
      type: 'execution_node',
      prompt: command,
      count: name === 'pair' ? 2 : 1,
    }));
    let { path: definition } = createPipeline(project, {
      name: 'ends',
      steps,
      onError: 'continue',
    });
    let written = JSON.parse(fs.readFileSync(definition, 'utf8'));
    written.steps.forEach((step, index) => Object.assign(step, steps[index], { command: steps[index].prompt }));
    fs.writeFileSync(definition, JSON.stringify(written));
    let { runId } = runPipeline(project, 'ends');
    return {
      runId,
      step: name => getRun(project, runId).steps[name],
    };
  }

  it('counts a signal as a failure, also of one of two parallel processes', async () => {
    let { step } = start({
      good: 'exit 0',
      killed: 'kill -9 $$',
      pair: 'if [ "$AGENT_INDEX" = 1 ]; then kill -9 $$; fi',
    });
    await until(() => ['good', 'killed', 'pair'].every(name => step(name).completedAt), 'the steps ended');
    assert.equal(step('good').status, 'success');
    assert.equal(step('killed').status, 'failed');
    assert.match(step('killed').error, /SIGKILL/);
    assert.equal(step('pair').status, 'failed');
  });

  it('counts an exit no daemon saw as a failure', async () => {
    let { step } = start({ lost: 'sleep 2' });
    await until(() => step('lost').pid, 'the step runs');
    await endDaemon();
    await new Promise(resolve => setTimeout(resolve, 2500));
    ensureDaemon(project);
    await until(() => step('lost').completedAt, 'the step ended');
    assert.equal(step('lost').status, 'failed');
    assert.match(step('lost').error, /without a known exit code/);
  });

  it('lets a step succeed after the process of a bounced attempt was stopped', async () => {
    let first = path.join(ROOT, 'first');
    let { runId, step } = start({
      bounced: `if [ -e "${first}" ]; then sleep 1; else touch "${first}"; sleep 60; fi`,
    });
    await until(() => fs.existsSync(first) && step('bounced').pid, 'the step runs');
    assert.equal(bounceBack(project, 'bounced', 'again', runId).success, true);
    await until(() => step('bounced').completedAt, 'the second attempt ended');
    assert.equal(step('bounced').status, 'success', step('bounced').error);
  });

  it('forgets how the caller of a bounce ended when it runs again', async () => {
    let first = path.join(ROOT, 'caller');
    let bounced = path.join(ROOT, 'bounced');
    let { runId, step } = start({
      target: 'sleep 0.2',
      caller: `if [ -e "${first}" ]; then exit 0; fi; touch "${first}"; while [ ! -e "${bounced}" ]; do sleep 0.1; done; kill -9 $$`,
    }, { caller: { type: 'on_complete', step: 'target' } });
    await until(() => fs.existsSync(first) && step('caller').pid, 'the caller runs');
    assert.equal(bounceBack(project, 'target', 'again', runId).success, true);
    await until(() => step('caller').status === 'waiting_bounce', 'the caller waits');
    fs.writeFileSync(bounced, '');
    await until(() => step('caller').completedAt, 'the caller ended');
    assert.equal(step('caller').status, 'success', step('caller').error);
    assert.equal(step('caller').exitCode, 0);
    assert.equal(step('caller').error, null);
  });

  it('keeps a cancelled step cancelled', async () => {
    let { runId, step } = start({ cancelled: 'sleep 60' });
    await until(() => step('cancelled').pid, 'the step runs');
    assert.equal(cancelRun(project, runId), true);
    await until(() => getRun(project, runId).status !== 'running', 'the run ended');
    assert.equal(step('cancelled').status, 'cancelled');
  });
});

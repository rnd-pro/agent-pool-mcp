// The scheduler daemon as a process of its own, with a stub claude, while the limit of one model is used up.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { recordProviderObservation } from '../src/runner/provider-availability.js';
import { createPipeline, getRun, runPipeline } from '../src/scheduler/pipeline.js';
import { addSchedule, getDaemonStatus, listSchedules, stopDaemon } from '../src/scheduler/scheduler.js';
import { createGroup } from '../src/tools/groups.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'scheduler-model-limit-'));
const PROJECT = path.join(ROOT, 'project');
const LAUNCHES = path.join(ROOT, 'launches.log');
const HAIKU = 'claude-haiku-4-5';
const SONNET = 'claude-sonnet-5-5';

async function until(read, label) {
  let deadline = Date.now() + 20_000;
  while (!read()) {
    assert.ok(Date.now() < deadline, `timed out: ${label}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

describe('a used-up limit of one model in the scheduler', () => {
  let previous = { ...process.env };

  before(() => {
    fs.mkdirSync(PROJECT);
    Object.assign(process.env, {
      PATH: `${ROOT}${path.delimiter}${process.env.PATH}`,
      AGENT_PORTAL_MEMORY_ROOT: path.join(ROOT, 'memory'),
      AGENT_POOL_AVAILABILITY_FILE: path.join(ROOT, 'availability.json'),
      AGENT_POOL_ADMISSION: 'off',
      AGENT_POOL_PROVIDERS: 'claude',
    });
    fs.writeFileSync(path.join(ROOT, 'claude'), `#!${process.execPath}
require('node:fs').appendFileSync(${JSON.stringify(LAUNCHES)}, process.argv[process.argv.indexOf('--model') + 1] + '\\n');
console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'ok', num_turns: 1 }));
`, {
      mode: 0o755,
    });
  });

  after(async () => {
    // The daemon is this test's own.
    stopDaemon(PROJECT);
    await until(() => !getDaemonStatus(PROJECT).running, 'the daemon stopped');
    for (let name of Object.keys(process.env)) {
      if (!(name in previous)) delete process.env[name];
    }
    Object.assign(process.env, previous);
    fs.rmSync(ROOT, {
      recursive: true,
      force: true,
    });
  });

  it('holds the schedules and steps of that model and of no named model, and starts the others', async () => {
    recordProviderObservation('claude', {
      limit: {
        type: 'usage_limit_opus',
        until: Date.now() + 3 * 3_600_000,
      },
    });
    createGroup(PROJECT, {
      name: 'haiku',
      provider: 'claude',
      model: HAIKU,
    });
    createGroup(PROJECT, {
      name: 'rotating',
      rotation_mode: 'round_robin',
      profiles: [
        { provider: 'claude', model: HAIKU },
        { provider: 'claude', model: 'claude-opus-5-5' },
      ],
    });
    createPipeline(PROJECT, {
      name: 'steps',
      steps: [
        { name: 'haiku', prompt: 'p', provider: 'claude', model: HAIKU, trigger: 'start' },
        { name: 'group', prompt: 'p', group: 'haiku', trigger: 'start' },
        { name: 'rotating', prompt: 'p', group: 'rotating', trigger: 'start' },
      ],
    });
    // Written in one go, before the daemon that this starts can read any of it.
    let { runId } = runPipeline(PROJECT, 'steps');
    let ids = Object.fromEntries([SONNET, 'claude-opus-5-5', 'Opus', undefined].map(model => [model, addSchedule(PROJECT, {
      prompt: 'p',
      cron: '* * * * *',
      provider: 'claude',
      model,
    }).scheduleId]));
    let schedule = model => listSchedules(PROJECT).find(({ id }) => id === ids[model]);
    let step = name => getRun(PROJECT, runId).steps[name];

    await until(() => Object.keys(ids).every(model => schedule(model).lastRun), 'the schedules were due');
    assert.equal(schedule(SONNET).deferredSince ?? null, null);
    for (let model of ['claude-opus-5-5', 'Opus', undefined]) assert.ok(schedule(model).deferredSince, `${model} waits`);
    await until(() => ['haiku', 'group'].every(name => step(name).status !== 'pending'), 'the steps started');
    await until(() => fs.existsSync(LAUNCHES) && fs.readFileSync(LAUNCHES, 'utf8').trim().split('\n').length >= 3, 'the runs started');
    assert.equal(step('rotating').status, 'pending');
    assert.deepEqual([...new Set(fs.readFileSync(LAUNCHES, 'utf8').trim().split('\n'))].sort(), [HAIKU, SONNET]);
  });
});

// One scheduler daemon as a process of its own, with a stub claude, while the limit of one model is used up.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { recordProviderObservation } from '../src/runner/provider-availability.js';
import { getProjectStatePath } from '../src/runtime/paths.js';
import { createPipeline, getRun, runPipeline } from '../src/scheduler/pipeline.js';
import { getScheduledResults, readSchedules } from '../src/scheduler/scheduler.js';
import { createGroup, getGroupNextProfile } from '../src/tools/groups.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'scheduler-model-limit-'));
const PROJECT = path.join(ROOT, 'project');
const LAUNCHES = path.join(ROOT, 'launches.log');
const HAIKU = 'claude-haiku-5-5';
const SONNET = 'claude-sonnet-5-5';
const OPUS = 'claude-opus-5-5';

async function until(read, label) {
  let deadline = Date.now() + 20_000;
  while (!read()) {
    assert.ok(Date.now() < deadline, `timed out: ${label}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('a used-up limit of one model in the scheduler', () => {
  let previous = { ...process.env };
  let daemonPid = null;

  before(() => {
    fs.mkdirSync(PROJECT);
    let approval = {
      approvedBy: 'owner',
      reason: 'test',
    };
    Object.assign(process.env, {
      PATH: `${ROOT}${path.delimiter}${process.env.PATH}`,
      AGENT_PORTAL_MEMORY_ROOT: path.join(ROOT, 'memory'),
      AGENT_POOL_AVAILABILITY_FILE: path.join(ROOT, 'availability.json'),
      AGENT_POOL_ADMISSION: 'off',
      AGENT_POOL_PROVIDERS: 'claude',
      AGENT_POOL_MODEL_ROUTING: JSON.stringify({
        allowPremium: true,
        premiumStages: {
          schedule: approval,
          pipeline: approval,
        },
        stages: {
          schedule: 'routine',
          pipeline: 'routine',
        },
        models: {
          claude: {
            routine: HAIKU,
          },
        },
      }),
    });
    fs.writeFileSync(path.join(ROOT, 'claude'), `#!${process.execPath}
require('node:fs').appendFileSync(${JSON.stringify(LAUNCHES)}, process.argv[process.argv.indexOf('--model') + 1] + '\\n');
console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'ok', num_turns: 1 }));
`, {
      mode: 0o755,
    });
  });

  after(async () => {
    if (daemonPid) {
      process.kill(daemonPid, 'SIGTERM');
      await until(() => !isAlive(daemonPid), 'the daemon stopped');
    }
    for (let name of Object.keys(process.env)) {
      if (!(name in previous)) delete process.env[name];
    }
    Object.assign(process.env, previous);
    fs.rmSync(ROOT, {
      recursive: true,
      force: true,
    });
  });

  let limit = type => recordProviderObservation('claude', {
    limit: {
      type,
      until: Date.now() + 3 * 3_600_000,
    },
  });
  let pipeline = (name, steps) => {
    createPipeline(PROJECT, {
      name,
      steps: steps.map(step => ({
        prompt: 'p',
        trigger: 'start',
        ...step,
      })),
    });
    let { runId } = runPipeline(PROJECT, name);
    return step => getRun(PROJECT, runId).steps[step];
  };

  /** Runs a pipeline, which starts the only daemon of this test, and waits for its PID. */
  async function startWithDaemon(name, steps) {
    let step = pipeline(name, steps);
    let pidFile = getProjectStatePath(PROJECT, 'scheduler.pid');
    await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8'), 'the daemon runs');
    daemonPid = Number(fs.readFileSync(pidFile, 'utf8'));
    return step;
  }

  it('holds only the schedules and steps whose route picks that model', async () => {
    limit('usage_limit_opus');
    let rotating = (name, ...models) => createGroup(PROJECT, {
      name,
      rotation_mode: 'round_robin',
      profiles: models.map(model => ({
        provider: 'claude',
        model,
      })),
    });
    createGroup(PROJECT, {
      name: 'haiku',
      provider: 'claude',
      model: HAIKU,
    });
    rotating('one-free', OPUS, HAIKU);
    rotating('none-free', OPUS, 'claude-opus-5-6');
    // Written before the daemon starts: addSchedule would start one for each of them.
    let schedules = {
      sonnet: SONNET,
      opus: OPUS,
      alias: 'Opus',
      unnamed: null,
      default: 'default',
      auto: 'auto',
      refused: 'claude-unknown-9',
    };
    let scheduleFile = getProjectStatePath(PROJECT, 'schedule.json');
    fs.mkdirSync(path.dirname(scheduleFile), {
      recursive: true,
    });
    fs.writeFileSync(scheduleFile, JSON.stringify(Object.entries(schedules).map(([id, model]) => ({
      id,
      prompt: 'p',
      cron: '* * * * *',
      provider: 'claude',
      model,
      cwd: PROJECT,
      approvalMode: 'yolo',
      lastRun: null,
    }))));
    let step = await startWithDaemon('steps', [
      { name: 'none-free', group: 'none-free' },
      { name: 'haiku', provider: 'claude', model: HAIKU },
      { name: 'unnamed' },
      { name: 'group', group: 'haiku' },
      { name: 'one-free', group: 'one-free' },
    ]);

    await until(() => readSchedules(PROJECT).every(({ lastRun }) => lastRun), 'the schedules were due');
    let waiting = readSchedules(PROJECT).filter(({ deferredSince }) => deferredSince).map(({ id }) => id);
    assert.deepEqual(waiting, ['opus', 'alias']);
    assert.match(getScheduledResults(PROJECT, 'refused')[0].error, /claude-unknown-9" has no known tier/);
    let started = ['haiku', 'unnamed', 'group', 'one-free'];
    await until(() => started.every(name => step(name).completedAt), 'the steps ended');
    for (let name of started) assert.equal(step(name).status, 'success', `${name}: ${step(name).error}`);
    assert.equal(step('none-free').status, 'pending');
    assert.equal(getGroupNextProfile(PROJECT, 'none-free').model, OPUS, 'the check took no turn of the rotation');
    assert.ok(!fs.readFileSync(LAUNCHES, 'utf8').includes('opus'));
  });

  it('holds a step without a model while the model of its route is used up', async () => {
    limit('usage_limit_haiku');
    let step = pipeline('routed', [{ name: 'unnamed' }, { name: 'sonnet', model: SONNET }]);
    await until(() => step('sonnet').completedAt, 'the step after it ended');
    assert.equal(step('sonnet').status, 'success', step('sonnet').error);
    assert.equal(step('unnamed').status, 'pending');
  });
});

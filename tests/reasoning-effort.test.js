import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { builtInModelRouting, mergeModelRouting } from '../src/runner/model-routing.js';
import { boundedEffort, standingEffort } from '../src/runner/reasoning-effort.js';

const TEST_CWD = fs.mkdtempSync(path.join(os.tmpdir(), 'reasoning-effort-test-'));
const PORTAL_HOME = path.join(TEST_CWD, 'portal-home');
const STUB_BIN = path.join(TEST_CWD, 'bin');
const PROJECT = path.join(TEST_CWD, 'project');
const LAUNCHES = path.join(TEST_CWD, 'launches.log');

const ROLE_STAGES = [
  'orchestrate',
  'execute',
  'audit',
];

function writePolicy(modelRouting) {
  fs.writeFileSync(path.join(PORTAL_HOME, 'agent-portal.json'), JSON.stringify({
    agentPortal: {
      modelRouting,
    },
  }));
}

function launches() {
  if (!fs.existsSync(LAUNCHES)) return [];
  return fs.readFileSync(LAUNCHES, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}

function effortFlags(argv) {
  return argv.flatMap((arg, index) => arg === '--effort' ? [argv[index + 1]] : []);
}

function assertLow(launch, label) {
  assert.deepEqual(effortFlags(launch.argv), ['low'], `${label}: ${launch.argv.join(' ')}`);
  assert.equal(launch.env, 'low', `${label}: CLAUDE_CODE_EFFORT_LEVEL, which native sub-agents follow`);
}

describe('reasoning effort setting of the model routing policy', () => {
  it('is unset by default, takes a stage entry over the default and drops unknown values', () => {
    let builtIn = builtInModelRouting();
    assert.equal(standingEffort(builtIn, 'execute'), null);
    let policy = mergeModelRouting(builtIn, {
      reasoningEffort: {
        default: 'low',
        stages: {
          audit: 'medium',
          execute: 'turbo',
        },
      },
    });
    assert.equal(standingEffort(policy, 'audit'), 'medium');
    assert.equal(standingEffort(policy, 'execute'), 'low');
    assert.equal(standingEffort(policy, null), 'low');
    assert.equal(standingEffort(mergeModelRouting(builtIn, {
      reasoningEffort: {
        default: 'minimal',
      },
    }), 'execute'), null);
  });

  it('caps a requested effort at the standing one and keeps a lower request', () => {
    assert.deepEqual(boundedEffort('high', null), {
      effort: 'high',
      lowered: null,
    });
    assert.equal(boundedEffort(null, 'low').effort, 'low');
    assert.equal(boundedEffort('nonsense', 'low').effort, 'low');
    assert.equal(boundedEffort('low', 'high').effort, 'low');
    assert.equal(boundedEffort('max', 'low').effort, 'low');
    assert.match(boundedEffort('max', 'low').lowered, /max lowered to low/);
  });
});

describe('standing reasoning effort on every Claude Code launch path of Agent Pool', () => {
  let callTool;
  let results;
  let previous = {};

  async function settle(response) {
    assert.notEqual(response.isError, true, response.content[0].text);
    let taskId = response.structuredContent?.taskId;
    for (let i = 0; i < 500 && results.getTask(taskId)?.status === 'running'; i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    return taskId;
  }

  async function launched(run) {
    let before = launches().length;
    let outcome = await run();
    return {
      outcome,
      runs: launches().slice(before),
    };
  }

  function delegate(args) {
    return launched(async () => settle(await callTool('delegate_task', {
      cwd: PROJECT,
      prompt: 'p',
      context_mode: 'off',
      ...args,
    })));
  }

  async function daemonLaunch(start) {
    let before = launches().length;
    let response = await start();
    assert.notEqual(response?.isError, true, response?.content?.[0]?.text);
    let { getDaemonStatus } = await import('../src/scheduler/scheduler.js');
    let pid = null;
    for (let i = 0; i < 500 && !(pid && launches().length > before); i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
      pid = getDaemonStatus(PROJECT).pid ?? pid;
    }
    // The daemon is this test's own process: it is stopped before the next launch.
    if (pid) process.kill(pid, 'SIGTERM');
    for (let i = 0; i < 500 && getDaemonStatus(PROJECT).running; i++) {
      await new Promise(resolve => setTimeout(resolve, 20));
    }
    return launches()[before];
  }

  before(async () => {
    for (let dir of [STUB_BIN, PROJECT, PORTAL_HOME]) fs.mkdirSync(dir, { recursive: true });
    // A resumed `gone` session has no transcript; everything else answers.
    fs.writeFileSync(path.join(STUB_BIN, 'claude'), [
      '#!/usr/bin/env node',
      'const argv = process.argv.slice(2);',
      `require('node:fs').appendFileSync(${JSON.stringify(LAUNCHES)}, JSON.stringify({ argv, env: process.env.CLAUDE_CODE_EFFORT_LEVEL ?? null }) + '\\n');`,
      `if (argv[argv.indexOf('--resume') + 1] === 'gone') console.log(JSON.stringify({ type: 'result', is_error: true, startup_failure_reason: 'resume_target_not_found' }));`,
      `else console.log(JSON.stringify({ type: 'result', subtype: 'success', result: 'ok', num_turns: 1 }));`,
    ].join('\n'), { mode: 0o755 });
    for (let key of ['AGENT_PORTAL_CONFIG_DIR', 'PORTAL_CONFIG_DIR', 'AGENT_POOL_DEPTH', 'PATH', 'AGENT_POOL_AVAILABILITY_FILE', 'AGENT_POOL_ADMISSION', 'AGENT_POOL_PROVIDERS', 'AGENT_POOL_MODEL_ROUTING', 'PORTAL_MCP_URL', 'PORTAL_MODE', 'CLAUDE_CODE_EFFORT_LEVEL', 'AGENT_PORTAL_MEMORY_ROOT']) {
      previous[key] = process.env[key];
    }
    process.env.AGENT_PORTAL_CONFIG_DIR = PORTAL_HOME;
    process.env.PORTAL_CONFIG_DIR = PORTAL_HOME;
    process.env.AGENT_PORTAL_MEMORY_ROOT = path.join(TEST_CWD, 'memory');
    process.env.AGENT_POOL_DEPTH = '0';
    process.env.AGENT_POOL_AVAILABILITY_FILE = path.join(TEST_CWD, 'availability.json');
    process.env.AGENT_POOL_ADMISSION = 'off';
    process.env.PATH = `${STUB_BIN}${path.delimiter}${process.env.PATH}`;
    for (let key of ['AGENT_POOL_PROVIDERS', 'AGENT_POOL_MODEL_ROUTING', 'PORTAL_MCP_URL', 'PORTAL_MODE']) delete process.env[key];
    // An inherited level must not beat the policy: Claude Code puts the variable above --effort.
    process.env.CLAUDE_CODE_EFFORT_LEVEL = 'max';
    writePolicy({
      reasoningEffort: {
        default: 'low',
      },
    });
    let serverMod = await import('../src/server.js');
    results = await import('../src/tools/results.js');
    results.setNotifyCallback(null);
    let handler = serverMod.createServer()._requestHandlers.get('tools/call');
    results.setNotifyCallback(null);
    callTool = (name, args) => handler({ method: 'tools/call', params: { name, arguments: args } }, {});
  });

  after(() => {
    for (let [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(TEST_CWD, { recursive: true, force: true });
  });

  it('launches orchestrate, execute, audit and stage-less chat runs with it', async () => {
    for (let stage of [...ROLE_STAGES, undefined]) {
      let { runs } = await delegate({ stage });
      assert.equal(runs.length, 1);
      assertLow(runs[0], stage ?? 'delegate');
    }
    // A board run arrives with the route the Portal resolved.
    let { launchPathRoute } = await import('../src/runner/execution-route.js');
    for (let stage of ROLE_STAGES) {
      let { runs } = await delegate({ route: launchPathRoute({ stage }).route });
      assertLow(runs[0], `routed ${stage}`);
    }
  });

  it('lowers a higher task or group effort and records it', async () => {
    let { outcome: taskId, runs } = await delegate({
      stage: 'execute',
      reasoningEffort: 'high',
    });
    assertLow(runs[0], 'explicit task effort');
    let task = results.getTask(taskId);
    assert.equal(task.routing.reasoningEffort, 'low');
    assert.equal(task.routing.requestedReasoningEffort, 'high');

    let { createGroup } = await import('../src/tools/groups.js');
    createGroup(PROJECT, {
      name: 'deep',
      profiles: [
        {
          provider: 'claude',
          reasoningEffort: 'xhigh',
        },
      ],
    });
    let group = await delegate({
      stage: 'audit',
      resource_group: 'deep',
    });
    assertLow(group.runs[0], 'resource group effort');
  });

  it('keeps it on a resume and reports a missing session without a second launch', async () => {
    let resumed = await delegate({
      stage: 'execute',
      session_id: 'kept',
      reasoningEffort: 'max',
    });
    assert.ok(resumed.runs[0].argv.includes('--resume'));
    assertLow(resumed.runs[0], 'resume');

    let missing = await delegate({
      stage: 'orchestrate',
      session_id: 'gone',
    });
    assert.equal(missing.runs.length, 1);
    assertLow(missing.runs[0], 'missing session');
    assert.ok(missing.runs[0].argv.includes('--resume'));
    let task = results.getTask(missing.outcome);
    assert.equal(task.status, 'error');
    assert.equal(task.result.resumeFailure.sessionId, 'gone');
    assert.equal(task.result.resumeFailure.evidence, 'missing_reported');
  });

  it('launches a consultation with it', async () => {
    let { runs } = await launched(() => callTool('consult_peer', {
      cwd: PROJECT,
      context: 'c',
      proposal: 'p',
      wait: true,
    }));
    assert.equal(runs.length, 1);
    assertLow(runs[0], 'consult');
  });

  it('takes a stage entry, and leaves the request alone when the policy sets none', async () => {
    writePolicy({
      reasoningEffort: {
        default: 'low',
        stages: {
          audit: 'medium',
        },
      },
    });
    let audit = await delegate({ stage: 'audit' });
    assert.deepEqual(effortFlags(audit.runs[0].argv), ['medium']);

    writePolicy({});
    let unset = await delegate({
      stage: 'execute',
      reasoningEffort: 'high',
    });
    assert.deepEqual(effortFlags(unset.runs[0].argv), ['high']);
    assert.equal(unset.runs[0].env, 'max', 'the inherited environment is not touched');
    let none = await delegate({ stage: 'execute' });
    assert.deepEqual(effortFlags(none.runs[0].argv), []);
    writePolicy({
      reasoningEffort: {
        default: 'low',
      },
    });
  });

  it('launches schedules and pipeline steps with it, over a higher stored effort', async () => {
    assertLow(await daemonLaunch(() => callTool('schedule_task', {
      cwd: PROJECT,
      prompt: 'p',
      cron: '* * * * *',
      reasoningEffort: 'high',
    })), 'schedule');

    let { removeSchedule, listSchedules } = await import('../src/scheduler/scheduler.js');
    for (let schedule of listSchedules(PROJECT)) removeSchedule(PROJECT, schedule.id);
    let created = await callTool('create_pipeline', {
      cwd: PROJECT,
      name: 'effort',
      steps: [
        {
          name: 'one',
          prompt: 'p',
          reasoningEffort: 'high',
        },
      ],
    });
    assert.notEqual(created.isError, true, created.content[0].text);
    assertLow(await daemonLaunch(() => callTool('run_pipeline', {
      cwd: PROJECT,
      pipeline_id: 'effort',
    })), 'pipeline');
  });
});

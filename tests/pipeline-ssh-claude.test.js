// Claude Code pipeline steps on an ssh runner, with a stub ssh (the remote command runs in its own session, like
// under sshd, with a remote API key) and a stub claude. No real host is contacted.
import { describe, it, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { RUN_SETTINGS } from '../src/runner/claude-run-guard.js';
import { getProjectStatePath } from '../src/runtime/paths.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'pipeline-ssh-'));
const PROJECT = path.join(ROOT, 'project');
const REMOTE = path.join(ROOT, "remote's checkout");
const BIN = path.join(ROOT, 'bin');
const LAUNCHES = path.join(ROOT, 'launches.log');
const EVENTS = path.join(ROOT, 'events.json');
const ONE_STOP = path.join(ROOT, 'one-stop');
const HOST = 'stub-host';
const MODEL = 'claude-haiku-5-5';
const REMOTE_ENV = {
  ANTHROPIC_API_KEY: 'remote-key',
  ANTHROPIC_PROFILE: 'remote-profile',
  CLAUDE_CODE_USE_BEDROCK: '1',
  CLAUDE_CODE_DISABLE_FAST_MODE: '0',
  REMOTE_ONLY: 'kept',
};

const init = apiKeySource => ({ type: 'system', subtype: 'init', apiKeySource, model: MODEL });
const usage = info => ({ type: 'rate_limit_event', rate_limit_info: { status: 'allowed', rateLimitType: 'five_hour', ...info } });
const answer = { type: 'result', subtype: 'success', result: 'ok', num_turns: 1 };

function launches() {
  return fs.existsSync(LAUNCHES) ? fs.readFileSync(LAUNCHES, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
}

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function until(read, label, timeoutMs = 20_000) {
  let deadline = Date.now() + timeoutMs;
  for (;;) {
    let value = read();
    if (value) return value;
    assert.ok(Date.now() < deadline, `timed out: ${label}`);
    await new Promise(resolve => setTimeout(resolve, 50));
  }
}

describe('Claude Code pipeline step on an ssh runner', () => {
  let previous = {};
  let pipeline;
  let scheduler;
  let availability;

  /** Runs the one-step pipeline with these remote events; `hold` keeps the remote process alive after them. */
  function start(events, hold = false, id = 'remote') {
    fs.writeFileSync(EVENTS, JSON.stringify({ events, hold }));
    let { runId } = pipeline.runPipeline(PROJECT, id);
    let read = () => pipeline.getRun(PROJECT, runId);
    return {
      read,
      ended: () => until(() => read().status !== 'running' && read(), 'the run ended'),
    };
  }

  before(async () => {
    for (let dir of [PROJECT, REMOTE, BIN]) fs.mkdirSync(dir, { recursive: true });
    let env = {
      AGENT_PORTAL_MEMORY_ROOT: path.join(ROOT, 'memory'),
      AGENT_POOL_AVAILABILITY_FILE: path.join(ROOT, 'availability.json'),
      AGENT_POOL_ADMISSION: 'off',
      PATH: `${BIN}${path.delimiter}${process.env.PATH}`,
    };
    for (let [key, value] of Object.entries(env)) {
      previous[key] = process.env[key];
      process.env[key] = value;
    }
    fs.writeFileSync(path.join(BIN, 'ssh'), [
      '#!/usr/bin/env node',
      "const { spawn } = require('node:child_process');",
      "const fs = require('node:fs');",
      '// While the file exists, the first stop command is carried out and every later one fails to connect.',
      `if (process.argv[3].startsWith('sh -c') && fs.existsSync(${JSON.stringify(ONE_STOP)})) {`,
      `  try { fs.writeFileSync(${JSON.stringify(`${ONE_STOP}.used`)}, '', { flag: 'wx' }); } catch { process.exit(255); }`,
      '}',
      `const child = spawn('/bin/sh', ['-c', process.argv[3]], { detached: true, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...${JSON.stringify(REMOTE_ENV)} } });`,
      'child.stdout.pipe(process.stdout);',
      'child.stderr.pipe(process.stderr);',
      "child.on('close', code => { process.exitCode = code ?? 1; });",
    ].join('\n'), { mode: 0o755 });
    fs.writeFileSync(path.join(BIN, 'claude'), [
      '#!/usr/bin/env node',
      "const fs = require('node:fs');",
      `fs.appendFileSync(${JSON.stringify(LAUNCHES)}, JSON.stringify({ pid: process.pid, cwd: process.cwd(), argv: process.argv.slice(2), env: process.env }) + '\\n');`,
      `const { events, hold } = JSON.parse(fs.readFileSync(${JSON.stringify(EVENTS)}, 'utf8'));`,
      "for (const event of events) console.log(JSON.stringify(event));",
      'if (hold) setTimeout(() => {}, 60000);',
    ].join('\n'), { mode: 0o755 });
    fs.writeFileSync(path.join(PROJECT, 'agent-pool.config.json'), JSON.stringify({
      runners: [
        { id: 'local', type: 'local' },
        { id: 'far', type: 'ssh', host: HOST, cwd: REMOTE },
      ],
    }));
    pipeline = await import('../src/scheduler/pipeline.js');
    scheduler = await import('../src/scheduler/scheduler.js');
    availability = await import('../src/runner/provider-availability.js');
    let { createGroup } = await import('../src/tools/groups.js');
    createGroup(PROJECT, { name: 'remote', provider: 'claude', model: MODEL, runner: 'far' });
    pipeline.createPipeline(PROJECT, {
      name: 'remote',
      steps: [{ name: 'one', prompt: "it's a $HOME `test`", group: 'remote', trigger: 'start' }],
    });
    pipeline.createPipeline(PROJECT, {
      name: 'remote-two',
      steps: [{ name: 'one', prompt: 'p', group: 'remote', trigger: 'start', count: 2 }],
    });
  });

  afterEach(async () => {
    // The daemon and the stub processes are this test's own.
    let { pid } = scheduler.getDaemonStatus(PROJECT);
    if (pid) process.kill(pid, 'SIGTERM');
    await until(() => !scheduler.getDaemonStatus(PROJECT).running, 'the daemon stopped');
    for (let launch of launches()) if (isAlive(launch.pid)) process.kill(launch.pid, 'SIGKILL');
    for (let file of [ONE_STOP, `${ONE_STOP}.used`, LAUNCHES, process.env.AGENT_POOL_AVAILABILITY_FILE]) fs.rmSync(file, { force: true });
  });

  after(() => {
    for (let [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    fs.rmSync(ROOT, { recursive: true, force: true });
  });

  it('runs on the subscription login without fast mode, whatever the remote environment holds', async () => {
    let run = await start([init('none'), usage(), answer]).ended();
    assert.equal(run.status, 'success', JSON.stringify(run.steps.one));
    let [launch] = launches();
    assert.equal(launch.env.ANTHROPIC_API_KEY, undefined);
    assert.equal(launch.env.ANTHROPIC_PROFILE, undefined);
    assert.equal(launch.env.CLAUDE_CODE_USE_BEDROCK, undefined);
    assert.equal(launch.env.CLAUDE_CODE_DISABLE_FAST_MODE, '1');
    assert.equal(launch.env.REMOTE_ONLY, 'kept');
    assert.equal(launch.cwd, fs.realpathSync(REMOTE));
    assert.ok(launch.argv[1].includes("it's a $HOME `test`"), 'the prompt is not expanded by the remote shell');
    assert.deepEqual(JSON.parse(launch.argv[launch.argv.indexOf('--settings') + 1]), RUN_SETTINGS, 'no files of this machine are named there');
  });

  for (let [label, events, reason, error] of [
    ['an API key login', [init('user')], 'auth_mode', /API key login/],
    ['extra usage', [init('none'), usage({ isUsingOverage: true })], 'paid_credits', /reported extra usage; charge not confirmed/],
  ]) {
    it(`stops the remote process at a report of ${label}, and refuses that host only`, async () => {
      let { read, ended } = start(events, true);
      let run = await ended();
      assert.equal(run.status, 'failed');
      assert.match(run.steps.one.error, error);
      await until(() => !/may still run/.test(read().steps.one.error), 'the stop was confirmed');
      let [launch] = launches();
      await until(() => !isAlive(launch.pid), 'the remote process ended, not only the ssh client', 5_000);
      assert.equal(availability.availabilityRefusal('claude', { host: HOST }).reason, reason);
      assert.equal(availability.availabilityRefusal('claude'), null, 'the local login is another one');

      let next = await start([init('none'), answer]).ended();
      assert.equal(next.status, 'failed');
      assert.match(next.steps.one.error, /Task not started\. Runner host: stub-host/);
      assert.equal(launches().length, 1, 'nothing was started on the refused host');
    });
  }

  it('warns about parallel agents until every one of them is confirmed stopped', async () => {
    let living = () => launches().filter(launch => isAlive(launch.pid)).length;
    fs.writeFileSync(ONE_STOP, '');
    let partly = start([init('user')], true, 'remote-two');
    await partly.ended();
    await until(() => living() === 1, 'one remote process ended');
    // The confirmation of the first stop follows within a second or two.
    await new Promise(resolve => setTimeout(resolve, 3_000));
    assert.equal(living(), 1);
    assert.match(partly.read().steps.one.error, /API key login.*may still run/);
  });

  it('drops the warning once all parallel agents are confirmed stopped', async () => {
    let { read, ended } = start([init('user')], true, 'remote-two');
    await ended();
    await until(() => !/may still run/.test(read().steps.one.error), 'both stops were confirmed');
    assert.equal(launches().length, 2);
    assert.equal(launches().some(launch => isAlive(launch.pid)), false);
    assert.match(read().steps.one.error, /API key login/);
  });

  it('waits for the reset of a usage window its host reported used up, then starts', async () => {
    let report = availability.claudeRunObservation([usage({ status: 'rejected', resetsAt: Math.floor(Date.now() / 1000) + 5 })]);
    availability.recordProviderObservation('claude', report, { host: HOST });
    assert.equal(availability.availabilityRefusal('claude'), null, 'local runs do not wait for it');
    let { read, ended } = start([init('none'), answer]);
    // Read directly: getDaemonStatus takes a PID file that is just being written for a stale one.
    let pidFile = getProjectStatePath(PROJECT, 'scheduler.pid');
    await until(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8'), 'the daemon runs');
    await new Promise(resolve => setTimeout(resolve, 1_500));
    assert.equal(read().steps.one.status, 'pending');
    assert.equal(launches().length, 0);
    assert.equal((await ended()).status, 'success');
    assert.equal(launches().length, 1);
  });
});

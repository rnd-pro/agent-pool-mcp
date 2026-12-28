// How delegated runs and consultations of every provider end, with stub CLIs through the MCP handler.
import { after, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { processExists } from '../src/operations/process-identity.js';
import { loadConfig, resetConfig } from '../src/runner/config.js';
import { availabilityRefusal, recordProviderObservation } from '../src/runner/provider-availability.js';
import { selectStreamingRunner } from '../src/runner/provider-runners.js';
import { onRunClosed } from '../src/runner/run-close.js';
import { runControlFile } from '../src/runner/run-controls.js';
import { requestWake, takeWakes } from '../src/runner/run-wakes.js';
import { createServer } from '../src/server.js';
import { consultPeer } from '../src/tools/consult.js';
import { createGroup } from '../src/tools/groups.js';
import { getBoardStore } from '../src/tools/board-store.js';
import {
  completeTask, createTask, failTask, getTask, purgeExpiredTasks, removeTask, setNotifyCallback,
} from '../src/tools/results.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'run-outcomes-'));
const AVAILABILITY = path.join(ROOT, 'availability.json');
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
  AGENT_POOL_ADMISSION: process.env.AGENT_POOL_ADMISSION,
  AGENT_POOL_AVAILABILITY_FILE: process.env.AGENT_POOL_AVAILABILITY_FILE,
};

const print = (...events) => events.map(event => `console.log(${JSON.stringify(JSON.stringify(event))});`).join('\n');
const HOLD = 'setInterval(() => {}, 1000);';
const POLITE = "process.on('SIGTERM', () => process.exit(0));";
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
    process.env.AGENT_POOL_ADMISSION = 'off';
    process.env.AGENT_POOL_AVAILABILITY_FILE = AVAILABILITY;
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

  it('starts a resumed conversation and a recovery turn once, also when the run did nothing', async () => {
    loadConfig().limits.bootstrapTimeout = 0.5;
    stub('codex', HOLD);
    createGroup(ROOT, {
      name: 'one-start',
      profiles: [CODEX, { provider: 'codex', model: 'gpt-5.6-luna' }],
    });
    for (let extra of [{ session_id: 'earlier-thread' }, { recovery_attempt: true }]) {
      let response = await call('delegate_task', {
        cwd: ROOT,
        prompt: 'go',
        context_mode: 'off',
        resource_group: 'one-start',
        ...extra,
      });
      let task = getTask(response.structuredContent?.taskId);
      assert.ok(task, response.content[0].text);
      await until(() => task.status !== 'running', 'the task ended');
      assert.equal(task.status, 'error');
      assert.equal(fallbacks(task), 0);
      assert.deepEqual(task.result.resumeFailure, extra.session_id && {
        provider: 'codex',
        sessionId: 'earlier-thread',
        evidence: 'uncertain',
      });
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
    recordProviderObservation('claude', { limit: { type: 'usage_limit_opus', until: Date.now() + 3_600_000 } });
    let { taskId } = (await consultPeer({ ...CLAUDE, cwd: ROOT, context: 'Shop', proposal: 'Pack the orders' }, ROOT)).structuredContent;
    try {
      await until(() => getTask(taskId).status === 'done', 'a limit of another model does not hold the consultation');
    } finally {
      fs.rmSync(AVAILABILITY, { force: true });
    }
  });

  const ANSWERED = {
    codex: print(
      { type: 'thread.started', thread_id: 'thread' },
      { type: 'turn.started' },
      { type: 'item.completed', item: { type: 'agent_message', text: 'Answer' } },
      { type: 'turn.completed' },
    ),
    claude: print({ type: 'result', result: 'Answer', is_error: false, num_turns: 1 }),
    opencode: print({ type: 'text', part: { text: 'Answer' } }, { type: 'step_finish', part: { reason: 'stop' } }),
    kimi: print({ role: 'assistant', content: 'Answer' }, { role: 'meta', type: 'session.resume_hint', session_id: 'session' }),
    agy: print({ event: 'result', result: { conversation_id: 'conversation', status: 'SUCCESS', response: 'Answer' } }),
  };
  const PARTIAL = {
    codex: print({ type: 'turn.started' }, { type: 'item.completed', item: { type: 'agent_message', text: 'Part' } }),
    claude: print({ type: 'assistant', message: { content: [{ type: 'text', text: 'Part' }] } }),
    opencode: print({ type: 'text', part: { text: 'Part' } }, { type: 'step_finish', part: { reason: 'tool-calls' } }),
    kimi: print({ role: 'assistant', content: 'Part' }),
    agy: print({ event: 'step_update', step_update: { step_type: 'agent_response', step_index: 1, state: 'DONE', text_delta: 'Part' } }),
  };
  const PROFILES = {
    codex: CODEX,
    claude: CLAUDE,
    opencode: { provider: 'opencode', model: 'stub/model' },
    kimi: { provider: 'kimi', model: 'kimi-code/k3' },
    agy: { provider: 'antigravity', model: 'gemini-4-neon-low' },
  };

  for (let [name, profile] of Object.entries(PROFILES)) {
    it(`${profile.provider}: a signal is no success and starts no other profile`, async () => {
      for (let body of ['', PARTIAL[name], ANSWERED[name]]) {
        stub(name, body + KILLED);
        let task = await run(profile, { provider: 'mock' });
        assert.equal(task.status, 'error', body);
        assert.match(task.error, /SIGKILL/);
        assert.equal(fallbacks(task), 0);
      }
    });

    it(`${profile.provider}: a run limit fails an unfinished run and keeps a finished answer`, async () => {
      // The inactivity limit is the 600 s soft limit times this.
      loadConfig().limits.hardTimeoutMultiplier = 0.001;
      stub(name, PARTIAL[name] + HOLD);
      let cut = await run(profile);
      assert.equal(cut.status, 'error');
      assert.match(cut.error, /The run was stopped/);
      stub(name, ANSWERED[name] + HOLD);
      let answered = await run(profile);
      assert.equal(answered.status, 'done', answered.error);
      assert.equal(answered.result.response, 'Answer');
    });

    it(`${profile.provider}: a run limit before the answer is no success when the CLI exits with 0`, async () => {
      loadConfig().limits.hardTimeoutMultiplier = 0.001;
      stub(name, POLITE + PARTIAL[name] + HOLD);
      let cut = await run(profile);
      assert.equal(cut.status, 'error');
      assert.match(cut.error, /The run was stopped/);
      stub(name, POLITE + ANSWERED[name] + HOLD);
      assert.equal((await run(profile)).status, 'done');
    });

    it(`${profile.provider}: a cancelled run stays cancelled`, async () => {
      stub(name, PARTIAL[name] + HOLD);
      for (let stop of ['cancel_task', 'finish_task']) {
        let taskId = await start(profile);
        let task = getTask(taskId);
        await until(() => task.liveEvents.some(event => event.content === 'Part'), 'the run printed');
        await call(stop, { task_id: taskId });
        await new Promise(resolve => setTimeout(resolve, 200));
        assert.equal(task.status, 'cancelled', stop);
      }
    });
  }

  it('keeps the receipt of a wake when a run limit stops a run after its answer', async () => {
    loadConfig().limits.hardTimeoutMultiplier = 0.001;
    let wakeId = `wake-${'a'.repeat(64)}`;
    for (let [body, status] of [[PARTIAL.claude, 'error'], [ANSWERED.claude, 'done']]) {
      stub('claude', body + HOLD);
      let taskId = await start(CLAUDE);
      requestWake(runControlFile(taskId), {
        wakeId,
        message: 'Follow-up',
      });
      let deliveredAt = Date.now();
      assert.deepEqual(takeWakes(runControlFile(taskId), deliveredAt), ['Follow-up']);
      let task = getTask(taskId);
      await until(() => task.status !== 'running', 'the task ended');
      assert.equal(task.status, status, task.error);
      assert.equal(task.result.stopped?.reason, 'inactivity');
      assert.deepEqual(task.result.wakeReceipts, status === 'done' ? [{
        wakeId,
        deliveredAt,
      }] : undefined);
    }
  });

  it('keeps the answer that reached the step limit', async () => {
    loadConfig().limits.maxSteps = 1;
    for (let name of ['opencode', 'agy']) {
      stub(name, ANSWERED[name] + HOLD);
      let task = await run(PROFILES[name]);
      assert.equal(task.status, 'done', task.error);
      assert.equal(task.result.stopped?.reason, 'steps');
      for (let body of [PARTIAL[name] + HOLD, POLITE + PARTIAL[name] + HOLD]) {
        stub(name, body);
        let cut = await run(PROFILES[name], { provider: 'mock' });
        assert.equal(cut.status, 'error');
        assert.equal(cut.error, 'The run was stopped at its limit of 1 steps.');
        assert.deepEqual(cut.result.stopped, { reason: 'steps', limitSteps: 1 });
        assert.equal(fallbacks(cut), 0);
      }
    }
  });

  it('starts another profile only after a run that did nothing, and keeps the text it had', async () => {
    let said = phase => ({ type: 'item.completed', item: { type: 'agent_message', phase, text: 'Files removed.' } });
    let tool = { type: 'item.started', item: { id: 'tool', type: 'command_execution', command: 'ls', status: 'in_progress' } };
    let begun = { type: 'turn.started' };
    let limit = { type: 'turn.failed', error: { message: 'HTTP 429 Too Many Requests' } };
    let lost = { type: 'turn.failed', error: { message: 'stream disconnected' } };
    for (let [events, next, response] of [
      [[begun, lost], 1],
      [[begun, { type: 'item.completed', item: { type: 'reasoning', text: 'Thinking' } }, lost], 1],
      [[begun, said('commentary'), lost], 0, 'Files removed.'],
      [[begun, said(), begun, lost], 0, 'Files removed.'],
      [[begun, tool, lost], 0, ''],
      [[begun, said('commentary'), limit], 0, 'Files removed.'],
    ]) {
      stub('codex', `${print(...events)} process.exitCode = 1;`);
      let task = await run(CODEX, { provider: 'mock' });
      assert.equal(fallbacks(task), next, JSON.stringify(events));
      assert.equal(task.status, next ? 'done' : 'error');
      if (!next) assert.equal(task.result.response, response);
    }
    // The reported limit must not hold back the runs of the other tests.
    recordProviderObservation('codex', { rateLimit: { status: 'allowed', rateLimitType: 'usage_limit' } });
  });

  it('does not count a limit against a run that had ended by itself', async () => {
    loadConfig().limits.hardTimeoutMultiplier = 0.001;
    stub('kimi', `require('node:child_process').spawn('sleep', ['1.5'], { stdio: ['ignore', 'inherit', 'ignore'] }).unref();
      ${PARTIAL.kimi}`);
    let task = await run(PROFILES.kimi);
    assert.equal(task.status, 'done', task.error);
    assert.equal(task.result.stopped, undefined);
  });

  it('takes only the last result line of the CLI itself for a complete answer', async () => {
    loadConfig().limits.hardTimeoutMultiplier = 0.001;
    let next = print({ event: 'step_update', step_update: { step_type: 'agent_response', step_index: 2, state: 'IN_PROGRESS', text_delta: 'More' } });
    for (let body of [print({ type: 'result', response: 'Printed by a tool' }), ANSWERED.agy + next]) {
      stub('agy', body + HOLD);
      let task = await run(PROFILES.agy);
      assert.equal(task.status, 'error', body);
      assert.match(task.error, /The run was stopped/);
    }
    stub('agy', `${ANSWERED.agy} console.log('Bye');${HOLD}`);
    assert.equal((await run(PROFILES.agy)).status, 'done');
  });

  it('settles a run at its limit when only a detached descendant holds the output', async () => {
    loadConfig().limits.hardTimeoutMultiplier = 0.001;
    let held = "require('node:child_process').spawn('sleep', ['8'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] }).unref();";
    for (let [name, profile] of Object.entries(PROFILES)) {
      stub(name, held + ANSWERED[name]);
      let startedAt = Date.now();
      let task = await run(profile);
      assert.ok(Date.now() - startedAt < 5000, name);
      assert.equal(task.status, 'done', task.error);
      assert.equal(task.result.response, 'Answer');
      assert.equal(task.result.stopped, undefined);
    }
  });

  // Silent until it is stopped: the soft timeout comes first, the run limit directly after it.
  async function runPastSoftTimeout(name, late) {
    stub(name, `process.on('SIGTERM', () => setTimeout(() => {\n${late}\n}, 300));${HOLD}`);
    let { provider, model } = PROFILES[name];
    let response = await call('delegate_task', {
      cwd: ROOT,
      prompt: 'go',
      context_mode: 'off',
      route: {
        provider,
        model,
        stage: 'delegate',
        source: 'role',
        reason: 'test',
        limits: {
          softSeconds: 1,
          hardSeconds: 1,
        },
      },
    });
    let task = getTask(response.structuredContent?.taskId);
    assert.ok(task, response.content[0].text);
    await until(() => task.result?.softTimeout, 'the soft timeout');
    await until(() => !task.result.softTimeout, 'the late result');
    return task;
  }

  it('fails a run that is stopped after its soft timeout', async () => {
    for (let name of ['claude', 'codex']) {
      let task = await runPastSoftTimeout(name, `${PARTIAL[name]} process.exit(1);`);
      assert.equal(task.status, 'error', name);
      assert.match(task.error, /The run was stopped/);
    }
  });

  it('waits for the late result while a descendant holds the output open', async () => {
    loadConfig().limits.hardTimeoutMultiplier = 30;
    let tasks = await Promise.all(Object.entries(PROFILES).map(async ([name, { provider }]) => {
      stub(name, `require('node:child_process').spawn('sleep', ['4'], { detached: true, stdio: ['ignore', 'inherit', 'ignore'] }).unref();
        setTimeout(() => {\n${ANSWERED[name]}\n}, 2000);`);
      let id = `held-${name}`;
      createTask(id, 'go', null, 'yolo', ROOT);
      let task = getTask(id);
      completeTask(id, await selectStreamingRunner(provider, id)({
        prompt: 'go',
        cwd: ROOT,
        taskId: id,
        timeout: 1,
      }));
      assert.equal(task.result.softTimeout, true, name);
      return { id, task, pid: task.pid };
    }));
    await until(() => tasks.every(({ pid }) => !processExists(pid)), 'the processes ended');
    purgeExpiredTasks();
    for (let { id, task } of tasks) {
      assert.ok(getTask(id), id);
      await until(() => !task.result.softTimeout, 'the late result');
      assert.equal(task.status, 'done', task.error);
      assert.equal(task.result.response, 'Answer');
      removeTask(id);
    }
  });

  // Keeps the output open after the end of the CLI, and can print one more line of it by then.
  let descendant = (line = '') => `require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(
    `setTimeout(() => {${line}}, 700); setTimeout(() => {}, 8000);`)}], { detached: true, stdio: ['ignore', 'inherit', 'ignore'] }).unref();`;

  it('does not count a run limit against a run that a signal ended', async () => {
    loadConfig().limits.hardTimeoutMultiplier = 0.002;
    for (let [name, profile] of Object.entries(PROFILES)) {
      stub(name, descendant() + ANSWERED[name] + KILLED);
      let startedAt = Date.now();
      let task = await run(profile);
      assert.equal(task.status, 'error', name);
      assert.match(task.error, /SIGKILL/, name);
      assert.equal(task.result.stopped, undefined, name);
      assert.ok(Date.now() - startedAt < 5000, name);
    }
  });

  it('does not count a step limit against a run that a signal ended', async () => {
    loadConfig().limits.maxSteps = 1;
    loadConfig().limits.hardTimeoutMultiplier = 0.003;
    for (let name of ['opencode', 'agy']) {
      stub(name, descendant(ANSWERED[name]) + KILLED);
      let task = await run(PROFILES[name]);
      assert.equal(task.status, 'error', name);
      assert.match(task.error, /SIGKILL/, name);
      assert.equal(task.result.stopped, undefined, name);
      assert.equal(task.result.response, 'Answer', name);
    }
  });

  it('starts no other profile after a tool that had started or a line that was cut off', async () => {
    let tool = state => ({ event: 'step_update', step_update: { step_type: 'tool', step_index: 1, state, tool_name: 'run_command' } });
    let cut = "process.stdout.write('{\"type\":\"tool_use\",\"part\":{\"ty');";
    let failed = 'process.exitCode = 1;';
    let cases = [
      ['agy', print(tool('ACTIVE'))],
      ['opencode', print({ type: 'step_start', part: { type: 'step-start' } })],
      ...Object.keys(PROFILES).map(name => [name, cut]),
    ];
    for (let [name, body] of cases) {
      stub(name, body + failed);
      let task = await run(PROFILES[name], { provider: 'mock' });
      assert.equal(fallbacks(task), 0, `${name}: ${body}`);
      assert.equal(task.status, 'error', name);
      assert.equal(task.result.mayHaveActed, true, name);
    }
    for (let name of Object.keys(PROFILES)) {
      stub(name, failed);
      assert.equal(fallbacks(await run(PROFILES[name], { provider: 'mock' })), 1, name);
    }
  });

  const SESSIONS = {
    codex: 'thread',
    claude: 'session',
    opencode: 'session',
    kimi: 'session',
    agy: 'conversation',
  };
  const NAMED = {
    ...ANSWERED,
    claude: print({ type: 'system', subtype: 'init', session_id: 'session' }) + ANSWERED.claude,
    opencode: print({ type: 'step_start', sessionID: 'session' }) + ANSWERED.opencode,
  };

  async function resume(name, sessionId) {
    createGroup(ROOT, {
      name: 'resumed',
      profiles: [PROFILES[name], { provider: 'mock' }],
    });
    let response = await call('delegate_task', {
      cwd: ROOT,
      prompt: 'go',
      context_mode: 'off',
      resource_group: 'resumed',
      session_id: sessionId,
    });
    let task = getTask(response.structuredContent?.taskId);
    assert.ok(task, response.content[0].text);
    await until(() => task.status !== 'running', 'the task ended');
    return task;
  }

  it('keeps the answer of a resumed run under another session id and names both ids', async () => {
    for (let [name, actual] of Object.entries(SESSIONS)) {
      stub(name, NAMED[name]);
      let same = await resume(name, actual);
      assert.equal(same.status, 'done', same.error);
      assert.equal(same.result.sessionChange, undefined, name);

      let other = await resume(name, 'requested-id');
      assert.equal(other.status, 'done', other.error);
      assert.equal(other.result.response, 'Answer');
      assert.equal(other.result.resumeFailure, undefined);
      assert.equal(fallbacks(other), 0);
      assert.deepEqual(other.result.sessionChange, {
        provider: PROFILES[name].provider,
        requestedSessionId: 'requested-id',
        actualSessionId: actual,
        evidence: ['codex', 'claude'].includes(name) ? 'other_session' : 'uncertain',
      });
      assert.equal(other.result.warnings.length, 1);
      assert.doesNotMatch(other.result.warnings[0], /requested-id/);
    }
    // Without a session id in the output nothing is known.
    stub('claude', print({ type: 'assistant', message: { id: 'message', content: [] } }) + ANSWERED.claude);
    assert.equal((await resume('claude', 'requested-id')).result.sessionChange, undefined);
  });

  it('reports a resume as uncertain when the CLI cannot start', async () => {
    let { PATH } = process.env;
    process.env.PATH = path.join(ROOT, 'empty');
    try {
      for (let name of Object.keys(PROFILES)) {
        let { provider } = PROFILES[name];
        let result = await selectStreamingRunner(provider, 'unstarted')({
          prompt: 'go',
          cwd: ROOT,
          sessionId: 'asked',
        });
        assert.match(result.errors[0], /Failed to start/, name);
        assert.deepEqual(result.resumeFailure, {
          provider,
          sessionId: 'asked',
          evidence: 'uncertain',
        });
      }
    } finally {
      process.env.PATH = PATH;
    }
  });

  it('settles a late result also when it cannot be finished', async () => {
    let notified = [];
    setNotifyCallback((taskId, type, data) => notified.push([taskId, type, data]));
    try {
      for (let name of Object.keys(PROFILES)) {
        let id = `unfinished-${name}`;
        stub(name, `setTimeout(() => {\n${ANSWERED[name]}\n}, 1500);`);
        createTask(id, 'go', null, 'yolo', ROOT);
        let task = getTask(id);
        completeTask(id, await selectStreamingRunner(PROFILES[name].provider, id)({
          prompt: 'go',
          cwd: ROOT,
          taskId: id,
          timeout: 1,
        }));
        task.onLateResult = () => {
          throw new Error('settings are damaged');
        };
        await until(() => task.status !== 'running', name);
        assert.equal(task.status, 'error');
        assert.match(task.error, /could not be finished: settings are damaged/);
        assert.equal(task.result.response, 'Answer');
        assert.equal(notified.filter(([taskId, type]) => taskId === id && type === 'error').length, 1);
        removeTask(id);
      }
    } finally {
      setNotifyCallback(null);
    }
  });

  it('fails a run whose end cannot be read, before and after its soft timeout', async () => {
    let finish = () => {
      throw new Error('settings are damaged');
    };
    createTask('unread', 'go', null, 'yolo', ROOT);
    completeTask('unread', { softTimeout: true });
    let child = new EventEmitter();
    let result = await new Promise(resolve => {
      onRunClosed(child, { provider: 'codex', taskId: 'unread', sessionId: 'asked', resolve }, finish);
      child.emit('close', 0, null);
    });
    assert.deepEqual(result.errors, ['The end of the run could not be read: settings are damaged']);
    assert.equal(result.mayHaveActed, true);
    assert.equal(result.resumeFailure.evidence, 'uncertain');
    assert.equal(getTask('unread').status, 'error');
    assert.equal(getTask('unread').error, result.errors[0]);
    removeTask('unread');
  });

  it('notifies the end of a task whose board file is damaged', () => {
    let cwd = fs.mkdtempSync(path.join(ROOT, 'board-'));
    let notified = [];
    setNotifyCallback((taskId, type) => notified.push(type));
    try {
      for (let [id, finish] of [
        ['board-done', () => completeTask('board-done', { response: 'Answer', errors: [], exitCode: 0 })],
        ['board-error', () => failTask('board-error', 'broken')],
      ]) {
        createTask(id, 'go', null, 'yolo', cwd);
        let store = getBoardStore(cwd);
        store.updateNodeStatus = () => {
          throw new Error('the board is damaged');
        };
        try {
          finish();
        } finally {
          delete store.updateNodeStatus;
        }
        assert.notEqual(getTask(id).status, 'running');
        removeTask(id);
      }
      assert.deepEqual(notified.filter(type => type !== 'created'), ['done', 'error']);
    } finally {
      setNotifyCallback(null);
    }
  });

  let stderr = text => `process.stderr.write(${JSON.stringify(`${text}\n`)});`;
  let refused = text => print(
    { type: 'assistant', message: { model: '<synthetic>', content: [{ type: 'text', text }] } },
    { type: 'result', subtype: 'success', is_error: true, num_turns: 1, result: text },
  );
  let RESET = 'HTTP 429 Too Many Requests, Retry-After: 7200';
  let QUOTA = 'You exceeded your current quota, please check your plan and billing details.';
  let IN_THREE_HOURS = new Date(Date.now() + 3 * 3_600_000);
  let CLOCK = IN_THREE_HOURS.toLocaleTimeString('en-US', { hour: 'numeric', minute: '2-digit' }).replace(/\s/, '').toLowerCase();
  const LIMITS = [
    ...['5-hour limit reached', 'weekly limit reached', 'session limit reached', 'Claude usage limit reached',
      "You're out of extra usage", "You've reached your weekly limit", "You've hit your monthly spend limit · /usage-credits to raise it",
      'Claude AI usage limit reached|1700000000', '5-hour limit reached ∙ resets Dec 28 at 3pm',
    ].map(text => ['claude', refused(text), 'limit']),
    ['claude', refused(`Claude AI usage limit reached|${Math.floor(IN_THREE_HOURS / 1000)}`), 'clock'],
    ['claude', refused(`5-hour limit reached ∙ resets ${CLOCK}`), 'clock'],
    ['claude', refused(`You've hit your session limit · resets ${CLOCK} (${Intl.DateTimeFormat().resolvedOptions().timeZone})`), 'clock'],
    ['claude', stderr(`Claude usage limit reached. Your limit will reset at ${CLOCK}.`), 'clock'],
    ...["You're out of usage credits. Run /usage-credits to keep going", 'Your organization is out of usage credits.', 'Error: out of credits',
    ].map(text => ['claude', refused(text), 'credits']),
    ['claude', refused("You've hit your session limit"), 'limit'],
    ['claude', refused('API Error: 429 {"type":"error","error":{"type":"rate_limit_error","message":"Rate limit exceeded"}}'), 'limit'],
    ['claude', refused(`API Error: 429 ${RESET}`), 'reset'],
    ['claude', refused('Credit balance is too low'), 'credits'],
    ['claude', refused('API Error: 529 {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}'), null],
    ['codex', print({ type: 'turn.started' }, { type: 'turn.failed', error: { message: 'Your workspace is out of credits.' } }), 'credits'],
    ['codex', stderr('429 Too Many Requests'), 'limit'],
    ['codex', stderr('2026-12-26T04:25:17.174Z ERROR codex_core::session: ' + RESET), 'reset'],
    ['codex', stderr(`Error: ${RESET}\n    at request (cli.js:1:1)`), 'reset'],
    ['kimi', stderr(`Error: ${RESET}`), 'reset'],
    ['kimi', stderr(`LLM request failed: ${RESET}\nnpm notice New version available`), 'reset'],
    ['kimi', stderr(`Error: ${QUOTA}`), 'credits'],
    ['opencode', print({ type: 'error', error: { data: { message: `${QUOTA} Please retry in 38.5s.`, statusCode: 429 } } }), 'short'],
    ['agy', print({ event: 'result', result: { status: 'ERROR', error: `${QUOTA} {"retryDelay":"38s"}` } }), 'short'],
    ['agy', print({ event: 'result', result: { status: 'ERROR', error: `RESOURCE_EXHAUSTED: ${QUOTA}` } }), 'limit'],
    ['agy', print({ event: 'result', result: { status: 'ERROR', error: QUOTA } }), 'credits'],
    ['opencode', stderr(`Error: ${RESET}\n    at request (cli.js:1:1)`), 'reset'],
    ['opencode', print({ type: 'error', error: { data: { message: 'Insufficient balance' } } }), 'credits'],
    ['agy', stderr(`Error: ${RESET}`), 'reset'],
    ['agy', print({ event: 'result', result: { status: 'ERROR', error: 'You are out of credits' } }), 'credits'],
  ];

  let runLate = (name, body) => runPastSoftTimeout(name, `${body} process.exit(1);`);

  function assertLimit({ status, result }, provider, expected, label) {
    let refusal = availabilityRefusal(provider);
    assert.equal(status, 'error', label);
    if (expected === 'credits') {
      assert.deepEqual(result.providerLimit, { until: null, kind: 'credits' }, label);
      assert.equal(refusal, null, label);
    } else if (expected === null) {
      assert.equal(result.providerLimit, undefined, label);
      assert.equal(refusal.reported, false, label);
    } else {
      assert.deepEqual(result.providerLimit, { until: refusal.until }, label);
      let minutes = (refusal.until - Date.now()) / 60_000;
      let [least, most] = {
        reset: [118, 120],
        clock: [175, 182],
        limit: [4, 5],
        short: [0.3, 0.65],
      }[expected];
      assert.ok(minutes > least && minutes <= most, `${label}: ${minutes}`);
    }
  }

  it('records the limit the provider reported itself, early and late, and credits as their own kind', async () => {
    for (let [name, body, expected] of LIMITS) {
      let { provider } = PROFILES[name];
      fs.rmSync(AVAILABILITY, { force: true });
      stub(name, `${body} process.exitCode = 1;`);
      assertLimit(await run(PROFILES[name]), provider, expected, `early ${name}: ${body}`);
      fs.rmSync(AVAILABILITY, { force: true });
      assertLimit(await runLate(name, body), provider, expected, `late ${name}: ${body}`);
    }
    fs.rmSync(AVAILABILITY, { force: true });
  });

  it('records no limit that an answer or the output of a tool only mentions', async () => {
    let text = `The test log says: HTTP 429 Too Many Requests, rate limit exceeded, out of credits. 5-hour limit reached ∙ resets 3pm
weekly limit reached, session limit reached, Claude AI usage limit reached|${Math.floor(IN_THREE_HOURS / 1000)}
You're out of extra usage. You've hit your monthly spend limit. You're out of usage credits`;
    let quoting = {
      codex: print(
        { type: 'turn.started' },
        { type: 'item.completed', item: { id: 'a', type: 'command_execution', command: 'npm test', aggregated_output: text, exit_code: 1 } },
        { type: 'item.completed', item: { type: 'agent_message', text } },
      ),
      claude: print(
        { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'a', name: 'Bash', input: {} }] } },
        { type: 'user', message: { content: [{ type: 'tool_result', tool_use_id: 'a', content: text }] } },
        { type: 'assistant', message: { content: [{ type: 'text', text }] } },
      ),
      opencode: print({ type: 'tool_use', part: { type: 'tool', tool: 'bash', state: { status: 'completed', output: text } } }, { type: 'text', part: { text } }),
      kimi: print({ role: 'tool', content: text }, { role: 'assistant', content: text }),
      agy: print(
        { event: 'step_update', step_update: { step_type: 'tool', step_index: 1, state: 'DONE', tool_name: 'run_command', tool_info: { output: text } } },
        { event: 'step_update', step_update: { step_type: 'agent_response', step_index: 2, state: 'DONE', text_delta: text } },
      ),
    };
    let broken = `${stderr('Error: connection lost')} process.exitCode = 1;`;
    for (let [name, body] of Object.entries(quoting)) {
      fs.rmSync(AVAILABILITY, { force: true });
      for (let [end, status] of [[broken, 'error'], [ANSWERED[name], 'done']]) {
        stub(name, body + end);
        let task = await run(PROFILES[name]);
        assert.equal(task.status, status, `${name}: ${task.error}`);
        assert.equal(task.result.providerLimit, undefined, name);
        assert.equal(availabilityRefusal(PROFILES[name].provider), null, name);
      }
      assert.equal((await runLate(name, body + broken)).result.providerLimit, undefined, name);
    }
    fs.rmSync(AVAILABILITY, { force: true });
  });

  it('holds back only the model a limit names, and only when that model ran', async () => {
    let haiku = { provider: 'claude', model: 'claude-haiku-4-5' };
    let minutes = model => {
      let refusal = availabilityRefusal('claude', { model });
      return refusal ? Math.round((refusal.until - Date.now()) / 60_000) : null;
    };
    for (let [text, sonnetWait, haikuWait] of [
      [`You've hit your Sonnet limit · resets ${CLOCK}`, 'clock', null],
      ["You've reached your Sonnet limit for this week. Switch models?", 5, null],
      [`You've hit your Opus limit · resets ${CLOCK}`, 5, 5],
      ["You've reached your Fable limit for this week", 5, 5],
      [`You've hit your weekly limit · resets ${CLOCK}`, 'clock', 'clock'],
    ]) {
      fs.rmSync(AVAILABILITY, { force: true });
      stub('claude', `if (process.argv.some(arg => arg.includes('haiku'))) { ${ANSWERED.claude} } else { ${refused(text)} process.exitCode = 1; }`);
      let task = await run(CLAUDE, haiku);
      let matches = (wait, expected) => (expected === 'clock' ? wait >= 175 && wait <= 182 : wait === expected);
      assert.ok(matches(minutes(CLAUDE.model), sonnetWait), `${text}: ${minutes(CLAUDE.model)}`);
      assert.ok(matches(minutes(haiku.model), haikuWait), `${text}: ${minutes(haiku.model)}`);
      assert.equal(task.status, haikuWait ? 'error' : 'done', text);
      assert.equal(fallbacks(task), haikuWait === null ? 1 : fallbacks(task), text);
    }
    fs.rmSync(AVAILABILITY, { force: true });
  });

  it('starts another profile on a limit without work, and none on an overload or after work', async () => {
    let limited = refused('API Error: 429 Rate limit exceeded');
    for (let [name, body, next] of [
      ['claude', limited, 1],
      ['claude', PARTIAL.claude + limited, 0],
      ['claude', refused('Credit balance is too low'), 1],
      ['claude', PARTIAL.claude + refused('Credit balance is too low'), 0],
      ['claude', refused('API Error: 529 Overloaded'), 0],
      ['codex', print({ type: 'turn.failed', error: { message: 'Your workspace is out of credits.' } }), 1],
      ['opencode', PARTIAL.opencode + print({ type: 'error', error: { data: { message: 'HTTP 429' } } }), 0],
    ]) {
      fs.rmSync(AVAILABILITY, { force: true });
      stub(name, `${body} process.exitCode = 1;`);
      let task = await run(PROFILES[name], { provider: 'mock' });
      assert.equal(fallbacks(task), next, `${name}: ${body}`);
    }
    fs.rmSync(AVAILABILITY, { force: true });
  });

  it('moves a run without credits to the next profile of its group, else asks a person', async () => {
    let credits = { until: null, kind: 'credits' };
    let noCredits = refused('Credit balance is too low');
    let hint = async taskId => (await call('get_task_result', { task_id: taskId })).content[0].text;
    let settle = async (body, ...others) => {
      fs.rmSync(AVAILABILITY, { force: true });
      stub('claude', `${body} process.exitCode = 1;`);
      let taskId = await start(CLAUDE, ...others);
      let task = getTask(taskId);
      await until(() => task.status !== 'running', 'the task ended');
      return { task, taskId };
    };

    let { task: moved } = await settle(noCredits, { provider: 'mock' });
    assert.equal(moved.status, 'done');
    assert.equal(moved.result.providerLimit, undefined);
    assert.deepEqual(moved.liveEvents.find(event => event.type === 'provider_fallback').providerLimit, credits);

    let alone = await settle(noCredits);
    assert.equal(alone.task.status, 'error');
    assert.deepEqual(alone.task.result.providerLimit, credits);
    assert.match(await hint(alone.taskId), /A person must add credits/);

    let worked = await settle(PARTIAL.claude + noCredits, { provider: 'mock' });
    assert.equal(worked.task.status, 'error');
    assert.equal(fallbacks(worked.task), 0);
    assert.deepEqual(worked.task.result.providerLimit, credits);
    assert.match(await hint(worked.taskId), /Check what it did/);

    // The next profile cannot start at all: the missing credits stay the reason.
    fs.rmSync(path.join(ROOT, 'kimi'), { force: true });
    let { PATH } = process.env;
    process.env.PATH = ROOT;
    try {
      let refusedNext = await settle(noCredits, PROFILES.kimi);
      assert.equal(refusedNext.task.status, 'error');
      assert.deepEqual(refusedNext.task.result.providerLimit, credits);
      assert.match(await hint(refusedNext.taskId), /A person must add credits/);
    } finally {
      process.env.PATH = PATH;
    }
    fs.rmSync(AVAILABILITY, { force: true });
  });

  it('names the limit of a failed run in its hint, whatever its text says', async () => {
    let quota = { type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt: Math.floor(IN_THREE_HOURS / 1000), rateLimitType: 'five_hour' } };
    for (let body of [print(quota) + refused('Something else'), refused('weekly limit reached')]) {
      fs.rmSync(AVAILABILITY, { force: true });
      stub('claude', `${body} process.exitCode = 1;`);
      let taskId = await start(CLAUDE);
      let task = getTask(taskId);
      await until(() => task.status !== 'running', 'the task ended');
      assert.ok(task.result.providerLimit.until > Date.now(), body);
      let hint = (await call('get_task_result', { task_id: taskId })).content[0].text;
      assert.match(hint, /Rate limited/);
      assert.doesNotMatch(hint, /You can retry the task/);
    }
    fs.rmSync(AVAILABILITY, { force: true });
  });

  it('reads the record of a tool behind other text on its line, and starts no other profile after it or a cut one', async () => {
    let tools = {
      codex: { type: 'item.completed', item: { id: 'a', type: 'command_execution', command: 'x', aggregated_output: '', exit_code: 0 } },
      claude: { type: 'assistant', message: { content: [{ type: 'tool_use', id: 'a', name: 'Bash', input: {} }] } },
      opencode: { type: 'tool_use', part: { type: 'tool', tool: 'bash', state: { status: 'completed', output: '' } } },
      kimi: { role: 'assistant', tool_calls: [{ function: { name: 'bash', arguments: '{}' } }] },
      agy: { event: 'step_update', step_update: { step_type: 'tool', step_index: 1, state: 'DONE', tool_name: 'run_command' } },
    };
    for (let [name, tool] of Object.entries(tools)) {
      let line = JSON.stringify(tool);
      for (let [text, read] of [[line, true], [line.slice(0, 30), false], ['{"config":1}', false]]) {
        stub(name, `console.log(${JSON.stringify(`Downloading... ${text}`)}); process.exitCode = 1;`);
        let task = await run(PROFILES[name], { provider: 'mock' });
        assert.equal(fallbacks(task), 0, `${name}: ${text}`);
        assert.equal(task.status, 'error', name);
        if (read) assert.equal(task.result.toolCalls.length, 1, name);
        else assert.equal(task.result.mayHaveActed, true, name);
      }
    }
    stub('agy', "console.log('I changed the file as asked.'); process.exitCode = 1;");
    let answered = await run(PROFILES.agy, { provider: 'mock' });
    assert.equal(fallbacks(answered), 0);
    assert.equal(answered.result.response, 'I changed the file as asked.');
  });

  it('takes JSON of an unknown kind for an error only when the run has no normal end with an answer', async () => {
    let unknown = print({ level: 'info', msg: 'x' });
    for (let [name, answer] of Object.entries(ANSWERED)) {
      stub(name, unknown + answer);
      let task = await run(PROFILES[name]);
      assert.equal(task.status, 'done', `${name}: ${task.error}`);
      assert.deepEqual(task.result.errors, [], name);
      assert.ok(!task.liveEvents.some(event => event.type === 'error'), name);
      stub(name, `${unknown} process.exitCode = 1;`);
      let failed = await run(PROFILES[name], { provider: 'mock' });
      assert.equal(failed.status, 'error', name);
      assert.equal(fallbacks(failed), 0, name);
      if (name === 'agy') continue;
      stub(name, unknown);
      assert.equal((await run(PROFILES[name])).status, 'error', `${name}: no answer`);
      stub(name, `console.log('{"type":"cut'); ${answer}`);
      assert.equal((await run(PROFILES[name])).status, 'error', `${name}: a cut-off line`);
    }
  });

  it('takes a plain line of the output for no work and no limit, in every runner', async () => {
    let banner = "console.log('Update available: 1.2.3');";
    for (let name of Object.keys(PROFILES)) {
      fs.rmSync(AVAILABILITY, { force: true });
      stub(name, `${banner}${stderr(`Error: ${RESET}`)} process.exitCode = 1;`);
      let task = await run(PROFILES[name]);
      assert.equal(task.result.mayHaveActed, undefined, name);
      assert.ok(task.result.providerLimit?.until > Date.now() + 118 * 60_000, name);
      stub(name, `${banner} process.exitCode = 1;`);
      fs.rmSync(AVAILABILITY, { force: true });
      assert.equal(fallbacks(await run(PROFILES[name], { provider: 'mock' })), 1, name);
      stub(name, `process.stdout.write('{"type":"tool_u');${stderr(`Error: ${RESET}`)} process.exitCode = 1;`);
      let cut = await run(PROFILES[name], { provider: 'mock' });
      assert.equal(fallbacks(cut), 0, name);
      assert.equal(cut.result.mayHaveActed, true, name);
      assert.ok(cut.result.providerLimit, name);
    }
    fs.rmSync(AVAILABILITY, { force: true });
    loadConfig().limits.bootstrapTimeout = 0.5;
    stub('codex', banner + HOLD);
    assert.equal(fallbacks(await run(CODEX, { provider: 'mock' })), 1);
  });

  it('completes the record of a late result and keeps the rate limit it reports', async () => {
    let limited = {
      claude: print({ type: 'error', message: 'HTTP 429 Too Many Requests' }),
      codex: print({ type: 'turn.failed', message: 'HTTP 429 Too Many Requests' }),
    };
    for (let name of ['claude', 'codex']) {
      let { result } = await runPastSoftTimeout(name, `${limited[name]} process.exit(1);`);
      assert.equal(result.provider, name);
      assert.equal(result.routeCheck.expected, PROFILES[name].model);
      assert.equal(availabilityRefusal(name, { model: PROFILES[name].model })?.reason, 'cooldown');
    }
  });
});

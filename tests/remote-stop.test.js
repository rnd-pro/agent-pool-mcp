// Which remote process a stopped ssh step signals. The stub ssh only records its command: no PID named here is
// ever signalled, except the processes the last tests start themselves.
import { describe, it, before, beforeEach, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { buildSshSpawn, killRemoteProcess, parseRemotePid, remoteStopCommand } from '../src/runner/ssh.js';
import { claudeStepControls } from '../src/scheduler/step-controls.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-stop-'));
const COMMANDS = path.join(ROOT, 'commands.log');
const EXIT = path.join(ROOT, 'exit');
const VIOLATION = `${JSON.stringify({ type: 'system', subtype: 'init', apiKeySource: 'user' })}\n`;
const route = { provider: 'claude', model: 'claude-haiku-5-5', tier: 'routine' };

/** Feeds a remote step and returns its check, the confirmation and the commands sent to the host. */
async function stopAfter(...chunks) {
  let controls = claudeStepControls('claude', 'pipeline', route, null, 'stub-host');
  for (let chunk of chunks) controls.feed(chunk);
  let check = controls.finish([]);
  let isStopped = await check.remoteStop;
  let commands = fs.existsSync(COMMANDS) ? fs.readFileSync(COMMANDS, 'utf8').trim().split('\n') : [];
  return {
    check,
    isStopped,
    commands,
  };
}

describe('stopping the remote process of an ssh step', () => {
  let previousPath = process.env.PATH;

  before(() => {
    fs.writeFileSync(path.join(ROOT, 'ssh'), `#!/bin/sh\nprintf '%s\\n' "$2" >> '${COMMANDS}'\nexit "$(cat '${EXIT}')"\n`, { mode: 0o755 });
    process.env.PATH = `${ROOT}${path.delimiter}${previousPath}`;
  });

  beforeEach(() => {
    fs.writeFileSync(COMMANDS, '');
    fs.writeFileSync(EXIT, '0');
  });

  after(() => {
    process.env.PATH = previousPath;
    fs.rmSync(ROOT, { recursive: true, force: true });
  });

  it('signals the whole PID wherever the output is split', async () => {
    let text = `REMOTE_PID:12345\n${VIOLATION}`;
    for (let at = 1; at < 'REMOTE_PID:12345\n'.length + 1; at++) {
      fs.writeFileSync(COMMANDS, '');
      let { commands } = await stopAfter(text.slice(0, at), text.slice(at));
      assert.deepEqual(commands, [remoteStopCommand(12345)], `split at ${at}`);
    }
  });

  it('takes a line that ends with CRLF, wherever it is split', async () => {
    let line = 'REMOTE_PID:12345\r\n';
    for (let at = 1; at <= line.length; at++) {
      fs.writeFileSync(COMMANDS, '');
      let { commands } = await stopAfter(line.slice(0, at), line.slice(at) + VIOLATION);
      assert.deepEqual(commands, [remoteStopCommand(12345)], `split at ${at}`);
    }
  });

  it('takes the first valid line only, and none from the output of the agent', async () => {
    let first = await stopAfter('REMOTE_PID:12345\nREMOTE_PID:777\n', 'REMOTE_PID:888\n', VIOLATION);
    assert.deepEqual(first.commands, [remoteStopCommand(12345)]);
    fs.writeFileSync(COMMANDS, '');
    let later = await stopAfter('{"type":"other"}\nREMOTE_PID:777\n', VIOLATION);
    assert.deepEqual(later.commands, ['']);
  });

  for (let [label, output] of [
    ['PID 0', 'REMOTE_PID:0\n'],
    ['PID 1', 'REMOTE_PID:1\n'],
    ['a negative PID', 'REMOTE_PID:-5\n'],
    ['text before it on its line', 'Welcome REMOTE_PID:12345\n'],
    ['no PID line', ''],
  ]) {
    it(`signals nothing and says so for ${label}`, async () => {
      let { check, commands } = await stopAfter(output, VIOLATION);
      assert.deepEqual(commands, ['']);
      assert.equal(check.failed, true);
      assert.match(check.doubt, /may still run: it reported no PID/);
    });
  }

  it('signals nothing for a PID line that never ended', async () => {
    let { commands } = await stopAfter(VIOLATION, 'REMOTE_PID:12345');
    assert.deepEqual(commands, ['']);
    assert.equal(parseRemotePid('REMOTE_PID:12345'), 12345);
    assert.equal(parseRemotePid('REMOTE_PID:12345\n'.repeat(2)), null);
    for (let pid of [0, 1, -5, 1.5, NaN, '12345']) assert.throws(() => remoteStopCommand(pid), /Invalid remote PID/);
  });

  it('reports the doubt apart from the error, and whether the host confirmed the stop', async () => {
    let confirmed = await stopAfter('REMOTE_PID:12345\n', VIOLATION);
    assert.equal(confirmed.isStopped, true);
    assert.match(confirmed.check.doubt, /may still run: its stop is not confirmed/);
    assert.doesNotMatch(confirmed.check.error, /may still run/);
    fs.writeFileSync(EXIT, '255');
    assert.equal(await killRemoteProcess('stub-host', 12345), false, 'a failed ssh is no confirmation');
  });

  it('echoes the PID on a line of its own after an unfinished line of a login script', () => {
    let { args } = buildSshSpawn({ host: 'stub-host', cwd: ROOT }, ['done'], ROOT, 'echo');
    let output = spawnSync('/bin/sh', ['-c', `printf Welcome; ${args[1]}`], { encoding: 'utf8' }).stdout;
    assert.ok(parseRemotePid(output.split('\n')[1]), output);
  });

  it('signals a group only when the process leads it', async () => {
    // `inner` shares the group of `outer`, like a process under an ssh server that starts no new session.
    let outer = spawn('/bin/sh', ['-c', 'sleep 60 & echo $!; wait; echo survived; sleep 60'], {
      detached: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    try {
      let inner = Number((await once(outer.stdout, 'data'))[0].toString());
      let survived = once(outer.stdout, 'data');
      assert.equal(spawnSync('/bin/sh', ['-c', remoteStopCommand(inner)]).status, 0);
      assert.match((await survived)[0].toString(), /survived/);
      assert.equal(outer.exitCode ?? outer.signalCode, null, 'the rest of the group was not signalled');

      let closed = once(outer, 'close');
      let stop = spawn('/bin/sh', ['-c', remoteStopCommand(outer.pid)]);
      let [code] = await once(stop, 'close');
      assert.equal(code, 0);
      // `close` needs the end of every holder of stdout: the child of the group leader ended too.
      await closed;
    } finally {
      try {
        process.kill(-outer.pid, 'SIGKILL');
      } catch { /* ended */ }
    }
  });
});

import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';

import { claudeRunGuard, decideToolUse, hookMatchers, RUN_GUARD_ENV } from '../src/runner/claude-run-guard.js';
import { processStopRefusal, protectedProcesses } from '../src/runner/process-guard.js';

const HOOK = fileURLToPath(new URL('../src/runner/claude-run-guard.js', import.meta.url));

// desktop 100 > backend 200 > Agent Pool 300 > this run 400 > shell 410 > hook 420; the run's server 430;
// another run 500 of the same Agent Pool, the backend's MCP server 310, an unrelated program 900.
const TREE = [
  [100, 1, 100, 'agent-portal-desktop'],
  [200, 100, 200, 'node'],
  [300, 200, 300, 'node'],
  [310, 200, 310, 'node'],
  [400, 300, 400, 'claude'],
  [410, 400, 410, 'zsh'],
  [420, 410, 410, 'node'],
  [430, 400, 430, 'node'],
  [500, 300, 500, 'claude'],
  [900, 1, 900, 'node'],
];

function table(rows = TREE) {
  return {
    readAt: 0,
    rows: new Map(rows.map(([pid, ppid, pgid, name]) => [pid, { pid, ppid, pgid, name }])),
  };
}

let guarded = () => protectedProcesses({
  table: table(),
  pid: 420,
  launcherPid: 300,
});
let refusal = command => processStopRefusal(command, guarded);

describe('protected Portal processes', () => {
  it('covers the desktop app, the backend, their children and other runs, not the run itself', () => {
    assert.deepEqual([...guarded().pids].sort((a, b) => a - b), [100, 200, 300, 310, 500]);
  });

  it('knows a backend from its port file after the run lost its launcher', () => {
    let orphan = TREE.map(row => (row[0] === 400 ? [400, 1, 400, 'claude'] : row)).filter(([pid]) => pid !== 100);
    let { pids } = protectedProcesses({
      table: table(orphan),
      pid: 420,
      launcherPid: 299,
      portalPids: [200],
    });
    assert.deepEqual([...pids].sort((a, b) => a - b), [200, 300, 310, 500]);
  });
});

describe('processStopRefusal', () => {
  for (let command of [
    'kill 200',
    'kill -9 100',
    'kill -s TERM 310',
    'kill -- -300',
    'kill -9 -1',
    'cd web && kill 200',
    'PID=200; kill $PID',
    'for p in 200 310; do kill $p; done',
    'echo 200 | xargs kill -9',
    'bash -c "kill 200"',
    'kill 200 > out.log 2>&1',
    'node -e "process.kill(200)"',
    'kill $(lsof -ti:49260)',
    'kill -9 `lsof -t -i :3000`',
    'lsof -ti:49260 | xargs kill -9',
    'lsof -ti tcp:49260 | xargs -I{} kill {}',
    'PIDS=$(pgrep -f backend.js); kill $PIDS',
    'bash -c \'kill $(lsof -ti:49260)\'',
    'pkill -f backend.js',
    'sudo killall node',
    'fuser -k 49260/tcp',
    'pkill -P 200',
  ]) {
    it(`refuses ${command}`, () => assert.ok(refusal(command)));
  }

  for (let command of [
    'kill 430',
    'kill -9 900',
    'node server.js & kill $!',
    'node server.js & PID=$!; sleep 1; ps -p $PID; kill $PID',
    'kill 430; lsof -i:3000',
    'kill -0 200',
    'kill -l',
    'pkill -P $$',
    'grep -rn "pkill" src',
    'git log --grep "kill 200"',
    'lsof -ti:49260',
  ]) {
    it(`allows ${command}`, () => assert.equal(refusal(command), null));
  }

  it('refuses a kill when the process table cannot be read', () => {
    assert.match(processStopRefusal('kill 5', () => {
      throw new Error('no ps');
    }), /could not be read/);
  });
});

describe('the run guard hook', () => {
  let launcher;

  before(async () => {
    // Stands for the backend: it runs the hook as its child and has another child the run did not start.
    launcher = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
    await once(launcher, 'spawn');
  });

  after(() => launcher.kill());

  it('judges the shell commands of every stage', () => {
    for (let stage of [null, 'execute', 'audit']) {
      let guard = claudeRunGuard({ stage });
      assert.ok(hookMatchers(guard).includes('Bash'));
      assert.match(decideToolUse({ tool_name: 'Bash', tool_input: { command: 'kill 200' } }, guard, { readProtected: guarded }),
        /belongs to the Agent Portal/);
    }
  });

  it('answers a deny for a real sibling process', () => {
    let answer = spawnSync(process.execPath, [HOOK], {
      encoding: 'utf8',
      input: JSON.stringify({ tool_name: 'Bash', tool_input: { command: `kill ${launcher.pid}` } }),
      env: {
        ...process.env,
        [RUN_GUARD_ENV]: JSON.stringify(claudeRunGuard({ stage: 'execute' })),
      },
    });
    assert.equal(JSON.parse(answer.stdout).hookSpecificOutput.permissionDecision, 'deny');
  });
});

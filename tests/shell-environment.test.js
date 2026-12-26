// What the shells of an agent run see: a stub of each provider CLI records its arguments and environment, and starts a
// shell the way the CLI does (Claude Code: CLAUDE_ENV_FILE before the command; Codex: shell_environment_policy.set;
// Kimi Code: its own environment). Every path is a temporary folder of the test.
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { ISOLATION_ENV } from '../src/isolation/path-guard.js';
import { OperationLedger } from '../src/operations/operation-ledger.js';
import { runClaudeStreaming } from '../src/runner/claude-runner.js';
import { runCodexStreaming } from '../src/runner/codex-runner.js';
import { runKimiStreaming } from '../src/runner/kimi-runner.js';
import { SlotLedger } from '../src/runner/slot-ledger.js';
import { HARNESS_CLEAR_VARIABLES, HARNESS_PATH_VARIABLES, RUN_HOST_ENV } from '../src/runtime/harness-isolation.js';

const CLI = fileURLToPath(new URL('../src/operations/cli.js', import.meta.url));
const NODE = process.execPath;
const STUB = `#!${NODE}
const fs = require('node:fs');
fs.writeFileSync(process.env.STUB_RECORD, JSON.stringify({
  args: process.argv.slice(2),
  env: process.env,
}));
console.log(JSON.stringify({ type: 'system', subtype: 'init', session_id: 'session-test' }));
console.log(JSON.stringify({ type: 'thread.started', thread_id: 'thread-test' }));
console.log(JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'done' } }));
console.log(JSON.stringify({ type: 'turn.completed', usage: {} }));
console.log(JSON.stringify({ role: 'assistant', content: 'done' }));
console.log(JSON.stringify({ type: 'result', result: 'done' }));
`;

/** The environment each CLI gives its shell commands, from the arguments and environment it was started with. */
const SHELLS = {
  claude: ({ env }) => {
    let shell = spawnSync('/bin/sh', ['-c', `. "$CLAUDE_ENV_FILE"; exec "$0" -p 'JSON.stringify(process.env)'`, NODE], {
      env,
      encoding: 'utf8',
    });
    return JSON.parse(shell.stdout);
  },
  codex: ({ args, env }) => {
    let set = args.map(arg => /^shell_environment_policy\.set\.(\w+)=""$/.exec(arg)?.[1]).filter(Boolean);
    return {
      ...env,
      ...Object.fromEntries(set.map(name => [name, ''])),
    };
  },
  kimi: ({ env }) => env,
};

const RUNNERS = {
  claude: runClaudeStreaming,
  codex: runCodexStreaming,
  kimi: runKimiStreaming,
};

describe('the shells of an agent run', () => {
  let dir;
  let live;
  let profile;
  let saved;

  before(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'shell-environment-'));
    live = path.join(dir, 'live-state');
    profile = path.join(dir, 'live-profile');
    let bin = path.join(dir, 'bin');
    for (let folder of [live, profile, bin]) fs.mkdirSync(folder);
    for (let name of Object.keys(RUNNERS)) {
      fs.writeFileSync(path.join(bin, name), STUB, {
        mode: 0o755,
      });
    }
    // A profile without isolation: its command gets the environment of the shell as it is.
    fs.writeFileSync(path.join(live, 'agent-portal.json'), JSON.stringify({
      agentPortal: {
        hostResources: {
          rampMs: 0,
          profiles: {
            plain: {
              cpu: 1,
              ramMb: 64,
              light: true,
              isolation: 'standard',
              test: false,
            },
          },
        },
      },
    }));
  });

  after(() => {
    fs.rmSync(dir, {
      recursive: true,
      force: true,
    });
  });

  beforeEach(() => {
    saved = { ...process.env };
    delete process.env.AGENT_POOL_LEDGER_DIR;
    delete process.env.CLAUDE_ENV_FILE;
    Object.assign(process.env, {
      PATH: `${path.join(dir, 'bin')}${path.delimiter}${saved.PATH}`,
      STUB_RECORD: path.join(dir, 'record.json'),
      PORTAL_STATE_DIR: live,
      PORTAL_CONFIG_PATH: path.join(live, 'agent-portal.json'),
      AGENT_POOL_PROFILE_DIR: profile,
      CLAUDE_CONFIG_DIR: path.join(profile, 'claude'),
      CODEX_HOME: path.join(profile, 'codex'),
      KIMI_CODE_HOME: path.join(profile, 'kimi'),
    });
  });

  afterEach(() => {
    for (let name of Object.keys(process.env)) {
      if (!(name in saved)) delete process.env[name];
    }
    Object.assign(process.env, saved);
  });

  /** Starts a run of the provider and returns what its CLI was started with. */
  async function launch(provider) {
    await RUNNERS[provider]({
      prompt: 'Say hi',
      cwd: dir,
      timeout: 20,
    });
    return JSON.parse(fs.readFileSync(process.env.STUB_RECORD, 'utf8'));
  }

  /** `agent-pool op` in such a shell. The isolation of this test must not decide which ledger it uses. */
  function op(shellEnv, args, changes = {}) {
    let env = {
      ...shellEnv,
      ...changes,
    };
    for (let name of ['NODE_TEST_CONTEXT', ...Object.values(ISOLATION_ENV)]) delete env[name];
    return spawnSync(NODE, [CLI, 'op', ...args], {
      env,
      cwd: dir,
      encoding: 'utf8',
      timeout: 60_000,
    });
  }

  for (let provider of Object.keys(RUNNERS)) {
    it(`${provider}: no variable names the live state or the live profile`, async () => {
      let shellEnv = SHELLS[provider](await launch(provider));
      let naming = Object.entries(shellEnv).filter(([, value]) => value.includes(live) || value.includes(profile));
      assert.deepEqual(naming.map(([name]) => name), []);
    });

    it(`${provider}: agent-pool op reserves in the ledger of the installation, and its command does not see the path`, async () => {
      let shellEnv = SHELLS[provider](await launch(provider));
      let task = `T-${provider}`;
      let run = op(shellEnv, ['run', '--profile', 'plain', '--task', task, '--', NODE, '-p', 'JSON.stringify(process.env)']);
      assert.equal(run.status, 0, run.stderr);
      assert.doesNotMatch(run.stdout, /live-state|live-profile/);
      let ledger = new OperationLedger({
        ledger: new SlotLedger({
          dir: path.join(live, 'agent-pool-ledger'),
        }),
      });
      assert.ok(ledger.history().some(entry => entry.taskId === task));
      let status = op(shellEnv, ['status', '--json']);
      assert.ok(JSON.parse(status.stdout).history.some(entry => entry.taskId === task), status.stderr);
    });
  }

  it('Claude Code and Codex keep the paths for themselves, their hooks and MCP servers', async () => {
    for (let [provider, home] of [['claude', 'CLAUDE_CONFIG_DIR'], ['codex', 'CODEX_HOME']]) {
      let { env } = await launch(provider);
      for (let name of ['PORTAL_STATE_DIR', 'AGENT_POOL_PROFILE_DIR', home]) {
        assert.equal(env[name], process.env[name], `${provider} ${name}`);
      }
    }
  });

  it('a script the user named in CLAUDE_ENV_FILE still runs', async () => {
    let own = path.join(dir, "user's env.sh");
    fs.writeFileSync(own, 'export OWN_SETTING=kept\n');
    process.env.CLAUDE_ENV_FILE = own;
    let shellEnv = SHELLS.claude(await launch('claude'));
    assert.equal(shellEnv.OWN_SETTING, 'kept');
    assert.equal(shellEnv.PORTAL_STATE_DIR, undefined);
    assert.equal(shellEnv.CLAUDE_ENV_FILE, own, 'a run started from this shell finds the script of the user again');

    // A pool that Claude Code starts as an MCP server has the environment of the process, not of its shells.
    Object.assign(process.env, (await launch('claude')).env);
    assert.equal(SHELLS.claude(await launch('claude')).OWN_SETTING, 'kept');
  });

  it('Codex leaves the other rules of the shell policy to the configuration of the user', async () => {
    let { args, env } = await launch('codex');
    let policy = args.filter(arg => arg.startsWith('shell_environment_policy'));
    assert.ok(policy.length);
    // Filters replace an `exclude` or `include_only` list of the user, so what it hides would be visible.
    for (let arg of policy) assert.match(arg, /^shell_environment_policy\.set\.\w+=""$/);
    // Empty is not the default for each of them, so they are not there at all.
    for (let name of ['CLAUDE_CONFIG_DIR', 'KIMI_CODE_HOME']) assert.equal(env[name], undefined);
  });

  it('a command with paths or a home of its own does not reach the ledger of the installation', async () => {
    let shellEnv = SHELLS.claude(await launch('claude'));
    let other = path.join(dir, 'other');
    for (let changes of [{ PORTAL_STATE_DIR: other }, { HOME: path.join(dir, 'other-home') }]) {
      let task = `T-${Object.keys(changes)[0]}`;
      let run = op(shellEnv, ['run', '--profile', 'light-test', '--task', task, '--', NODE, '-e', ''], changes);
      assert.equal(run.status, 0, run.stderr);
      assert.doesNotMatch(op(shellEnv, ['status', '--json']).stdout, new RegExp(task));
    }
  });

  it('a script that runs the operation in its own process does not keep the paths', async () => {
    let shellEnv = SHELLS.claude(await launch('claude'));
    for (let name of ['NODE_TEST_CONTEXT', ...Object.values(ISOLATION_ENV)]) delete shellEnv[name];
    let script = `
      let { runOpCli } = await import(${JSON.stringify(pathToFileURL(CLI).href)});
      let code = await runOpCli(['run', '--profile', 'plain', '--', process.execPath, '-e', '']);
      console.log(JSON.stringify({ code, state: process.env.PORTAL_STATE_DIR ?? null }));
    `;
    let run = spawnSync(NODE, ['--input-type=module', '-e', script], {
      env: shellEnv,
      cwd: dir,
      encoding: 'utf8',
      timeout: 60_000,
    });
    assert.deepEqual(JSON.parse(run.stdout), {
      code: 0,
      state: null,
    }, run.stderr);
  });

  it('a lost reference stops agent-pool op instead of opening a second ledger', async () => {
    let shellEnv = SHELLS.claude(await launch('claude'));
    let status = op(shellEnv, ['status'], {
      [RUN_HOST_ENV]: path.join(path.dirname(shellEnv[RUN_HOST_ENV]), 'missing.json'),
    });
    assert.equal(status.status, 2);
    assert.match(status.stderr, /cannot be read/);
  });

  it('keeps the reference in a private folder outside the temporary and the working folder', async () => {
    let { env } = await launch('claude');
    let folder = path.dirname(env[RUN_HOST_ENV]);
    assert.equal(folder, path.join(os.homedir(), '.config', 'agent-pool', 'run-host'));
    assert.equal(fs.statSync(folder).mode & 0o777, 0o700);
    assert.equal(fs.statSync(env[RUN_HOST_ENV]).mode & 0o777, 0o600);
    assert.equal(path.dirname(env.CLAUDE_ENV_FILE), path.join(import.meta.dirname, '..', 'src', 'runner'));
  });

  it('refuses a changed or linked reference, and a new launch replaces it', async () => {
    let launched = await launch('claude');
    let file = launched.env[RUN_HOST_ENV];
    let original = fs.readFileSync(file, 'utf8');
    let status = () => op(SHELLS.claude(launched), ['status']);
    assert.equal(status().status, 0);

    fs.writeFileSync(file, JSON.stringify({
      ...JSON.parse(original),
      PATH: dir,
    }));
    assert.equal(status().status, 2);
    await launch('claude');
    assert.equal(fs.readFileSync(file, 'utf8'), original);

    let elsewhere = path.join(dir, 'elsewhere.json');
    fs.renameSync(file, elsewhere);
    fs.symlinkSync(elsewhere, file);
    assert.equal(status().status, 2);
    await launch('claude');
    assert.equal(fs.lstatSync(file).isFile(), true);
    assert.equal(status().status, 0);
  });

  it('takes only absolute ledger paths from a reference', () => {
    let folder = path.join(os.homedir(), '.config', 'agent-pool', 'run-host');
    let content = JSON.stringify({
      PATH: dir,
      PORTAL_STATE_DIR: live,
      PORTAL_CONFIG_PATH: 'relative.json',
      AGENT_POOL_LEDGER_DIR: 7,
    });
    let file = path.join(folder, `${crypto.createHash('sha256').update(content).digest('hex')}.json`);
    fs.mkdirSync(folder, {
      recursive: true,
      mode: 0o700,
    });
    fs.writeFileSync(file, content, {
      mode: 0o600,
    });
    let script = `
      let { adoptRunHost } = await import(${JSON.stringify(new URL('../src/runner/shell-environment.js', import.meta.url).href)});
      let env = { ${RUN_HOST_ENV}: ${JSON.stringify(file)} };
      adoptRunHost(env);
      console.log(JSON.stringify(env));
    `;
    let run = spawnSync(NODE, ['--input-type=module', '-e', script], {
      encoding: 'utf8',
    });
    assert.deepEqual(JSON.parse(run.stdout), {
      [RUN_HOST_ENV]: file,
      PORTAL_STATE_DIR: live,
    }, run.stderr);
  });

  for (let [label, spoil] of [
    ['open to others', folder => fs.chmodSync(folder, 0o777)],
    ['a link', (folder) => {
      fs.renameSync(folder, `${folder}-real`);
      fs.symlinkSync(`${folder}-real`, folder);
    }],
  ]) {
    it(`a folder that is ${label}: the run starts without the paths, and agent-pool op stops`, async (t) => {
      let folder = path.dirname((await launch('claude')).env[RUN_HOST_ENV]);
      t.after(() => {
        for (let name of [folder, `${folder}-real`]) {
          fs.rmSync(name, {
            recursive: true,
            force: true,
          });
        }
      });
      spoil(folder);
      let logged = t.mock.method(console, 'error', () => {});
      for (let provider of Object.keys(RUNNERS)) {
        let shellEnv = SHELLS[provider](await launch(provider));
        assert.doesNotMatch(Object.values(shellEnv).join('\n'), /live-state|live-profile/);
        let status = op(shellEnv, ['status']);
        assert.equal(status.status, 2);
        assert.match(status.stderr, /must be a real folder of this user/);
      }
      assert.ok(logged.mock.calls.some(call => /agent-pool op will not work/.test(call.arguments[0])));
    });
  }

  it('an isolated run drops the reference together with the paths', () => {
    for (let name of [...HARNESS_PATH_VARIABLES, RUN_HOST_ENV]) assert.ok(HARNESS_CLEAR_VARIABLES.includes(name));
  });
});

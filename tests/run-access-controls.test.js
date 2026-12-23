// Run controls added for the owner decisions of 2026-12-13: Google access outside the Portal hub (task
// trackers denied, Team Memory reads allowed), suspension at a safe checkpoint, the live model watch, the
// schedule and pipeline step controls, and the consultation deadline that excludes the wait for capacity.
import { describe, it, before, after, mock } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { builtInModelRouting, mergeModelRouting } from '../src/runner/model-routing.js';
import { accessEnv, agentAccessFromConfig, googleShellRefusal } from '../src/runner/agent-access.js';
import {
  RUN_GUARD_ENV,
  claudeRunControls,
  claudeRunGuard,
  decideToolUse,
  hookResponse,
} from '../src/runner/claude-run-guard.js';
import { releaseSuspend, requestSuspend, runControlFile, takeSuspension } from '../src/runner/run-controls.js';
import { createModelWatch } from '../src/runner/model-watch.js';

const policy = builtInModelRouting();
const HAIKU = 'claude-haiku-5-5';
const SONNET = 'claude-sonnet-5-5';
const OPUS = 'claude-opus-5-5';
const TRACKER = 'tracker-sheet-0000000001';
const TEAM_MEMORY_DOC = 'team-memory-doc-000000001';
const guardScript = fileURLToPath(new URL('../src/runner/claude-run-guard.js', import.meta.url));
const admitted = () => ({
  admitted: true,
  load: null,
});

const scopedConfig = {
  plugins: {
    'google-workspace': {
      agentScope: {
        enabled: true,
        deny: {
          files: ['private-folder-00000001'],
        },
      },
    },
    'tracker-queue': {
      sources: [
        {
          id: 'tracker',
          spreadsheetId: TRACKER,
        },
      ],
    },
  },
};

let event = (tool_name, tool_input = {}) => ({
  tool_name,
  tool_input,
});

describe('Google access outside the Portal hub', () => {
  let access = agentAccessFromConfig(scopedConfig);

  it('is off without the agent scope and denies the trackers and the deny list with it', () => {
    assert.deepEqual(agentAccessFromConfig({}), {
      enforced: false,
      deniedIds: [],
    });
    assert.equal(access.enforced, true);
    assert.deepEqual(access.deniedIds.sort(), ['private-folder-00000001', TRACKER].sort());
    let trackersOpen = agentAccessFromConfig({
      plugins: {
        ...scopedConfig.plugins,
        'google-workspace': {
          agentScope: {
            enabled: true,
            deny: {
              trackerSources: false,
            },
          },
        },
      },
    });
    assert.deepEqual(trackersOpen.deniedIds, []);
  });

  it('refuses shell commands that reach Google directly or name a denied file, and allows the rest', () => {
    let refused = [
      `curl -s https://sheets.googleapis.com/v4/spreadsheets/${TRACKER}/values/A1`,
      'curl https://www.googleapis.com/drive/v3/files',
      'gcloud auth print-access-token',
      '/usr/local/bin/gsutil ls gs://bucket',
      'cd tools && gws sheets get x',
      'python3 -c "from googleapiclient.discovery import build"',
      'node -e "require(\'googleapis\')"',
      `echo ${TRACKER}`,
      'open https://docs.google.com/document/d/abc/edit',
    ];
    let guard = claudeRunGuard({
      stage: 'execute',
      access,
    }, policy);
    let decide = (tool, command) => decideToolUse(event(tool, {
      command,
    }), guard, {
      admit: admitted,
    });
    for (let command of refused) {
      assert.ok(googleShellRefusal(command, access), command);
      for (let tool of ['Bash', 'Monitor']) assert.match(decide(tool, command) ?? '', /This shell command is refused/, `${tool}: ${command}`);
    }
    assert.match(decideToolUse(event('Monitor', {
      ws: {
        url: `wss://example.com/${TRACKER}`,
      },
    }), guard, {
      admit: admitted,
    }) ?? '', /outside every agent route/, 'a WebSocket monitor may not name a denied file');
    let allowed = [
      'npm test',
      'git log --oneline -3',
      'curl -s https://example.com/status',
      `grep -rn ${TEAM_MEMORY_DOC.slice(0, 8)} notes`,
    ];
    for (let command of allowed) {
      assert.equal(googleShellRefusal(command, access), null, command);
      for (let tool of ['Bash', 'Monitor']) assert.equal(decide(tool, command), null, `${tool}: ${command}`);
    }
    assert.equal(googleShellRefusal('gcloud auth list', agentAccessFromConfig({})), null, 'measured only without the agent scope');
  });

  it('applies to every stage and role: tracker access refused, Team Memory reads allowed', () => {
    for (let stage of ['execute', 'audit', 'consult', 'orchestrate', 'schedule', null]) {
      let guard = claudeRunGuard({
        stage,
        access,
      }, policy);
      assert.match(decideToolUse(event('mcp__agent-portal__call_tool', {
        name: 'google_sheets_get_values',
        arguments: {
          spreadsheetId: TRACKER,
          range: 'A1:Z',
        },
      }), guard, { admit: admitted }), /outside every agent route/, `${stage}: tracker read over MCP`);
      assert.match(decideToolUse(event('mcp__google-drive__read_file_content', {
        fileId: TRACKER,
      }), guard, { admit: admitted }), /outside every agent route/, `${stage}: tracker read through another MCP server`);
      assert.match(decideToolUse(event('Bash', {
        command: `curl https://sheets.googleapis.com/v4/spreadsheets/${TRACKER}`,
      }), guard, { admit: admitted }), /refused/, `${stage}: tracker read over the shell`);
      assert.equal(decideToolUse(event('mcp__agent-portal__call_tool', {
        name: 'google_docs_get_document',
        arguments: {
          documentId: TEAM_MEMORY_DOC,
        },
      }), guard, { admit: admitted }), null, `${stage}: Team Memory read through the hub`);
      assert.equal(decideToolUse(event('Read', {
        file_path: 'README.md',
      }), guard, { admit: admitted }), null);
    }
  });

  it('hooks the shell and MCP tools of every run and starts it without Google credentials', () => {
    let slotDir = fs.mkdtempSync(path.join(os.tmpdir(), 'access-slot-'));
    let controls = claudeRunControls(claudeRunGuard({
      stage: 'execute',
      access,
    }, policy), {
      hookCommand: 'hook',
      slotDir,
    });
    let settings = JSON.parse(controls.args[controls.args.indexOf('--settings') + 1]);
    let matcher = settings.hooks.PreToolUse[0].matcher.split('|');
    assert.ok(matcher.includes('Bash') && matcher.includes('mcp__.*'));
    assert.ok('GOOGLE_APPLICATION_CREDENTIALS' in controls.env);
    assert.equal(controls.env.GOOGLE_APPLICATION_CREDENTIALS, undefined);
    assert.equal(controls.env.CLOUDSDK_CONFIG, path.join(slotDir, 'gcloud'));
    assert.deepEqual(accessEnv(agentAccessFromConfig({}), slotDir), {});
    fs.rmSync(slotDir, {
      recursive: true,
      force: true,
    });
  });

  it('refuses a tracker call through the hook process itself', () => {
    let guard = claudeRunGuard({
      stage: 'execute',
      access,
    }, policy);
    let run = spawnSync(process.execPath, [guardScript], {
      input: JSON.stringify(event('Bash', { command: `gcloud sheets read ${TRACKER}` })),
      env: {
        ...process.env,
        [RUN_GUARD_ENV]: JSON.stringify(guard),
      },
      encoding: 'utf8',
    });
    assert.equal(run.status, 0);
    assert.equal(JSON.parse(run.stdout).hookSpecificOutput.permissionDecision, 'deny');
  });
});

describe('suspension at a safe checkpoint', () => {
  it('refuses the next tool call and ends the turn once requested, and records the checkpoint', () => {
    let taskId = `suspend-${process.pid}`;
    let controlFile = runControlFile(taskId);
    let guard = {
      ...claudeRunGuard({ stage: 'execute' }, policy),
      controlFile,
    };
    let call = JSON.stringify(event('Read', { file_path: 'a.js' }));
    assert.equal(hookResponse(call, JSON.stringify(guard)), null, 'no request: the run goes on');
    assert.deepEqual(claudeRunControls(guard, {
      hookCommand: 'hook',
      controlFile,
    }).args.includes('--settings'), true);

    requestSuspend(taskId, 'owner pause');
    assert.equal(releaseSuspend(taskId), true, 'a request not reached yet can be withdrawn');
    assert.equal(hookResponse(call, JSON.stringify(guard)), null);

    requestSuspend(taskId, 'owner pause');
    let response = hookResponse(call, JSON.stringify(guard));
    assert.equal(response.continue, false);
    assert.match(response.stopReason, /safe checkpoint: owner pause/);
    assert.equal(response.hookSpecificOutput.permissionDecision, 'deny');
    let reached = takeSuspension(controlFile);
    assert.equal(reached.reason, 'owner pause');
    assert.equal(fs.existsSync(controlFile), false);
    assert.equal(takeSuspension(controlFile), null, 'read once');
  });

  it('treats a run that ended without reaching the checkpoint as finished', () => {
    let taskId = `finished-${process.pid}`;
    requestSuspend(taskId);
    assert.equal(takeSuspension(runControlFile(taskId)), null);
    assert.equal(fs.existsSync(runControlFile(taskId)), false);
  });
});

describe('live model watch', () => {
  let watch = (route, routing = policy) => {
    let stops = [];
    let handle = createModelWatch({
      route,
      subagentModel: HAIKU,
      onStop: stop => stops.push(stop),
      policy: routing,
      record: false,
    });
    return {
      handle,
      stops,
    };
  };
  let init = model => ({
    type: 'system',
    subtype: 'init',
    apiKeySource: 'none',
    model,
  });
  let assistant = (model, parent = null) => ({
    type: 'assistant',
    parent_tool_use_id: parent,
    message: {
      model,
    },
  });

  it('stops at the first report of an unauthorized model, once', () => {
    let { handle, stops } = watch({ model: HAIKU, tier: 'routine', provider: 'claude' });
    handle.feed(`${JSON.stringify(init(OPUS))}\n${JSON.stringify(assistant(OPUS))}\n`);
    assert.equal(stops.length, 1);
    assert.equal(stops[0].reason, 'model_unauthorized');
    assert.equal(stops[0].model, OPUS);
    assert.equal(handle.stop.reason, 'model_unauthorized');
  });

  it('lets the route model, the sub-agent model and an allowed lower-tier deviation run', () => {
    let { handle, stops } = watch({ model: SONNET, tier: 'planning', provider: 'claude' });
    handle.observe(init(SONNET));
    handle.observe(assistant(HAIKU, 'toolu_1'));
    handle.observe(assistant(HAIKU));
    assert.deepEqual(stops, []);
    let higher = watch({ model: HAIKU, tier: 'routine', provider: 'claude' });
    higher.handle.observe(assistant(SONNET));
    assert.equal(higher.stops[0]?.reason, 'model_unauthorized', 'a higher tier than the route is unauthorized');
    let strict = watch({ model: SONNET, tier: 'planning', provider: 'claude' }, mergeModelRouting(policy, { observedModel: { deviations: 'none' } }));
    strict.handle.observe(assistant(HAIKU));
    assert.equal(strict.stops[0]?.reason, 'model_unauthorized', 'no deviation allowed');
    let listed = watch({ model: SONNET, tier: 'planning', provider: 'claude' }, mergeModelRouting(policy, { observedModel: { deviations: 'none', allowedModels: [HAIKU, OPUS] } }));
    listed.handle.observe(assistant(HAIKU));
    listed.handle.observe(assistant(OPUS));
    assert.equal(listed.stops[0]?.model, OPUS, 'an allowed model list never admits a premium model');
  });
});

describe('schedule and pipeline step controls', () => {
  let configDir;
  let previous;

  before(() => {
    previous = process.env.AGENT_PORTAL_CONFIG_DIR;
    configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'step-controls-'));
    process.env.AGENT_PORTAL_CONFIG_DIR = configDir;
  });

  after(() => {
    if (previous === undefined) delete process.env.AGENT_PORTAL_CONFIG_DIR;
    else process.env.AGENT_PORTAL_CONFIG_DIR = previous;
    fs.rmSync(configDir, {
      recursive: true,
      force: true,
    });
  });

  let route = {
    provider: 'claude',
    model: SONNET,
    tier: 'planning',
  };
  let run = models => models.map(model => ({
    type: 'assistant',
    parent_tool_use_id: null,
    message: {
      model,
    },
  }));

  it('guards a Claude Code step and records requested against actual models', async () => {
    let { claudeStepControls } = await import('../src/scheduler/step-controls.js');
    assert.equal(claudeStepControls('codex', 'schedule', route), null);
    let controls = claudeStepControls('claude', 'schedule', route);
    assert.equal(JSON.parse(controls.env[RUN_GUARD_ENV]).stage, 'schedule');
    assert.ok(controls.args.includes('--settings'));
    let deviation = controls.finish(run([HAIKU]));
    assert.equal(deviation.failed, false);
    assert.equal(deviation.routeCheck.requested, SONNET);
    assert.deepEqual(deviation.routeCheck.actual, [HAIKU]);
    assert.equal(deviation.routeCheck.action, 'alert');

    let pipeline = claudeStepControls('claude', 'pipeline', route);
    let unauthorized = pipeline.finish(run([OPUS]));
    assert.equal(unauthorized.failed, true);
    assert.equal(unauthorized.routeCheck.action, 'stop');
    assert.match(unauthorized.error, /Unauthorized model/);
  });

  it('stops the step process at the first report of an unauthorized model', async () => {
    let { claudeStepControls } = await import('../src/scheduler/step-controls.js');
    let controls = claudeStepControls('claude', 'pipeline', route);
    let child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
      detached: true,
      stdio: 'ignore',
    });
    let closed = new Promise(resolve => child.on('exit', (code, signal) => resolve(signal ?? code)));
    controls.attach(child);
    controls.feed(`${JSON.stringify(run([OPUS])[0])}\n`);
    assert.ok(await closed, 'the process group was stopped');
    let check = controls.finish([]);
    assert.equal(check.failed, true);
    assert.equal(check.routeCheck.action, 'stop');
    assert.deepEqual(check.routeCheck.unauthorized, [OPUS]);
  });
});

describe('consultation deadline', () => {
  it('starts counting when the run is admitted, not while it waits for capacity', async () => {
    let { awaitVerdict } = await import('../src/tools/consult.js');
    mock.timers.enable({ apis: ['setTimeout'] });
    try {
      let admit;
      let admittedPromise = new Promise(resolve => {
        admit = resolve;
      });
      let answered = false;
      let verdict = awaitVerdict(new Promise(() => {}), admittedPromise, 'consult-wait', null, 1).then((answer) => {
        answered = true;
        return answer;
      });
      mock.timers.tick(3_600_000);
      await Promise.resolve();
      assert.equal(answered, false, 'an hour in the queue does not use up the limit');
      admit(true);
      await new Promise(resolve => setImmediate(resolve));
      mock.timers.tick(61_000);
      let answer = await verdict;
      assert.equal(answered, true);
      assert.ok(answer);
    } finally {
      mock.timers.reset();
    }
  });
});

// The optional operation guard of pool-launched Claude Code runs and the memory-based agent admission flag.
// Coverage is shown with a stub CLI that applies the `--settings` hooks Agent Pool passes the way the
// documented PreToolUse contract does (event JSON on stdin, a deny decision on stdout); no model is called
// and no user or project settings file is read or written.
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';

import { classifyCommand, commandSegments, operationGuardRefusal } from '../src/operations/command-classes.js';
import { RUN_GUARD_ENV, claudeRunControls, claudeRunGuard, readOperationGuard } from '../src/runner/claude-run-guard.js';
import { calculateCapacity } from '../src/runner/process-manager.js';
import { agentAdmissionMode } from '../src/operations/profiles.js';

const ROUTING = {
  nativeSubagents: {
    tier: 'routine',
    maxConcurrent: 2,
    admission: false,
    maxPerRun: 4,
    types: ['Explore'],
  },
  models: {
    claude: {
      routine: 'claude-haiku-fixture',
    },
  },
  orchestrateOnlyStages: [],
  readOnlyStages: [],
};

/**
 * The stub CLI: reads `--settings` like Claude Code, and for one tool call runs every PreToolUse hook whose
 * matcher matches, with the event on stdin; returns the decision.
 */
function stubClaudeToolCall(args, env, event) {
  let settings = JSON.parse(args[args.indexOf('--settings') + 1]);
  for (let entry of settings.hooks?.PreToolUse ?? []) {
    let matcher = new RegExp(`^(${entry.matcher === '*' ? '.*' : entry.matcher})$`);
    if (!matcher.test(event.tool_name)) continue;
    for (let hook of entry.hooks) {
      let run = spawnSync('/bin/sh', ['-c', hook.command], {
        input: JSON.stringify(event),
        env: { ...process.env, ...env },
        encoding: 'utf8',
      });
      if (run.status === 2) return { decision: 'deny', reason: run.stderr };
      let output = run.stdout.trim() ? JSON.parse(run.stdout) : null;
      let decision = output?.hookSpecificOutput?.permissionDecision;
      if (decision) return { decision, reason: output.hookSpecificOutput.permissionDecisionReason };
    }
  }
  return { decision: 'none' };
}

const bash = command => ({
  hook_event_name: 'PreToolUse',
  tool_name: 'Bash',
  tool_input: {
    command,
    description: 'fixture',
    run_in_background: false,
  },
  tool_use_id: 'toolu_fixture',
});

describe('operation guard', () => {
  it('classifies heavy commands and passes wrapped or light ones', () => {
    assert.equal(classifyCommand('npm test').profile, 'heavy-test');
    assert.equal(classifyCommand('cd app && npm run test:unit -- --watch=false').profile, 'heavy-test');
    assert.equal(classifyCommand('NODE_ENV=test node --test tests/a.test.js').profile, 'heavy-test');
    assert.equal(classifyCommand('npm ci').profile, 'install');
    assert.equal(classifyCommand('nice -n 10 npm run build').profile, 'build');
    assert.equal(classifyCommand('npx playwright test').profile, 'browser');
    assert.equal(classifyCommand('agent-pool op run --profile heavy-test -- npm test').heavy, false);
    assert.equal(classifyCommand("'/x/node' '/y/src/operations/cli.js' op run --profile build -- npm run build").heavy, false);
    assert.equal(classifyCommand('git status && ls').heavy, false);
    assert.equal(classifyCommand('node scripts/measure.mjs').heavy, false, 'a script that starts a browser inside is not seen');
    assert.deepEqual(commandSegments('a && b | c; d'), ['a', 'b', 'c', 'd']);
    assert.match(operationGuardRefusal('npm test', '[mark]'), /agent-pool op run --profile heavy-test/);
  });

  it('is off by default: no Bash hook is added for it and the guard has no operations', () => {
    assert.equal(readOperationGuard({}), null);
    let guard = claudeRunGuard({ stage: null, access: { enforced: false }, operations: null }, ROUTING);
    let { args } = claudeRunControls(guard, { hookCommand: 'hook' });
    let settings = args.includes('--settings') ? JSON.parse(args[args.indexOf('--settings') + 1]) : null;
    let matchers = settings?.hooks?.PreToolUse?.map(entry => entry.matcher).join('|') ?? '';
    assert.doesNotMatch(matchers, /Bash/);
  });

  it('when required, the injected hook denies an unwrapped heavy command and allows a wrapped one (stub CLI)', () => {
    let operations = readOperationGuard({ AGENT_POOL_OPERATION_GUARD: 'require' });
    assert.equal(operations.mode, 'require');
    let guard = claudeRunGuard({ stage: null, access: { enforced: false }, operations }, ROUTING);
    let { args, env } = claudeRunControls(guard);
    let denied = stubClaudeToolCall(args, env, bash('npm test'));
    assert.equal(denied.decision, 'deny');
    assert.match(denied.reason, /op run --profile heavy-test/);
    let monitor = stubClaudeToolCall(args, env, { ...bash('npm run build'), tool_name: 'Monitor' });
    assert.equal(monitor.decision, 'deny');
    let wrapped = stubClaudeToolCall(args, env, bash(`${operations.wrapper} --profile heavy-test -- npm test`));
    assert.equal(wrapped.decision, 'none');
    let light = stubClaudeToolCall(args, env, bash('git diff --stat'));
    assert.equal(light.decision, 'none');
    assert.ok(env[RUN_GUARD_ENV].includes('"operations"'));
  });
});

describe('agent admission mode flag', () => {
  let input = {
    cpuCount: 14,
    loadRatio1m: 0.1,
    availableMemoryBytes: 32 * 1024 ** 3,
    external: 0,
    trackedChildren: 0,
    runningTaskCount: 0,
    estimatedNewTaskBytes: 512 * 1024 ** 2,
    memoryReserveBytes: 512 * 1024 ** 2,
  };

  it('stays on the CPU-halves limit by default', () => {
    assert.equal(agentAdmissionMode({}), 'cpu');
    assert.equal(calculateCapacity(input).recommendedMaxParallelTasks, 7);
  });

  it('A10: in memory mode, ample memory admits 12 agents at once (more than the 7 of the default)', () => {
    assert.equal(agentAdmissionMode({ AGENT_POOL_AGENT_ADMISSION: 'memory' }), 'memory');
    let capacity = calculateCapacity({ ...input, mode: 'memory' });
    assert.ok(capacity.recommendedMaxParallelTasks >= 12, `limit ${capacity.recommendedMaxParallelTasks}`);
    let swapped = calculateCapacity({ ...input, mode: 'memory', memoryConstrained: 'swap 95% used' });
    assert.equal(swapped.state, 'constrained');
    assert.equal(swapped.reason, 'memory');
    let busy = calculateCapacity({ ...input, mode: 'memory', loadRatio1m: 1.25 });
    assert.ok(busy.recommendedMaxParallelTasks < capacity.recommendedMaxParallelTasks, 'load still scales it down');
  });
});

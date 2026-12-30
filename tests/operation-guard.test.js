// The optional operation guard of pool-launched Claude Code runs and the agent admission mode.
// Coverage is shown with a stub CLI that applies the `--settings` hooks Agent Pool passes the way the
// documented PreToolUse contract does (event JSON on stdin, a deny decision on stdout); no model is called
// and no user or project settings file is read or written.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { classifyCommand, commandWorkers, heavyCommandRules, limitWorkers, operationGuardRefusal } from '../src/operations/command-classes.js';
import { RUN_GUARD_ENV, claudeRunControls, claudeRunGuard, decideToolUse, readOperationGuard } from '../src/runner/claude-run-guard.js';
import { calculateCapacity } from '../src/runner/process-manager.js';
import { decideAntigravityToolUse } from '../src/runner/antigravity-run-guard.js';
import { openCodePermissionsForRun } from '../src/runner/opencode-runner.js';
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
    assert.equal(classifyCommand('NODE_ENV=test node --test tests/*.test.js').profile, 'heavy-test');
    assert.equal(classifyCommand('npm ci').profile, 'install');
    assert.equal(classifyCommand('nice -n 10 npm run build').profile, 'build');
    assert.equal(classifyCommand('npx playwright test').profile, 'browser');
    assert.equal(classifyCommand('agent-pool op run --profile heavy-test -- npm test').heavy, false);
    assert.equal(classifyCommand("'/x/node' '/y/src/operations/cli.js' op run --profile build -- npm run build").heavy, false);
    assert.equal(classifyCommand('git status && ls').heavy, false);
    assert.equal(classifyCommand('node scripts/measure.mjs').heavy, false, 'a script that starts a browser inside is not seen');
    assert.match(operationGuardRefusal('npm test', '[mark]'), /agent-pool op run --profile heavy-test/);
  });

  it('tells compilers of native code from bundlers, which need far less memory', () => {
    let builds = {
      'npx tsc --noEmit': 'build',
      'npx vite build': 'build',
      'cargo build --release': 'native-build',
      'npx tauri build --config tauri.json': 'native-build',
      'go build ./...': 'native-build',
      'make -j4 all': 'native-build',
      'docker buildx build .': 'native-build',
      'npm run build && cargo build': 'native-build',
      'cargo build && cargo test': 'heavy-test',
      'npm ci && npm run build': 'install',
    };
    for (let [command, profile] of Object.entries(builds)) assert.equal(classifyCommand(command).profile, profile, command);
    assert.match(operationGuardRefusal('cargo build', '[mark]'), /op run --profile native-build/);
    assert.equal(classifyCommand('npx tauri dev').heavy, false);
  });

  it('judges every command of a line by itself, whatever starts it', () => {
    let wrapped = 'agent-pool op run --profile heavy-test -- npm test';
    let heavy = {
      [`${wrapped}; npm run build`]: 'build',
      'echo agent-pool op run && npm test': 'heavy-test',
      'timeout 600 npm run test:unit': 'heavy-test',
      'npm --prefix app test': 'heavy-test',
      'npm run --prefix app test': 'heavy-test',
      'pnpm -C app test': 'heavy-test',
      "sh -c 'cd app && npm test'": 'heavy-test',
      'result=$(npm test)': 'heavy-test',
      'ls *.test.js | xargs node --test': 'heavy-test',
      '/opt/node/bin/node --import ./setup.js --test --test-concurrency 4 test/*.test.js': 'heavy-test',
      'node_modules/.bin/vitest run': 'heavy-test',
      'node node_modules/jest/bin/jest.js': 'heavy-test',
      'npx --yes vitest@3': 'heavy-test',
      'npm exec -- playwright test': 'browser',
      'node --test test/browser/a.test.js': 'browser',
      'npm ci && npm test': 'heavy-test',
      yarn: 'install',
    };
    for (let [command, profile] of Object.entries(heavy)) assert.equal(classifyCommand(command).profile, profile, command);
    let light = [
      wrapped,
      `cd app && ${wrapped}`,
      "agent-pool op run --profile build -- sh -c 'npm ci && npm run build'",
      'npx agent-pool-mcp op run --profile heavy-test -- npm test',
      'git commit -m "run npm test && npm run build"',
      'echo "npm test"',
      'node scripts/report.js --test',
      'npm view vitest version',
      'npm run lint',
    ];
    for (let command of light) assert.equal(classifyCommand(command).heavy, false, command);
  });

  it('a single test file is a light test and shares the light lane', () => {
    assert.equal(classifyCommand('node --test tests/a.test.js').profile, 'light-test');
    assert.equal(classifyCommand('node --test tests/a.test.js tests/b.test.js').profile, 'heavy-test');
    assert.equal(classifyCommand('node --test tests').profile, 'heavy-test');
    assert.equal(classifyCommand('node --test "$FILE"').profile, 'heavy-test');
  });

  it('counts the workers a command states, and says when it states none', () => {
    let workers = (...argv) => {
      let { workers: stated, assumed } = commandWorkers(argv);
      return [stated, assumed];
    };
    assert.deepEqual(workers('node', '--test', '--test-concurrency', '4', 'test/*.test.js'), [4, 0]);
    assert.deepEqual(workers('node', '--test', '--test-concurrency=4', 'a.test.js', 'b.test.js'), [2, 0]);
    assert.deepEqual(workers('node', '--test', 'test/*.test.js'), [1, Infinity]);
    assert.deepEqual(workers('node', '--test', 'a.test.js', 'b.test.js'), [1, 2]);
    assert.deepEqual(workers('nice', '-n', '10', 'npx', 'vitest', 'run', '--maxWorkers=3'), [3, 0]);
    assert.deepEqual(workers('npx', 'jest', '--runInBand'), [1, 0]);
    assert.deepEqual(workers('sh', '-c', 'make -j6 all'), [6, 0]);
    assert.deepEqual(workers('sh', '-c', 'make -j6 all && npx vitest'), [6, Infinity]);
    assert.deepEqual(workers('agent-pool', 'op', 'run', '--', 'make', '-j6'), [6, 0], 'an inner lease uses the outer one');
    assert.equal(commandWorkers(['node', 'server.js', '--jobs', '8']), null);
    for (let argv of [
      ['npx', 'jest', '-i'],
      ['npx', 'jest', '-bi', 'src'],
      ['npx', 'jest', '--runInBand=true'],
      ['npx', 'vitest', '--no-file-parallelism'],
      ['npx', 'vitest', '--fileParallelism=false'],
      ['npx', 'vitest', '--poolOptions.forks.singleFork'],
      ['node', '--test', '--test-isolation=none', 'test/*.test.js'],
    ]) assert.deepEqual(workers(...argv), [1, 0], argv.join(' '));
    for (let argv of [
      ['npx', 'jest', '-w4'],
      ['npx', 'jest', '-w', '4'],
      ['npx', 'vitest', '--poolOptions.threads.maxThreads=4'],
      ['npx', 'playwright', 'test', '-j', '4'],
      ['pytest', '-n4'],
      ['pytest', '-xn', '4'],
      ['make', '-kj4'],
      ['npx', 'jest', '-bw4'],
    ]) assert.deepEqual(workers(...argv), [4, 0], argv.join(' '));
    for (let argv of [
      ['pytest', '-n', 'auto'],
      ['make', '-j'],
      ['mocha', '--parallel'],
      ['npx', 'vitest', '-w'],
    ]) assert.deepEqual(workers(...argv), [1, Infinity], argv.join(' '));
    assert.deepEqual(workers('make', '-i', 'all'), [1, 0]);
  });

  it('limits a runner only where it has an option for it', () => {
    assert.deepEqual(limitWorkers(['node', '--test', 'test/*.test.js'], 6), ['node', '--test-concurrency=6', '--test', 'test/*.test.js']);
    assert.deepEqual(limitWorkers(['npx', 'vitest', 'run'], 6), ['npx', 'vitest', 'run', '--maxWorkers=6']);
    for (let args of [
      ['-i'],
      ['-bi'],
      ['-w4'],
      ['--maxWorkers', 'half'],
    ]) assert.equal(limitWorkers(['npx', 'jest', ...args], 6), null, `jest ${args.join(' ')} states its workers`);
    for (let arg of ['--fileParallelism=false', '--minWorkers=8']) assert.equal(limitWorkers(['npx', 'vitest', arg], 6), null, arg);
    assert.deepEqual(limitWorkers(['npx', 'jest', '-u'], 6), ['npx', 'jest', '-u', '--maxWorkers=6']);
    for (let argv of [['npm', 'test'], ['sh', '-c', 'npx jest'], ['npx', 'jest', '--', 'a'], ['node', 'run.js']]) assert.equal(limitWorkers(argv, 6), null);
  });

  it('leaves version and usage questions alone, and reads the command a script runs after --', () => {
    for (let command of ['npx vitest --version', 'node_modules/.bin/tsc --help', 'npx playwright test --help', 'cargo test --help', 'node scripts/with-env.js -- ls']) {
      assert.equal(classifyCommand(command).heavy, false, command);
    }
    assert.equal(classifyCommand('npm test -- --version').heavy, true);
    assert.equal(classifyCommand('node --test tests --help').heavy, true, 'an argument for the tests');
    assert.equal(classifyCommand('node scripts/with-env.js --mode ci -- npm test').profile, 'heavy-test');
    assert.equal(classifyCommand('node scripts/with-env.js -- npx vitest --maxWorkers=3').workers, 3);
  });

  it('tells each runner how it can wait', () => {
    let textFor = provider => decideToolUse(bash('npm test'), claudeRunGuard({
      stage: null,
      provider,
      access: { enforced: false },
      operations: readOperationGuard({ AGENT_POOL_OPERATION_GUARD: 'require' }),
    }, ROUTING));
    assert.match(textFor('claude'), /in the background .* you are woken/);
    for (let provider of ['codex', 'antigravity']) {
      assert.match(textFor(provider), /--timeout <seconds> .* in the foreground/);
      assert.doesNotMatch(textFor(provider), /background|you are woken/);
    }
  });

  describe('a read-only run', () => {
    let operations = readOperationGuard({ AGENT_POOL_OPERATION_GUARD: 'require' });
    let { wrapper } = operations;
    let decide = (command, guard = operations) => decideToolUse(bash(command), claudeRunGuard({
      stage: 'review',
      readOnly: true,
      access: { enforced: false },
      operations: guard,
    }, ROUTING));
    let checks = ['npm test', 'npm run test:unit', 'npm run lint', 'npx tsc --noEmit', 'npx eslint src', 'node --test tests/a.test.js', 'node --import ./setup.js --test --test-concurrency 4 tests/*.test.js'];

    it('runs through the wrapper the checks it may run without the guard, and no other command', () => {
      for (let command of checks) {
        assert.equal(decide(command, null), null, command);
        assert.equal(decide(`${wrapper} --profile heavy-test --label "unit suite" --timeout=600 -- ${command}`), null, command);
        assert.match(decide(`${wrapper} -- ${command}`, null), /read-only/, 'the wrapper is no right of its own');
      }
      for (let command of ['npm ci', 'npm run build', 'npm test -- --update', 'npx eslint --fix src', 'node --test /tmp/a.test.js', 'node script.js', 'npx vitest', 'rm -rf dist', 'git push', 'cat a.txt']) {
        if (command !== 'cat a.txt') assert.match(decide(command, null), /read-only/, command);
        assert.match(decide(`${wrapper} --profile heavy-test -- ${command}`), /read-only/, command);
      }
    });

    it('is refused everything else around a check', () => {
      let run = wrapper.replace(/ op run$/, '');
      let refused = [
        `${run} op cancel op-1`,
        `${run} op attach key -- npm test`,
        `${run} op status -- npm test`,
        `${run} run -- npm test`,
        ...['--summary-file out.json', '--ledger-dir other', '--key k', '--share s', '--exclusive k', '--cpu 1', '--parallel 1', '--priority high', '--nested', '--isolation standard', '--risky', '--profile', '--timeout x', '--label --summary-file=out', 'stray']
          .map(options => `${wrapper} ${options} -- npm test`),
        `${wrapper} npm test`,
        `${wrapper} --`,
        `FOO=1 ${wrapper} -- npm test`,
        `env FOO=1 ${wrapper} -- npm test`,
        `nice ${wrapper} -- npm test`,
        `${wrapper} -- FOO=1 npm test`,
        `${wrapper} -- env FOO=1 npm test`,
        `${wrapper} -- sh -c 'npm test'`,
        `sh -c "${wrapper} -- npm test"`,
        `${wrapper} -- ${wrapper} -- npm test`,
        `cd app && ${wrapper} -- npm test`,
        `${wrapper} -- npm test && ls`,
        `${wrapper} -- npm test; ls`,
        `${wrapper} -- npm test | tail`,
        `${wrapper} -- npm test &`,
        `${wrapper} -- npm test > out.txt`,
        `${wrapper} --label $X -- npm test`,
        `${wrapper} --label * -- npm test`,
        `${wrapper} -- npm test $(ls)`,
        'agent-pool op run -- npm test',
        `node ./cli.js op run -- npm test`,
      ];
      for (let command of refused) assert.match(decide(command) ?? 'allowed', /read-only/, command);
    });

    it('hears that the wrapper takes a single command only', () => {
      let single = /single command: no pipe, no `cd`/;
      assert.match(decide('npm test'), single);
      assert.match(decide(`${wrapper} -- npm test | tail`), single);
      assert.match(decide(`cd app && ${wrapper} -- npm test`), single);
      assert.doesNotMatch(decide('rm -rf dist', null), single, 'without the setting there is no wrapper');
      assert.doesNotMatch(decideToolUse(bash('npm test'), claudeRunGuard({
        stage: 'execute',
        access: { enforced: false },
        operations,
      }, ROUTING)), single);
    });

    it('is told to use the wrapper for a check that must queue', () => {
      assert.match(decide('npm test'), /op run --profile heavy-test/);
      assert.equal(decide('npm run lint'), null);
    });
  });

  describe('package scripts', () => {
    let dir;
    before(() => {
      dir = fs.mkdtempSync(path.join(os.tmpdir(), 'op-scripts-'));
      fs.mkdirSync(path.join(dir, 'scripts'));
      fs.writeFileSync(path.join(dir, 'scripts', 'gate.js'), "await import('agent-pool-mcp/src/operations/cli.js');");
      fs.writeFileSync(path.join(dir, 'scripts', 'suite.js'), '');
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
        scripts: {
          test: 'npm run test:unit && npm run test:more',
          'test:unit': 'node --test --test-concurrency 4 test/unit/*.test.js',
          'test:more': 'node --test --test-concurrency 6 test/more/*.test.js',
          'test:browser': 'npm run build && node --test --test-concurrency 1 test/browser/*.test.js',
          'test:gate': 'node scripts/gate.js',
          'test:own': 'node scripts/suite.js',
          'test:leased': 'agent-pool op run --profile heavy-test -- node --test test/*.test.js',
          build: 'node scripts/bundle.js',
          verify: 'npm test',
          start: 'node server.js',
          loop: 'npm run loop',
          'build:desktop': 'tauri build',
        },
      }));
    });
    after(() => fs.rmSync(dir, { recursive: true, force: true }));

    it('are judged by what they run', () => {
      let verdict = command => classifyCommand(command, { cwd: dir });
      assert.deepEqual([verdict('npm test').profile, verdict('npm test').workers], ['heavy-test', 6]);
      assert.equal(verdict('npm run verify').profile, 'heavy-test');
      assert.equal(verdict('node --run test:unit').workers, 4);
      assert.equal(verdict('npm run test:browser').profile, 'browser');
      assert.equal(verdict('npm run build').profile, 'build');
      assert.equal(verdict('npm run build:desktop').profile, 'native-build');
      assert.equal(verdict('npm run test:own').profile, 'heavy-test', 'a script file that says nothing is judged by the name');
      for (let script of ['test:gate', 'test:leased', 'start', 'loop']) assert.equal(verdict(`npm run ${script}`).heavy, false, script);
      assert.equal(classifyCommand(`cd ${dir}/scripts && npm run verify`).profile, 'heavy-test', 'the nearest package.json');
      assert.equal(classifyCommand(`npm --prefix ${dir} run test:unit`).workers, 4);
      assert.equal(commandWorkers(['npm', 'test'], { cwd: dir }).workers, 6);
    });

    it('are found from the working directory the hook reports', () => {
      let guard = claudeRunGuard({ stage: null, access: { enforced: false }, operations: readOperationGuard({ AGENT_POOL_OPERATION_GUARD: 'require' }) }, ROUTING);
      assert.match(decideToolUse({ ...bash('npm run verify'), cwd: dir }, guard), /--profile heavy-test/);
      assert.equal(decideToolUse({ ...bash('npm run test:gate'), cwd: dir }, guard), null);
      let refused = decideAntigravityToolUse({ toolCall: { name: 'run_command', args: { CommandLine: 'npm run verify', Cwd: dir } } }, guard);
      assert.match(refused, /--profile heavy-test/);
    });
  });

  it('gives a runner without a hook the same rule as patterns, only when required', () => {
    let operations = readOperationGuard({ AGENT_POOL_OPERATION_GUARD: 'require' });
    let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'op-rules-'));
    fs.writeFileSync(path.join(dir, 'gate.js'), "import('../src/operations/cli.js');");
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({
      scripts: {
        'test:gate': 'node gate.js',
        'test:unit': 'node --test',
      },
    }));
    let { bash: rules } = openCodePermissionsForRun({ stage: 'execute', runGuard: { operations }, cwd: dir });
    fs.rmSync(dir, { recursive: true, force: true });
    assert.equal(rules['npm test*'], 'deny');
    assert.equal(openCodePermissionsForRun({ stage: 'execute' }).bash['npm test*'], undefined);
    let matches = (pattern, command) => new RegExp(`^${pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replaceAll('*', '.*')}$`).test(command);
    let decision = command => Object.entries(rules).findLast(([pattern]) => matches(pattern, command))[1];
    for (let command of ['npm test', 'npm run test:unit', 'npm run test:gates', 'node --import ./a.js --test test/a.test.js', 'npx vitest run', 'git push']) assert.equal(decision(command), 'deny', command);
    for (let command of ['npm run test:gate', 'npm run test:gate fast test/a.test.js', `${operations.wrapper} --profile heavy-test -- node --test a.test.js`, 'agent-pool op run -- npm test', 'npm run lint']) assert.equal(decision(command), 'allow', command);
    assert.equal(heavyCommandRules()['npm run test:gate'], undefined);
  });

  it('is off by default: the guard has no operations and allows an unwrapped heavy command', () => {
    assert.equal(readOperationGuard({}), null);
    let guard = claudeRunGuard({ stage: null, access: { enforced: false }, operations: null }, ROUTING);
    assert.equal(decideToolUse({ tool_name: 'Bash', tool_input: { command: 'npm test' } }, guard), null);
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

describe('agent admission mode setting', () => {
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

  it('keeps the CPU-halves limit as an explicit choice', () => {
    assert.equal(agentAdmissionMode({ AGENT_POOL_AGENT_ADMISSION: 'cpu' }), 'cpu');
    assert.equal(calculateCapacity({ ...input, mode: 'cpu' }).recommendedMaxParallelTasks, 7);
  });

  it('A10: by default the measured memory and load decide, so ample memory admits 12 agents at once', () => {
    assert.equal(agentAdmissionMode({}), 'memory');
    let capacity = calculateCapacity(input);
    assert.ok(capacity.recommendedMaxParallelTasks >= 12, `limit ${capacity.recommendedMaxParallelTasks}`);
    let swapped = calculateCapacity({ ...input, mode: 'memory', memoryConstrained: 'swap 95% used' });
    assert.equal(swapped.state, 'constrained');
    assert.equal(swapped.reason, 'memory');
    let busy = calculateCapacity({ ...input, mode: 'memory', loadRatio1m: 1.25 });
    assert.ok(busy.recommendedMaxParallelTasks < capacity.recommendedMaxParallelTasks, 'load still scales it down');
  });
});

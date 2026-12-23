import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { antigravityRunControls } from '../src/runner/antigravity-run-guard.js';
import { broadSearchPatterns, broadSearchRefusal, searchToolStarts } from '../src/runner/broad-search-guard.js';
import { claudeRunControls, claudeRunGuard } from '../src/runner/claude-run-guard.js';
import { codexRunControls } from '../src/runner/codex-run-guard.js';
import { openCodePermissionsForRun } from '../src/runner/opencode-runner.js';
import { readProjectsRoot } from '../src/runtime/paths.js';

const HOME = '/Users/dev';
const ROOT = '/Users/dev/Projects';
const PROJECT = `${ROOT}/app`;

function refusal(command, { cwd = PROJECT, root = ROOT, home = HOME } = {}) {
  return broadSearchRefusal({ command, cwd }, () => root, home);
}

const REFUSED = [
  'find / -name "*.plist"',
  'find /Users -name x 2>/dev/null | head',
  'find /Users/dev -name package.json',
  'find -L ~ -type f',
  'find ~/ -maxdepth 4 -name x',
  'find "$HOME" -name x',
  'find ${HOME} -name x > /tmp/out.txt',
  'find /Users/$USER -name x',
  'find ../../.. -name x',
  'find . /Library -name x',
  'find /Users/dev/Projects/../ -name x',
  'find /System/Volumes/Data -name x',
  'find /System/Volumes/Data/Users/dev -name x',
  'find /* -name x',
  'find ~/* -name x',
  'find /Users/* -name x',
  'cd / && find . -name x',
  'cd ~; rg token',
  'cd && ls -R',
  'cd /Users\ngrep -rn token .',
  'D=/; find $D -name x',
  'fd config /',
  'fd --search-path ~ config',
  'fd --base-directory / config',
  'rg token /',
  'rg -g "*.js" -n token ~',
  'rg --files /Users/dev',
  'cd ~ && rg x < /dev/null',
  'rg -e token /Volumes',
  'grep -r token /',
  'grep -rnE "a|b" ~',
  'grep -d recurse token /private',
  'egrep --recursive token /System',
  'ls -R /',
  'ls -laR ~',
  'du -sh ~',
  'du -d 1 /',
  'du -sh /*',
  'tree /Users',
  'tree -L 3 ~',
  'mdfind token',
  'mdfind -onlyin / token',
  'mdfind -name token -onlyin ~',
  'sudo find / -name x',
  'sudo -u other find / -name x',
  'timeout 20 find / -name x',
  'time nice -n 10 rg token /',
  'echo a | xargs -0 grep -r a /',
  'bash -lc "find / -name x"',
  'bash <<EOF\nfind / -name x\nEOF',
  'eval "find / -name x"',
  'echo "$(find / -name x | head -1)"',
  'files=`find ~ -name x`',
  'diff <(find / -name x) list.txt',
  '(cd /; find . -name x)',
  'if find / -name x; then echo; fi',
  '/usr/bin/find / -name x',
  'agent-pool op run --profile build -- find / -name x',
];

const ALLOWED = [
  'find . -name /x',
  'find . -path /Users',
  'find ~/Projects -name x',
  'find /Users/dev/Projects/other -name x',
  'cd ~/Projects && rg token',
  'cd ~ && rg token Projects',
  'cd / && cd /Users/dev/Projects/app && find . -name x',
  '(cd / && pwd); find . -name x',
  'find /tmp -name x',
  'find /private/tmp/run -name x',
  'find /var/folders -name x',
  'find "$TMPDIR" -name x',
  'find $(git rev-parse --show-toplevel) -name x',
  'find /opt/homebrew/lib -name x',
  'find /Library/Fonts -name x',
  'find ~/.config/tool -name x',
  'find /Volumes/Work/app -name x',
  'find / -maxdepth 1',
  'find ~ -maxdepth 1 -name ".z*"',
  'fd -d 1 . ~',
  'fd / src',
  'rg / src',
  'rg "/Users/dev" .',
  'rg -e / src',
  'rg --max-depth 1 token ~',
  'rg --hyperlink-format none "/Users" src',
  'rg --hostname-bin x "/Users" src',
  'ls --recursive=no ~',
  'cd ~ && fd --version',
  'cd ~ && du --version',
  'cd ~ && rg x < file',
  'cd ~ && xargs -a list rg x',
  'cd ~ && cat .zshrc | rg PATH',
  'grep token /etc/hosts',
  'grep -n / README.md',
  'grep -r / src',
  'grep -r "/Users" docs',
  'grep -r --include "*.js" -e / src',
  'ls /',
  'ls -la ~',
  'ls -r /',
  'ls -R src',
  'du -sh /some/file',
  'du -sh ./*',
  'tree -L 1 /',
  'tree src',
  'mdfind -onlyin ~/Projects token',
  'echo "find / -name x"',
  'echo find / -name x',
  'git commit -m "refuse find / and rg x ~"',
  'cat > notes.md <<\'EOF\'\nfind / -name x\nrg token ~\nEOF',
  'git commit -m "$(cat <<\'EOF\'\nwhy: (find / is slow)\nfind / -name x\nEOF\n)"',
  '# find / -name x\nls',
  'command -v find',
  'git grep token',
  'node -e "find(\'/\')"',
  'npm test',
];

describe('broad searches in shell commands', () => {
  for (let command of REFUSED) {
    it(`refuses ${JSON.stringify(command)}`, () => {
      assert.match(refusal(command) ?? 'allowed', /would search .* Search the projects root \/Users\/dev\/Projects or/);
    });
  }

  for (let command of ALLOWED) {
    it(`allows ${JSON.stringify(command)}`, () => {
      assert.equal(refusal(command), null);
    });
  }

  it('refuses a search without a path only when it runs in a broad folder', () => {
    for (let command of ['rg token', 'find . -name x', 'fd x', 'du', 'ls -R', 'grep -r token']) {
      assert.equal(refusal(command), null);
      assert.match(refusal(command, { cwd: HOME }), /home|\/Users\/dev/);
    }
  });

  it('allows the configured projects root when it is a broad folder itself, not the folders above it', () => {
    assert.equal(refusal('rg token ~', { root: HOME }), null);
    assert.match(refusal('rg token /Users', { root: HOME }), /\/Users /);
  });

  it('names no root when none is configured', () => {
    assert.match(refusal('find /', { root: null }), /no projects root is set/);
  });

  it('follows a link that leads to a broad folder', () => {
    let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'broad-search-'));
    fs.symlinkSync('/', path.join(dir, 'disk'));
    assert.match(refusal(`find ${dir}/disk -name x`) ?? 'allowed', /would search \/ /);
    fs.rmSync(dir, {
      recursive: true,
    });
  });

  it('refuses the home folder of the account when HOME is another folder', () => {
    let account = os.userInfo().homedir;
    assert.notEqual(account, HOME);
    assert.match(refusal(`find ${account} -name x`) ?? 'allowed', /would search/);
  });

  it('gives no opinion on a command past its limits, in little time', () => {
    for (let [name, command] of [
      ['nesting', `find / ${'('.repeat(3_000)}`],
      ['prefixes', `${'sudo '.repeat(3_000)}find /`],
      ['heredocs', `${'cat <<E\nx\nE\n'.repeat(20_000)}find /`],
      ['open heredocs', `${'cat <<E\n'.repeat(20_000)}find /`],
      ['folders', `${'cd a; '.repeat(20_000)}find /`],
      ['growing variable', `A=aaaaaaaa; ${'A=$A$A; '.repeat(60)}find /`],
      ['starts', `find ${'/a '.repeat(20_000)}/`],
    ]) {
      let started = performance.now();
      let answer = refusal(command);
      assert.ok(performance.now() - started < 2_000, `${name} took too long`);
      assert.equal(answer, null, name);
    }
    let braces = performance.now();
    assert.equal(refusal(`find ${'{a,b}'.repeat(20)}`), null);
    assert.ok(performance.now() - braces < 2_000);
  });

  it('covers the plain forms for a runner with command patterns', () => {
    let patterns = broadSearchPatterns(HOME);
    assert.ok(patterns.includes('find / *') && patterns.includes(`rg * ${HOME}`));
    assert.ok(!patterns.some(pattern => pattern.includes('Projects')));
    assert.equal(openCodePermissionsForRun({ stage: 'execute' }).bash['find / *'], 'deny');
  });
});

describe('broad Grep and Glob calls', () => {
  let judge = (tool, input, cwd = PROJECT) => broadSearchRefusal({ starts: searchToolStarts(tool, input), cwd }, () => ROOT, HOME);

  it('refuses a broad start and allows a narrow one', () => {
    for (let [tool, input, cwd] of [
      ['Grep', { pattern: 'x', path: '/' }],
      ['Grep', { pattern: 'x', path: '~' }],
      ['Grep', { pattern: 'x' }, HOME],
      ['Glob', { pattern: '**/*.js', path: '/Users' }],
      ['Glob', { pattern: '/**/*.js' }],
      ['Glob', { pattern: '/Users/dev/**/x' }],
    ]) assert.match(judge(tool, input, cwd) ?? 'allowed', /would search/, JSON.stringify([tool, input]));
    for (let [tool, input] of [
      ['Grep', { pattern: '/', path: PROJECT }],
      ['Grep', { pattern: '/Users' }],
      ['Glob', { pattern: '**/*.js' }],
      ['Glob', { pattern: `${ROOT}/**/x` }],
      ['Glob', { pattern: '*', path: '/tmp' }],
    ]) assert.equal(judge(tool, input), null, JSON.stringify([tool, input]));
  });
});

describe('the installed hooks', () => {
  let state;
  let root;
  let env;

  before(() => {
    state = fs.mkdtempSync(path.join(os.tmpdir(), 'broad-search-state-'));
    root = path.join(state, 'projects');
    fs.writeFileSync(path.join(state, 'agent-portal-state.json'), JSON.stringify({
      _v: 5,
      settings: {
        projectsRoot: '/old/projects',
      },
    }));
    env = {
      ...process.env,
      PORTAL_STATE_DIR: state,
    };
  });

  after(() => {
    fs.rmSync(state, {
      recursive: true,
      force: true,
    });
  });

  function setRoot(version, value) {
    fs.appendFileSync(path.join(state, 'agent-portal.wal'), `${JSON.stringify({
      v: version,
      ops: [
        {
          op: 'merge',
          path: 'settings',
          value: {
            projectsRoot: value,
          },
        },
      ],
    })}\n`);
  }

  function hook(command, controlsEnv, event) {
    let run = spawnSync('/bin/sh', ['-c', command], {
      input: JSON.stringify(event),
      env: {
        ...env,
        ...controlsEnv,
      },
      encoding: 'utf8',
    });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout ? JSON.parse(run.stdout) : null;
  }

  it('reads the projects root from the state snapshot and the newer changes', () => {
    assert.equal(readProjectsRoot(env), '/old/projects');
    setRoot(4, '/older');
    assert.equal(readProjectsRoot(env), '/old/projects');
    setRoot(6, root);
    assert.equal(readProjectsRoot(env), root);
  });

  it('refuses in a Claude Code run of every stage', () => {
    for (let stage of [null, 'execute', 'audit', 'orchestrate']) {
      let { env: controlsEnv, args } = claudeRunControls(claudeRunGuard({ stage }));
      let [entry] = JSON.parse(args[args.indexOf('--settings') + 1]).hooks.PreToolUse;
      let call = (tool_name, tool_input) => {
        assert.match(tool_name, new RegExp(`^(${entry.matcher})$`));
        return hook(entry.hooks[0].command, controlsEnv, {
          tool_name,
          tool_input,
          cwd: root,
        });
      };
      for (let [tool, input] of [
        ['Bash', { command: 'find / -name x' }],
        ['Grep', { pattern: 'x', path: '/Users' }],
        ['Glob', { pattern: '**/x', path: '/' }],
      ]) {
        let answer = call(tool, input)?.hookSpecificOutput;
        assert.equal(answer?.permissionDecision, 'deny');
        assert.ok(answer.permissionDecisionReason.includes(root));
      }
      assert.equal(call('Bash', { command: `find ${root} -name x` }), null);
      assert.equal(call('Grep', { pattern: 'x' }), null);
    }
  });

  it('leaves the other rules in force when a search cannot be judged', () => {
    let nested = `find ${'('.repeat(3_000)}`;
    let call = (guard, tool_name, tool_input) => {
      let { env: controlsEnv, args } = claudeRunControls(guard);
      let [entry] = JSON.parse(args[args.indexOf('--settings') + 1]).hooks.PreToolUse;
      return hook(entry.hooks[0].command, controlsEnv, {
        tool_name,
        tool_input,
        cwd: root,
      })?.hookSpecificOutput.permissionDecisionReason ?? null;
    };
    let worker = claudeRunGuard({ stage: 'execute' });
    let reader = claudeRunGuard({ stage: 'review', readOnly: true });
    assert.match(call(worker, 'Bash', { command: `git push; : ${nested}` }), /Git history writes/);
    assert.match(call(reader, 'Bash', { command: `touch x; : ${nested}` }), /read-only/);
    assert.equal(call(worker, 'Bash', { command: `: ${nested}` }), null);
    for (let tool of ['Grep', 'Glob']) {
      assert.equal(call(worker, tool, { pattern: 'x', path: { not: 'a path' } }), null);
    }
  });

  it('refuses in a Codex run', () => {
    let { env: controlsEnv, args } = codexRunControls(claudeRunGuard({ provider: 'codex' }));
    let command = JSON.parse(/command = ("(?:[^"\\]|\\.)*")/.exec(args[1])[1]);
    let call = text => hook(command, controlsEnv, {
      tool_name: 'Bash',
      tool_input: {
        command: text,
      },
      cwd: root,
    });
    assert.equal(call('rg token /')?.hookSpecificOutput.permissionDecision, 'deny');
    assert.equal(call('rg / .'), null);
  });

  it('refuses in an Antigravity run and still lists a folder', () => {
    let { env: controlsEnv, hooksConfig } = antigravityRunControls(claudeRunGuard({ provider: 'antigravity' }));
    let { command } = hooksConfig['agent-pool-guard'].PreToolUse[0].hooks[0];
    let call = (name, args) => hook(command, controlsEnv, {
      toolCall: {
        name,
        args,
      },
    }).decision;
    assert.equal(call('run_command', { CommandLine: 'find . -name x', Cwd: '/' }), 'deny');
    assert.equal(call('run_command', { CommandLine: 'find . -name x', Cwd: root }), 'allow');
    assert.equal(call('grep_search', { SearchPath: '/', Query: 'x' }), 'deny');
    assert.equal(call('find_by_name', { SearchDirectory: '/Users', Pattern: 'x' }), 'deny');
    assert.equal(call('list_dir', { DirectoryPath: '/' }), 'allow');
  });
});

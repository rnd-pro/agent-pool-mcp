import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

import { taskScopeOf } from '../src/runner/agent-access.js';
import { decideAntigravityToolUse } from '../src/runner/antigravity-run-guard.js';
import { claudeRunGuard, decideToolUse, hookMatchers } from '../src/runner/claude-run-guard.js';
import { codexRunControls } from '../src/runner/codex-run-guard.js';
import { unguardedWorkerRefusal } from '../src/runner/worker-guard.js';

let folder;
let scope;
let quiet = {
  admit: () => ({ admitted: true }),
  readProtected: () => ({ pids: new Set(), ports: new Set(), names: [] }),
  readRoot: () => null,
};

function guardOf(provider, stage = 'execute', readOnly = false) {
  return claudeRunGuard({
    stage,
    provider,
    readOnly,
    workItemId: 'card-a',
    operations: null,
    scope,
  });
}

const SHELLS = {
  claude: (command, guard) => decideToolUse({ tool_name: 'Bash', tool_input: { command }, cwd: scope.sharedCopy.root }, guard, quiet),
  codex: (command, guard) => decideToolUse({ tool_name: 'Bash', tool_input: { command }, cwd: scope.sharedCopy.root }, guard, quiet),
  antigravity: (command, guard) => decideAntigravityToolUse({
    toolCall: { name: 'run_command', args: { CommandLine: command } },
    cwd: scope.sharedCopy.root,
  }, guard, quiet),
};

before(() => {
  folder = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'shared-guard-'));
  let root = path.join(folder, 'copy');
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.mkdirSync(path.join(folder, 'main'));
  let claimsFile = path.join(folder, 'claims.json');
  fs.writeFileSync(claimsFile, JSON.stringify({ cards: { 'card-a': ['src/a.js'], 'card-b': ['src/b.js'] } }));
  scope = taskScopeOf({
    schema: 'task-scope/v1',
    fingerprint: 'f',
    working: true,
    sharedCopy: { root, cardId: 'card-a', claimsFile, ownFolder: 'tmp/cards/card-a', canonical: path.join(folder, 'main') },
  });
});

after(() => fs.rmSync(folder, { recursive: true, force: true }));

describe('run guard in a shared copy', () => {
  let refused = [
    'git stash', 'git stash pop', 'git clean -fd', 'git restore src/b.js', 'git checkout -- src/b.js', 'git switch main',
    'git rm src/b.js', 'git mv src/a.js src/c.js', 'git add -A', 'git apply x.patch', 'git branch -D shared', 'git branch -f shared HEAD~1',
    'git worktree add ../x', 'git worktree remove ../x', 'git submodule update --init', 'git submodule deinit x', 'git gc', 'git config user.name x',
    'cd src && git -C .. stash', '/usr/bin/git add src/a.js', 'npm install', 'npm ci', 'yarn', 'pnpm add left-pad', 'npm test && npm install',
    'git commit -m x', 'git reset --hard',
    'git --git-dir .git stash', 'git --work-tree . reset --hard', 'git --git-dir .git commit -m x', 'git stage .', 'git -c alias.u=stash u',
    'git u', '\\git stash', 'git \\\n stash', 'git fetch . main:shared', 'git diff --output=src/b.js', 'env GIT_PAGER=cat git u',
    'sh -c "git stash"', 'sh -c "git -c alias.u=stash u"', 'cd src; time git stage .', 'git branch other',
    'git -C "$(git rev-parse --show-toplevel)" stash', 'echo `git stash`',
    'npx lint-staged', 'npx --yes lint-staged@15 --allow-empty', 'npm exec -- lint-staged', 'yarn lint-staged', 'node_modules/.bin/lint-staged',
    'node node_modules/lint-staged/bin/lint-staged.js', 'sh -c "npx lint-staged"', 'npm run lint-staged',
    'grep -r "git stash" src | sh', 'rg --pre "git stash" x src', 'git log --grep "$(git stash)"',
    'npm cit', 'npm audit fix', 'yarn --frozen-lockfile', 'uv add x', 'uv sync', 'poetry add x', 'pipenv install', 'cargo add x', 'gem install x',
    'bundle', 'composer require x', 'go get x', 'corepack enable',
  ];
  let allowed = [
    'git status', 'git diff HEAD -- src/a.js', 'git log -3', 'git stash list', 'git config --get user.name', 'git branch --show-current',
    'git worktree list', 'git submodule status', 'npm test', 'npm run build -- --install', 'node --test',
  ];
  // The audit has its own, narrower list of commands.
  let allowedToExecute = [
    'grep -rn "git stash" src', 'rg "npm install" docs | head -5', 'git log -S"git reset --hard"', 'git log -G "npm ci"', 'git log --grep "yarn add x"',
    'grep lint-staged package.json', 'npx eslint lint-staged.config.js',
    'git --git-dir .git status', 'git --version', 'git ls-tree HEAD', 'echo "the git index is old"', 'npm audit', 'yarn --version', 'go test ./...',
    'git -C "$(git rev-parse --show-toplevel)" status', 'cargo test', 'uv run pytest', 'git fetch origin main',
  ];

  for (let provider of Object.keys(SHELLS)) {
    it(`refuses commands that change the copy for other cards (${provider})`, () => {
      for (let stage of ['execute', 'audit']) {
        let guard = guardOf(provider, stage, stage === 'audit');
        for (let command of refused) assert.ok(SHELLS[provider](command, guard), `${stage}: ${command}`);
        for (let command of stage === 'audit' ? allowed : [...allowed, ...allowedToExecute]) assert.equal(SHELLS[provider](command, guard), null, `${stage}: ${command}`);
      }
    });
  }

  it('leaves runs in their own copy as they were', () => {
    let guard = claudeRunGuard({ stage: 'execute', workItemId: 'card-a', operations: null });
    assert.equal(guard.sharedCopy, undefined);
    assert.equal(SHELLS.claude('git stash', guard), null);
    assert.equal(hookMatchers(guard).includes('Edit'), false);
  });

  it('lets the edit tools change only the held paths and the folder of the card', () => {
    let guard = guardOf('claude');
    assert.ok(hookMatchers(guard).includes('Edit'));
    let edit = (file, tool = 'Edit') => decideToolUse({ tool_name: tool, tool_input: { file_path: file }, cwd: scope.sharedCopy.root }, guard, quiet);
    assert.equal(edit(path.join(scope.sharedCopy.root, 'src/a.js')), null);
    assert.equal(edit('src/a.js'), null);
    assert.equal(edit('tmp/cards/card-a/report.csv', 'Write'), null);
    assert.match(edit('src/b.js'), /claim_files/);
    assert.match(edit('src/new.js', 'Write'), /not held/);
    assert.match(edit('tmp/cards/card-b/report.csv', 'Write'), /not held/);
    assert.match(edit(path.join(scope.sharedCopy.canonical, 'src/a.js')), /main checkout/);
    assert.equal(edit(path.join(folder, 'elsewhere.txt'), 'Write'), null);
  });

  it('judges the folder a link leads to', () => {
    let link = path.join(folder, 'link');
    fs.symlinkSync(path.join(scope.sharedCopy.root, 'src'), link);
    let event = { tool_name: 'Write', tool_input: { file_path: path.join(link, 'b.js') }, cwd: folder };
    assert.match(decideToolUse(event, guardOf('claude'), quiet), /src\/b\.js is not held/);
  });

  it('judges the file a held link leads to', () => {
    let root = scope.sharedCopy.root;
    fs.writeFileSync(path.join(root, 'src/b.js'), 'b\n');
    fs.symlinkSync('b.js', path.join(root, 'src/a.js'));
    let event = { tool_name: 'Edit', tool_input: { file_path: 'src/a.js' }, cwd: root };
    assert.match(decideToolUse(event, guardOf('claude'), quiet), /src\/b\.js is not held/);
    fs.rmSync(path.join(root, 'src/a.js'));
  });

  it('knows a held file in the letter case and Unicode form of the platform', () => {
    let guard = guardOf('claude');
    fs.writeFileSync(scope.sharedCopy.claimsFile, JSON.stringify({ cards: { 'card-a': ['src/a.js', 'src/caf\u00e9.js'] } }));
    let edit = file => decideToolUse({ tool_name: 'Edit', tool_input: { file_path: file }, cwd: scope.sharedCopy.root }, guard, quiet);
    assert.equal(edit('src/cafe\u0301.js'), null);
    if (process.platform === 'darwin') assert.equal(edit('src/A.js'), null);
  });

  it('judges every file of a Codex patch', () => {
    let guard = guardOf('codex');
    let patch = names => ({
      tool_name: 'apply_patch',
      tool_input: { command: `*** Begin Patch\n${names.map(name => `*** Update File: ${name}\n@@\n-a\n+b`).join('\n')}\n*** End Patch` },
      cwd: scope.sharedCopy.root,
    });
    assert.equal(decideToolUse(patch(['src/a.js']), guard, quiet), null);
    assert.match(decideToolUse(patch(['src/a.js', 'src/b.js']), guard, quiet), /src\/b\.js is not held/);
    assert.match(decideToolUse({ tool_name: 'apply_patch', tool_input: {} }, guard, quiet), /names no file/);
    assert.match(codexRunControls(guard).args.join(' '), /apply_patch/);
  });

  it('judges the edit tools of Antigravity', () => {
    let edit = file => decideAntigravityToolUse({
      toolCall: { name: 'write_to_file', args: { TargetFile: path.join(scope.sharedCopy.root, file) } },
      cwd: scope.sharedCopy.root,
    }, guardOf('antigravity'), quiet);
    assert.equal(edit('src/a.js'), null);
    assert.match(edit('src/b.js'), /not held/);
  });

  it('refuses every edit while the list of held files cannot be read', () => {
    let guard = guardOf('claude');
    guard.sharedCopy = { ...guard.sharedCopy, claimsFile: path.join(folder, 'missing.json') };
    let event = { tool_name: 'Edit', tool_input: { file_path: 'src/a.js' }, cwd: scope.sharedCopy.root };
    assert.match(decideToolUse(event, guard, quiet), /cannot be read/);
  });

  it('gives a runner without the hook no run in the shared copy', () => {
    let run = { stage: 'execute', workItemId: 'card-a' };
    assert.equal(unguardedWorkerRefusal(['opencode'], run), null);
    assert.equal(unguardedWorkerRefusal(['opencode'], { ...run, sharedCopy: true }).reason, 'unguarded_shared_copy');
    assert.equal(unguardedWorkerRefusal(['claude', 'codex', 'antigravity'], { ...run, sharedCopy: true }), null);
  });
});

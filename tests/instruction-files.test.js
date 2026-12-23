import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { claudeRunControls } from '../src/runner/claude-run-guard.js';
import { instructionExcludes, instructionRoot } from '../src/runner/instruction-files.js';
import { readProjectPaths } from '../src/runtime/paths.js';
import { claudeStepControls } from '../src/scheduler/step-controls.js';

const NOT_REGISTERED = {
  projects: () => [],
  projectsRoot: () => null,
};

describe('instruction files of a run', () => {
  let base;
  let repo;

  function git(cwd, ...args) {
    execFileSync('git', [
      '-c', 'user.name=Test',
      '-c', 'user.email=test@example.com',
      '-c', 'protocol.file.allow=always',
      ...args,
    ], {
      cwd,
      stdio: 'pipe',
    });
  }

  function createRepository(dir) {
    fs.mkdirSync(path.join(dir, 'sub'), {
      recursive: true,
    });
    fs.writeFileSync(path.join(dir, 'AGENTS.md'), 'Own rules');
    git(dir, 'init', '-q');
    git(dir, 'add', '.');
    git(dir, 'commit', '-qm', 'base');
  }

  function excluded(cwd, sources = NOT_REGISTERED) {
    let patterns = instructionExcludes(cwd, sources);
    return file => patterns.some(pattern => path.matchesGlob(path.join(base, file), pattern));
  }

  before(() => {
    base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'instruction-files-')));
    repo = path.join(base, 'repo');
    createRepository(repo);
    createRepository(path.join(base, 'library'));
    git(repo, 'submodule', 'add', '-q', path.join(base, 'library'), 'packages/library');
    git(repo, 'commit', '-qm', 'library');
    git(repo, 'worktree', 'add', '-q', path.join(base, 'worktrees/one'));
    git(repo, 'worktree', 'add', '-q', path.join(repo, '.worktrees/two'));
    fs.mkdirSync(path.join(base, 'plain/sub'), {
      recursive: true,
    });
  });

  after(() => {
    fs.rmSync(base, {
      recursive: true,
      force: true,
    });
  });

  it('keeps the files of the repository and leaves out every kind above it', () => {
    for (let cwd of [repo, path.join(repo, 'sub')]) {
      let isExcluded = excluded(cwd);
      for (let file of [
        'AGENTS.md',
        'CLAUDE.md',
        'CLAUDE.local.md',
        '.claude/CLAUDE.md',
        '.claude/AGENTS.md',
        '.claude/rules/style/css.md',
      ]) {
        assert.equal(isExcluded(file), true, `${file} above the repository`);
        assert.equal(isExcluded(`repo/${file}`), false, `${file} of the repository`);
        assert.equal(isExcluded(`repo/sub/${file}`), false, `${file} of a folder in the repository`);
      }
    }
  });

  it('takes a worktree, a worktree inside its main checkout and a submodule as repositories', () => {
    assert.equal(instructionRoot(path.join(base, 'worktrees/one/sub'), NOT_REGISTERED), path.join(base, 'worktrees/one'));
    assert.equal(instructionRoot(path.join(repo, '.worktrees/two'), NOT_REGISTERED), repo);
    assert.equal(instructionRoot(path.join(repo, 'packages/library/sub'), NOT_REGISTERED), path.join(repo, 'packages/library'));
    let isExcluded = excluded(path.join(base, 'worktrees/one'));
    assert.equal(isExcluded('worktrees/AGENTS.md'), true);
    assert.equal(isExcluded('worktrees/one/AGENTS.md'), false);
    assert.equal(excluded(path.join(repo, 'packages/library'))('repo/AGENTS.md'), true);
  });

  it('without a repository keeps only the files of a registered project', () => {
    let plain = path.join(base, 'plain');
    assert.equal(excluded(plain)('plain/AGENTS.md'), true);
    assert.equal(excluded(plain)('AGENTS.md'), true);
    let registered = {
      projects: () => [
        base,
        plain,
      ],
      projectsRoot: () => base,
    };
    for (let cwd of [plain, path.join(plain, 'sub')]) {
      assert.equal(excluded(cwd, registered)('plain/AGENTS.md'), false);
      assert.equal(excluded(cwd, registered)('AGENTS.md'), true);
    }
    assert.equal(excluded(base, registered)('AGENTS.md'), true, 'the projects root holds the projects and is none');
  });

  it('never takes the projects root as a repository of its own', () => {
    let shared = path.join(base, 'shared');
    createRepository(shared);
    fs.mkdirSync(path.join(shared, 'plain'));
    git(shared, 'worktree', 'add', '-q', path.join(shared, 'trees/one'));
    let sources = {
      projects: () => [],
      projectsRoot: () => shared,
    };
    assert.equal(instructionRoot(shared, sources), null);
    assert.equal(instructionRoot(path.join(shared, 'plain'), sources), null);
    assert.equal(instructionRoot(path.join(shared, 'trees/one'), sources), path.join(shared, 'trees/one'));
    assert.equal(excluded(path.join(shared, 'plain'), sources)('shared/AGENTS.md'), true);
  });

  it('names the folders as they are on disk, whatever spelling the run was given', (context) => {
    let parent = path.join(base, 'Caf\u00e9');
    createRepository(path.join(parent, 'shop'));
    let spellings = [
      path.join(base, 'cAF\u00c9', 'SHOP'),
      path.join(base, 'Cafe\u0301', 'shop'),
    ].filter(dir => fs.existsSync(dir));
    if (!spellings.length) return context.skip('this file system tells the spellings apart');
    let onDisk = instructionExcludes(fs.realpathSync.native(path.join(parent, 'shop')), NOT_REGISTERED);
    for (let dir of spellings) assert.deepEqual(instructionExcludes(dir, NOT_REGISTERED), onDisk);
  });

  it('matches a folder whose name has pattern characters, without an escape', () => {
    let odd = path.join(base, 'a [b] (c+d) {e,f}!');
    fs.mkdirSync(odd);
    let patterns = instructionExcludes(odd, NOT_REGISTERED);
    assert.ok(patterns.every(pattern => !pattern.includes('\\')));
    assert.equal(excluded(odd)('a [b] (c+d) {e,f}!/AGENTS.md'), true);
  });

  it('reads registered projects from the state snapshot and the newer changes', () => {
    let env = {
      PORTAL_STATE_PATH: path.join(base, 'state.json'),
      PORTAL_WAL_PATH: path.join(base, 'state.wal'),
      PORTAL_STATE_DIR: base,
    };
    fs.writeFileSync(env.PORTAL_STATE_PATH, JSON.stringify({
      _v: 5,
      projects: {
        kept: {
          path: '/work/kept',
        },
        gone: {
          path: '/work/gone',
        },
        moved: {
          path: '/work/old',
        },
      },
    }));
    fs.writeFileSync(env.PORTAL_WAL_PATH, [
      [4, 'set', 'projects/stale', { path: '/work/stale' }],
      [6, 'delete', 'projects/gone'],
      [7, 'set', 'projects/moved/path', '/work/new'],
      [8, 'merge', 'projects/kept', { open: true }],
      [9, 'set', 'projects/added', { path: '/work/added' }],
    ].map(([v, op, target, value]) => JSON.stringify({
      v,
      ops: [
        {
          op,
          path: target,
          value,
        },
      ],
    })).join('\n'));
    assert.deepEqual(readProjectPaths(env), [
      '/work/kept',
      '/work/new',
      '/work/added',
    ]);
  });

  it('is set with no attribution next to the guard settings, on an empty guard and on a step too', () => {
    let settingsOf = args => JSON.parse(args[args.indexOf('--settings') + 1]);
    let attribution = {
      commit: '',
      pr: '',
      sessionUrl: false,
    };
    let empty = settingsOf(claudeRunControls({}, {
      cwd: repo,
    }).args);
    assert.deepEqual(empty.attribution, attribution);
    assert.deepEqual(empty.claudeMdExcludes, instructionExcludes(repo));
    let full = settingsOf(claudeRunControls({
      availableModels: ['model-a'],
    }, {
      cwd: repo,
      readDirs: [base],
    }).args);
    assert.deepEqual(Object.keys(full).sort(), [
      'attribution',
      'availableModels',
      'claudeMdExcludes',
      'enforceAvailableModels',
      'fallbackModel',
      'hooks',
      'permissions',
    ]);
    let step = claudeStepControls('claude', 'schedule', {
      provider: 'claude',
      model: 'model-a',
    }, null, null, repo);
    step.finish([]);
    assert.deepEqual(settingsOf(step.args).claudeMdExcludes, instructionExcludes(repo));
  });
});

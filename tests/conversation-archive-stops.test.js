import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

import {
  clearLeftovers, earlierArchives, listConversations, packConversation, restoreConversation,
} from '../src/runner/conversation-archive.js';

const SESSION = '1b2c3d4e-0000-4000-8000-00000000c001';
const MAIN = `${SESSION}.jsonl`;
const SIDE = `${SESSION}/subagents/agent-1.jsonl`;
const CHANGES = ['writeFile', 'rename', 'link', 'unlink', 'rm', 'rmdir', 'mkdir', 'chmod', 'utimes'];
const MODULE = new URL('../src/runner/conversation-archive.js', import.meta.url).href;
// Longer than what tells a conversation from a fragment of it.
const line = turn => `{"turn":"${turn}"${turn === 'one' ? `,"text":"${'x'.repeat(6_000)}"` : ''}}\n`;
const lines = turns => turns.map(line).join('');

describe('a stop between two file operations', () => {
  let root;
  let folders;
  let project;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-stops-'));
    folders = {
      projects: path.join(root, 'projects'),
      archive: path.join(root, 'archive'),
    };
    project = path.join(folders.projects, '-tmp-shop');
  });

  afterEach(() => fs.rmSync(root, {
    recursive: true,
    force: true,
  }));

  function reset() {
    fs.rmSync(root, {
      recursive: true,
      force: true,
    });
    fs.mkdirSync(project, { recursive: true });
  }

  function save(turns, sideTurns) {
    fs.writeFileSync(path.join(project, MAIN), lines(turns));
    if (!sideTurns) return;
    fs.mkdirSync(path.dirname(path.join(project, SIDE)), { recursive: true });
    fs.writeFileSync(path.join(project, SIDE), lines(sideTurns));
  }

  async function pack() {
    let [found] = await listConversations(folders.projects);
    return found ? packConversation(folders, found) : null;
  }

  // Everything that is still on the disk, in the project folder or in an archive that has its name.
  function allText() {
    let texts = [];
    for (let dir of [folders.projects, folders.archive]) {
      if (!fs.existsSync(dir)) continue;
      for (let entry of fs.readdirSync(dir, {
        recursive: true,
        withFileTypes: true,
      })) {
        if (!entry.isFile()) continue;
        let file = path.join(entry.parentPath, entry.name);
        if (file.endsWith('.jsonl')) texts.push(fs.readFileSync(file, 'utf8'));
        if (file.endsWith('.tar.zst')) texts.push(zlib.zstdDecompressSync(fs.readFileSync(file)).toString('latin1'));
      }
    }
    return texts.join('\n');
  }

  function assertNothingLost(turns, moment) {
    let text = allText();
    for (let turn of turns) assert.ok(text.includes(`"turn":"${turn}"`), `"${turn}" is lost ${moment}`);
  }

  /** Runs an action of which only the first `count` changes of the disk happen, as if the process had been killed. */
  async function stopAfter(t, count, action) {
    let left = count;
    let stoppedAt = null;
    let mocks = CHANGES.map((name) => {
      let original = fsPromises[name];
      return t.mock.method(fsPromises, name, async (...args) => {
        if (left <= 0) {
          stoppedAt ??= `${name} ${args.slice(0, 2).filter(arg => typeof arg === 'string').map(arg => path.basename(arg)).join(' ').slice(0, 120)}`;
          throw Object.assign(new Error('stopped'), { code: 'STOPPED' });
        }
        left -= 1;
        return original(...args);
      });
    });
    try {
      await action().catch((error) => {
        if (!stoppedAt) throw error;
      });
    } finally {
      for (let { mock } of mocks) mock.restore();
    }
    return stoppedAt;
  }

  let situations = {
    'without an earlier archive': {
      prepare: async () => save(['one', 'two'], ['sub']),
      turns: ['one', 'two', 'sub'],
      resumed: ['one', 'two'],
      earlier: 0,
    },
    'with an archive that it continues': {
      async prepare() {
        save(['one'], ['sub']);
        await pack();
        save(['one', 'two'], ['sub']);
      },
      turns: ['one', 'two', 'sub'],
      resumed: ['one', 'two'],
      earlier: 0,
    },
    'with an archive that has other turns': {
      async prepare() {
        save(['one', 'old'], ['sub', 'oldsub']);
        await pack();
        save(['one', 'two', 'three'], ['sub']);
      },
      turns: ['one', 'old', 'two', 'three', 'sub', 'oldsub'],
      resumed: ['one', 'two', 'three'],
      earlier: 1,
    },
    'with an archive of which the side file was rewritten': {
      async prepare() {
        save(['one'], ['oldsub']);
        await pack();
        save(['one', 'two'], ['sub']);
      },
      turns: ['one', 'two', 'sub', 'oldsub'],
      resumed: ['one', 'two'],
      earlier: 0,
    },
    'with a fragment that was written after it was packed': {
      async prepare() {
        save(['one', 'two'], ['sub']);
        await pack();
        save(['late']);
      },
      turns: ['one', 'two', 'sub', 'late'],
      resumed: ['one', 'two'],
      earlier: null,
    },
  };

  let nexts = {
    'the next pass': async () => {
      await clearLeftovers(folders);
      assert.notEqual((await pack())?.packed, false);
    },
    'a resume': () => restoreConversation(folders, SESSION),
    'a stopped pass and a resume': async () => {
      await clearLeftovers(folders);
      await restoreConversation(folders, SESSION);
      await pack();
    },
  };

  for (let [situation, { prepare, turns, resumed, earlier }] of Object.entries(situations)) {
    for (let [next, follow] of Object.entries(nexts)) {
      it(`of a packer ${situation} loses nothing in ${next}`, async (t) => {
        for (let count = 0; ; count++) {
          assert.ok(count < 60, 'it comes to an end');
          reset();
          await prepare();
          let stoppedAt = await stopAfter(t, count, pack);
          let moment = `after ${count} changes, before ${stoppedAt}`;
          assertNothingLost(turns, moment);
          await follow();
          assertNothingLost(turns, `${moment}, and ${next}`);
          await restoreConversation(folders, SESSION);
          assertNothingLost(turns, `${moment}, ${next} and a restore`);
          assert.equal(fs.readFileSync(path.join(project, MAIN), 'utf8'), lines(resumed), moment);
          assert.ok(fs.readFileSync(path.join(project, SIDE), 'utf8').startsWith(line('sub')), moment);
          if (earlier !== null) {
            await pack();
            assert.equal((await earlierArchives(folders, SESSION)).length, earlier, moment);
          }
          if (!stoppedAt) break;
        }
      });
    }
  }

  for (let [situation, inPlace] of Object.entries({
    'without anything in its place': () => {},
    'with a fragment in its place': () => save(['late'], ['latesub']),
  })) {
    it(`of a restore ${situation} loses nothing`, async (t) => {
      for (let count = 0; ; count++) {
        assert.ok(count < 60, 'it comes to an end');
        reset();
        save(['one', 'two'], ['sub']);
        await pack();
        inPlace();
        let turns = ['one', 'two', 'sub', ...(fs.existsSync(path.join(project, MAIN)) ? ['late', 'latesub'] : [])];
        let stoppedAt = await stopAfter(t, count, () => restoreConversation(folders, SESSION));
        let moment = `after ${count} changes, before ${stoppedAt}`;
        assertNothingLost(turns, moment);
        await restoreConversation(folders, SESSION);
        assertNothingLost(turns, `${moment}, and the next restore`);
        assert.equal(fs.readFileSync(path.join(project, MAIN), 'utf8'), lines(['one', 'two']), moment);
        assert.equal(fs.readFileSync(path.join(project, SIDE), 'utf8'), line('sub'), moment);
        await clearLeftovers(folders);
        assert.equal(fs.readdirSync(project).some(name => name.startsWith('.')), false, moment);
        if (!stoppedAt) break;
      }
    });
  }

  it('of the return of a conversation from aside leaves one copy of it', async (t) => {
    for (let count = 0; ; count++) {
      assert.ok(count < 60, 'it comes to an end');
      reset();
      fs.mkdirSync(folders.archive);
      save(['one', 'two'], ['sub']);
      let aside = path.join(project, `.${SESSION}.aside`);
      fs.mkdirSync(aside);
      for (let name of [MAIN, SESSION]) fs.renameSync(path.join(project, name), path.join(aside, name));
      let stoppedAt = await stopAfter(t, count, () => clearLeftovers(folders));
      let moment = `after ${count} changes, before ${stoppedAt}`;
      assertNothingLost(['one', 'two', 'sub'], moment);
      await clearLeftovers(folders);
      assert.deepEqual(fs.readdirSync(project).sort(), [SESSION, MAIN], moment);
      assert.equal(fs.readFileSync(path.join(project, MAIN), 'utf8'), lines(['one', 'two']), moment);
      assert.equal(fs.readFileSync(path.join(project, SIDE), 'utf8'), line('sub'), moment);
      if (!stoppedAt) break;
    }
  });

  it('by a kill at any time loses no turn of two conversations with one id', async () => {
    let script = `
      let { listConversations, packConversation } = await import(${JSON.stringify(MODULE)});
      let folders = ${JSON.stringify(folders)};
      let [found] = await listConversations(folders.projects);
      console.log('ready');
      await packConversation(folders, found);
    `;
    let turns = ['one', 'old', 'two', 'three', 'sub', 'oldsub'];
    for (let round = 0; round < 24; round++) {
      reset();
      await situations['with an archive that has other turns'].prepare();
      let child = spawn(process.execPath, ['--input-type=module', '-e', script], {
        stdio: ['ignore', 'pipe', 'inherit'],
      });
      let exited = once(child, 'exit');
      await Promise.race([once(child.stdout, 'data'), exited]);
      await Promise.race([exited, new Promise(resolve => setTimeout(resolve, round * 1.5))]);
      child.kill('SIGKILL');
      await exited;
      assertNothingLost(turns, `in round ${round}`);
      await clearLeftovers(folders);
      await pack();
      assertNothingLost(turns, `in round ${round}, after the next pass`);
      await restoreConversation(folders, SESSION);
      assert.equal(fs.readFileSync(path.join(project, MAIN), 'utf8'), lines(['one', 'two', 'three']));
    }
  });
});

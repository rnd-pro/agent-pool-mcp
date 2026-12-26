import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

let archiveModule;
let loadError;
try {
  archiveModule = await import('../src/runner/conversation-archive.js');
} catch (error) {
  loadError = error;
}

const SESSION = '1b2c3d4e-0000-4000-8000-00000000a001';
const PROJECT = '-tmp-shop';
const LONG_NAME = `${SESSION}/subagents/${'a'.repeat(120)}.jsonl`;

function sha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function modeOf(file) {
  return fs.statSync(file).mode & 0o777;
}

describe('conversation archive', () => {
  let root;
  let folders;
  let project;

  beforeEach(() => {
    assert.ok(archiveModule, `the archive module is missing: ${loadError?.message}`);
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'conversation-archive-'));
    folders = {
      projects: path.join(root, 'projects'),
      archive: path.join(root, 'archive'),
    };
    project = path.join(folders.projects, PROJECT);
    fs.mkdirSync(path.join(project, SESSION, 'subagents'), { recursive: true });
    let image = crypto.randomBytes(300_000).toString('base64');
    write(`${SESSION}.jsonl`, `{"a":"${image}"}\n{"b":"${image}"}\n`);
    write(`${SESSION}/subagents/agent-1.jsonl`, '{"sub":1}\n');
    write(`${SESSION}/empty.txt`, '');
    write(LONG_NAME, '{"long":1}\n');
  });

  afterEach(() => {
    if (root) fs.rmSync(root, {
      recursive: true,
      force: true,
    });
  });

  function write(name, content) {
    fs.writeFileSync(path.join(project, name), content);
  }

  async function conversation() {
    let [found] = await archiveModule.listConversations(folders.projects);
    return found;
  }

  function archived(suffix) {
    return fs.existsSync(folders.archive) ? fs.readdirSync(folders.archive).filter(name => name.endsWith(suffix)).sort() : [];
  }

  function archiveFile() {
    return path.join(folders.archive, archived('.tar.zst').at(-1));
  }

  function recordFile() {
    return path.join(folders.archive, archived('.json').at(-1));
  }

  it('packs a conversation with its sub-agent files, removes the original and restores it unchanged', async () => {
    let names = [`${SESSION}.jsonl`, `${SESSION}/subagents/agent-1.jsonl`, `${SESSION}/empty.txt`, LONG_NAME];
    let before = names.map(name => sha256(path.join(project, name)));

    let result = await archiveModule.packConversation(folders, await conversation());

    assert.equal(result.packed, true);
    assert.ok(result.packedBytes < result.bytes * 0.6, `the repeated image is stored once: ${result.packedBytes} of ${result.bytes}`);
    assert.deepEqual(fs.readdirSync(project), []);
    assert.equal(modeOf(folders.archive), 0o700);
    assert.match(fs.readdirSync(folders.archive).sort().join(' '), new RegExp(`^(${SESSION}\\.\\d+)\\.json \\1\\.tar\\.zst$`), 'one name for both');
    for (let name of fs.readdirSync(folders.archive)) assert.equal(modeOf(path.join(folders.archive, name)), 0o600);

    assert.equal(await archiveModule.restoreConversation(folders, SESSION), 'restored');
    assert.deepEqual(names.map(name => sha256(path.join(project, name))), before);
    assert.equal(fs.existsSync(archiveFile()), true, 'the archive stays');
    assert.deepEqual(fs.readdirSync(project).sort(), [SESSION, `${SESSION}.jsonl`]);
  });

  it('writes an archive that tar can list', async () => {
    await archiveModule.packConversation(folders, await conversation());
    let tar = path.join(root, 'plain.tar');
    fs.writeFileSync(tar, zlib.zstdDecompressSync(fs.readFileSync(archiveFile())));
    let listed = execFileSync('tar', ['-tf', tar], { encoding: 'utf8' }).trim().split('\n');
    assert.equal(listed[0], `${SESSION}.jsonl`);
    assert.ok(listed.includes(LONG_NAME));
    assert.equal(listed.length, 4);
  });

  it('keeps the original when the owner check says no', async () => {
    let refused = await archiveModule.packConversation(folders, await conversation(), () => false);
    assert.equal(refused.packed, false);
    assert.equal(fs.existsSync(path.join(project, `${SESSION}.jsonl`)), true);
  });

  for (let [moment, suffix, count] of [['is packed', '.part', 0], ['has just been packed', '.tar.zst', 1]]) {
    it(`keeps the original when it changes while it ${moment}`, async () => {
      let main = path.join(project, `${SESSION}.jsonl`);
      let settled = false;
      let packing = archiveModule.packConversation(folders, await conversation()).finally(() => {
        settled = true;
      });
      while (!settled && !archived(suffix).length) await new Promise(resolve => setImmediate(resolve));
      fs.appendFileSync(main, '{"more":1}\n');
      assert.deepEqual(await packing, {
        packed: false,
        reason: 'changed',
      });
      assert.match(fs.readFileSync(main, 'utf8'), /"more":1/);
      assert.equal(fs.existsSync(path.join(project, SESSION, 'subagents', 'agent-1.jsonl')), true);
      assert.equal(archived('.tar.zst').length, count);
      assert.equal(fs.readdirSync(folders.archive).some(name => name.endsWith('.part')), false);
    });
  }

  // The names in the archive folder and the text of the conversation in each archive.
  function archivedTexts() {
    return archived('.tar.zst').map(name => zlib.zstdDecompressSync(fs.readFileSync(path.join(folders.archive, name))).toString('latin1'));
  }

  it('never replaces an archive by a conversation that does not continue it, however long that is', async () => {
    write(`${SESSION}.jsonl`, '{"turn":"first"}\n');
    await archiveModule.packConversation(folders, await conversation());
    // A process that still had the session open writes on: a new file that lacks the old turns.
    write(`${SESSION}.jsonl`, '{"turn":"late"}\n');
    fs.appendFileSync(path.join(project, `${SESSION}.jsonl`), '{"turn":"longer than the first"}\n'.repeat(20));
    fs.mkdirSync(path.join(project, SESSION, 'subagents'), { recursive: true });
    write(`${SESSION}/subagents/agent-1.jsonl`, '{"sub":1}\n');
    write(`${SESSION}/empty.txt`, '');
    write(LONG_NAME, '{"long":1}\n');
    await archiveModule.packConversation(folders, await conversation());
    let texts = archivedTexts();
    assert.equal(texts.some(text => text.includes('"first"')), true, 'the old turns are still archived');
    assert.equal(texts.some(text => text.includes('"late"')), true);
    assert.equal(await archiveModule.restoreConversation(folders, SESSION), 'restored');
    assert.match(fs.readFileSync(path.join(project, `${SESSION}.jsonl`), 'utf8'), /"first"/, 'a resume goes on with the whole one');
    assert.equal((await archiveModule.earlierArchives(folders, SESSION)).length, 1);
    assert.equal((await archiveModule.conversationTotals(folders.archive)).count, 2);
  });

  it('keeps the archive with a sub-agent file that is gone from the conversation', async () => {
    await archiveModule.packConversation(folders, await conversation());
    await archiveModule.restoreConversation(folders, SESSION);
    fs.rmSync(path.join(project, SESSION, 'subagents', 'agent-1.jsonl'));
    assert.equal((await archiveModule.packConversation(folders, await conversation())).packed, true);
    assert.deepEqual(archivedTexts().map(text => text.includes('{"sub":1}')).sort(), [false, true]);
  });

  it('keeps a line that is written while the caller is asked, or while the original is already out of its place', async (t) => {
    let main = path.join(project, `${SESSION}.jsonl`);
    let asked = await archiveModule.packConversation(folders, await conversation(), () => {
      fs.appendFileSync(main, '{"late":1}\n');
      return true;
    });
    assert.deepEqual([asked.packed, asked.reason], [false, 'changed']);
    assert.match(fs.readFileSync(main, 'utf8'), /"late":1/);

    let rename = fsPromises.rename;
    let wasMoved = false;
    t.mock.method(fsPromises, 'rename', async (from, to) => {
      await rename(from, to);
      if (from !== main) return;
      wasMoved = true;
      fs.appendFileSync(to, '{"late":2}\n');
    });
    let moved = await archiveModule.packConversation(folders, await conversation());
    assert.equal(wasMoved, true);
    assert.deepEqual([moved.packed, moved.reason], [false, 'changed']);
    assert.match(fs.readFileSync(main, 'utf8'), /"late":2/);
    assert.deepEqual(fs.readdirSync(project).sort(), [SESSION, `${SESSION}.jsonl`]);
  });

  describe('with a writer that opens the file by its path', () => {
    let main;
    let whole;

    beforeEach(() => {
      main = path.join(project, `${SESSION}.jsonl`);
      whole = fs.readFileSync(main, 'utf8');
    });

    function keptText() {
      let kept = fs.readdirSync(project).filter(name => name.startsWith(`${SESSION}.kept-`));
      return kept.map(name => fs.readFileSync(path.join(project, name, `${SESSION}.jsonl`), 'utf8')).join('');
    }

    for (let [moment, isMoment] of Object.entries({
      'is already out of its place': (from, to) => from === main && to.includes('.aside'),
      'is about to come back': (from, to) => from.includes('.aside') && to === main,
    })) {
      it(`keeps the whole conversation in its place when a line is written while it ${moment}`, async (t) => {
        let written = false;
        for (let name of ['rename', 'link']) {
          let original = fsPromises[name];
          t.mock.method(fsPromises, name, async (from, to) => {
            let isNow = !written && isMoment(from, to);
            if (isNow && to === main) fs.writeFileSync(main, '{"late":1}\n');
            written ||= isNow;
            await original(from, to);
            if (isNow && to !== main) fs.writeFileSync(main, '{"late":1}\n');
            // Makes the packer bring it back.
            if (from === main && to.includes('.aside') && moment === 'is about to come back') fs.appendFileSync(to, '{"late":0}\n');
          });
        }
        await assert.rejects(archiveModule.packConversation(folders, await conversation()), /written again .*\.kept-/);
        assert.equal(written, true);
        assert.ok(fs.readFileSync(main, 'utf8').startsWith(whole));
        assert.equal(keptText(), '{"late":1}\n');
        assert.equal(fs.existsSync(path.join(project, LONG_NAME)), true);
        t.mock.restoreAll();
        assert.equal((await archiveModule.packConversation(folders, await conversation())).packed, true);
        assert.equal(keptText(), '{"late":1}\n');
      });
    }

    it('resumes the whole conversation and says where a line written after packing is', async () => {
      await archiveModule.packConversation(folders, await conversation());
      fs.writeFileSync(main, '{"late":1}\n');
      let notices = [];
      assert.equal(await archiveModule.restoreConversation(folders, SESSION, 1_000, notice => notices.push(notice)), 'restored');
      assert.equal(fs.readFileSync(main, 'utf8'), whole);
      assert.equal(keptText(), '{"late":1}\n');
      assert.match(notices.join(), /not part of this run.*\.kept-/);
    });

    it('leaves the line in its place when the archive cannot be used', async () => {
      await archiveModule.packConversation(folders, await conversation());
      let bytes = fs.readFileSync(archiveFile());
      bytes[Math.floor(bytes.length / 2)] ^= 0xff;
      fs.writeFileSync(archiveFile(), bytes);
      fs.writeFileSync(main, '{"late":1}\n');
      await assert.rejects(archiveModule.restoreConversation(folders, SESSION));
      assert.equal(fs.readFileSync(main, 'utf8'), '{"late":1}\n');
    });
  });

  it('goes on with a conversation of which the last lines were rewritten, and says so', async () => {
    let main = path.join(project, `${SESSION}.jsonl`);
    await archiveModule.packConversation(folders, await conversation());
    await archiveModule.restoreConversation(folders, SESSION);
    let shorter = `${fs.readFileSync(main, 'utf8').split('\n')[0]}\n{"c":1}\n`;
    fs.writeFileSync(main, shorter);
    assert.equal(await archiveModule.restoreConversation(folders, SESSION), 'diverged');
    assert.equal(fs.readFileSync(main, 'utf8'), shorter);
  });

  it('does not take a rewritten side file for a conversation with other turns', async () => {
    await archiveModule.packConversation(folders, await conversation());
    await archiveModule.restoreConversation(folders, SESSION);
    write(`${SESSION}/subagents/agent-1.jsonl`, '{"rewritten":1}\n');
    assert.equal(await archiveModule.restoreConversation(folders, SESSION), 'present');
    await archiveModule.packConversation(folders, await conversation());
    assert.deepEqual(await archiveModule.earlierArchives(folders, SESSION), []);
    assert.equal(archivedTexts().some(text => text.includes('{"sub":1}')), true, 'the earlier side file is kept');
  });

  describe('when the last archive cannot be used', () => {
    let main;
    let whole;

    beforeEach(() => {
      main = path.join(project, `${SESSION}.jsonl`);
      whole = fs.readFileSync(main, 'utf8');
    });

    let breakRecord = () => fs.writeFileSync(recordFile(), '{"session');
    let damages = {
      'the archive is cut off': () => fs.truncateSync(archiveFile(), 20),
      'the record is not valid': breakRecord,
      'the record is gone': () => fs.rmSync(recordFile()),
      'the archive file is gone': () => fs.rmSync(archiveFile()),
    };

    function onDisk() {
      return [folders.archive, project].map(dir => fs.readdirSync(dir).sort()
        .map(name => [name, fs.statSync(path.join(dir, name)).isFile() ? sha256(path.join(dir, name)) : null]));
    }

    async function assertStopped() {
      let before = onDisk();
      await assert.rejects(archiveModule.restoreConversation(folders, SESSION));
      let found = await conversation();
      if (found) assert.deepEqual(await archiveModule.packConversation(folders, found), {
        packed: false,
        reason: 'unproven',
      });
      assert.deepEqual(onDisk(), before);
    }

    // An older archive with other side files stays beside the later one.
    async function packTwice() {
      await archiveModule.packConversation(folders, await conversation());
      await archiveModule.restoreConversation(folders, SESSION);
      write(`${SESSION}/subagents/agent-1.jsonl`, '{"rewritten":1}\n');
      fs.appendFileSync(main, '{"second":1}\n');
      await archiveModule.packConversation(folders, await conversation());
      assert.equal(archived('.tar.zst').length, 2);
    }

    for (let [name, damage] of Object.entries(damages)) {
      it(`stops and changes nothing with only a late line in its place and ${name}`, async () => {
        await archiveModule.packConversation(folders, await conversation());
        damage();
        fs.writeFileSync(main, '{"late":1}\n');
        await assertStopped();
      });

      it(`takes no older archive instead when ${name}`, async () => {
        await packTwice();
        damage();
        await assertStopped();
        fs.writeFileSync(main, whole);
        await assertStopped();
      });
    }

    for (let name of ['the archive is cut off', 'the archive file is gone']) {
      it(`goes on with a conversation that the record proves whole, also with lines added, when ${name}`, async () => {
        await archiveModule.packConversation(folders, await conversation());
        await archiveModule.restoreConversation(folders, SESSION);
        damages[name]();
        assert.equal(await archiveModule.restoreConversation(folders, SESSION), 'present');
        fs.appendFileSync(main, '{"more":1}\n');
        assert.equal(await archiveModule.restoreConversation(folders, SESSION), 'present');
        assert.equal((await archiveModule.packConversation(folders, await conversation())).packed, true);
        assert.equal(await archiveModule.restoreConversation(folders, SESSION), 'restored');
        assert.equal(fs.readFileSync(main, 'utf8'), `${whole}{"more":1}\n`);
      });
    }

    it('stops a conversation in its place without a readable record', async () => {
      await archiveModule.packConversation(folders, await conversation());
      await archiveModule.restoreConversation(folders, SESSION);
      breakRecord();
      await assertStopped();
      assert.equal(fs.readFileSync(main, 'utf8'), whole);
    });

    it('does not stop a conversation that goes on after the unpacking of a good archive', async () => {
      await packTwice();
      await archiveModule.restoreConversation(folders, SESSION);
      fs.appendFileSync(main, '{"third":1}\n');
      assert.equal(await archiveModule.restoreConversation(folders, SESSION), 'present');
    });
  });

  it('keeps an archive that is there when the record of the next one cannot be written', async (t) => {
    write(`${SESSION}.jsonl`, '{"turn":"first"}\n');
    await archiveModule.packConversation(folders, await conversation());
    write(`${SESSION}.jsonl`, '{"turn":"other"}\n');
    let { writeFile } = fsPromises;
    let isFull = true;
    t.mock.method(fsPromises, 'writeFile', async (file, ...rest) => {
      if (isFull && String(file).includes('.json')) throw new Error('no space');
      return writeFile(file, ...rest);
    });
    for (let pass = 0; pass < 2; pass++) await assert.rejects(archiveModule.packConversation(folders, await conversation()), /no space/);
    isFull = false;
    assert.equal((await archiveModule.packConversation(folders, await conversation())).packed, true);
    let texts = archivedTexts().join();
    assert.match(texts, /"first"/);
    assert.match(texts, /"other"/);
  });

  describe('after a packer was killed', () => {
    let aside;

    beforeEach(() => {
      fs.mkdirSync(folders.archive);
      aside = path.join(project, `.${SESSION}.aside`);
      fs.mkdirSync(aside);
    });

    it('brings a conversation that was out of its place back', async () => {
      fs.renameSync(path.join(project, `${SESSION}.jsonl`), path.join(aside, `${SESSION}.jsonl`));
      await archiveModule.clearLeftovers(folders);
      assert.deepEqual(fs.readdirSync(project).sort(), [SESSION, `${SESSION}.jsonl`]);
    });

    it('brings it back before the session is resumed', async () => {
      fs.renameSync(path.join(project, `${SESSION}.jsonl`), path.join(aside, `${SESSION}.jsonl`));
      fs.renameSync(path.join(project, SESSION), path.join(aside, SESSION));
      assert.equal(await archiveModule.restoreConversation(folders, SESSION), 'present');
      assert.equal(fs.existsSync(path.join(project, SESSION, 'subagents', 'agent-1.jsonl')), true);
    });

    it('keeps both when something new is in that place', async () => {
      fs.renameSync(path.join(project, `${SESSION}.jsonl`), path.join(aside, `${SESSION}.jsonl`));
      write(`${SESSION}.jsonl`, '{"new":1}\n');
      let conflicts = await archiveModule.clearLeftovers(folders);
      assert.match(fs.readFileSync(path.join(project, `${SESSION}.jsonl`), 'utf8'), /^\{"a":/, 'the whole one is in its place');
      let kept = fs.readdirSync(project).find(name => name.startsWith(`${SESSION}.kept-`));
      assert.equal(fs.readFileSync(path.join(project, kept, `${SESSION}.jsonl`), 'utf8'), '{"new":1}\n');
      assert.deepEqual(conflicts?.map(({ sessionId, error }) => [sessionId, error.includes(kept)]), [[SESSION, true]]);
    });

    it('tells a resumed run about files that had to make way', async () => {
      fs.renameSync(path.join(project, `${SESSION}.jsonl`), path.join(aside, `${SESSION}.jsonl`));
      write(`${SESSION}.jsonl`, '{"new":1}\n');
      let notices = [];
      await archiveModule.restoreConversation(folders, SESSION, 1_000, notice => notices.push(notice));
      assert.match(notices.join(), /\.kept-/);
    });

    it('finishes a removal that had begun, and removes unfinished copies', async () => {
      fs.renameSync(path.join(project, SESSION), path.join(aside, SESSION));
      fs.rmSync(path.join(project, `${SESSION}.jsonl`));
      fs.mkdirSync(path.join(project, `.${SESSION}.restore`));
      fs.writeFileSync(path.join(folders.archive, `${SESSION}.tar.zst.part`), 'half');
      await archiveModule.clearLeftovers(folders);
      assert.deepEqual(fs.readdirSync(project), []);
      assert.deepEqual(fs.readdirSync(folders.archive), []);
    });
  });

  it('refuses a conversation with a file name that the restore would refuse', async () => {
    write(`${SESSION}/back\\slash.txt`, 'x');
    await assert.rejects(archiveModule.packConversation(folders, await conversation()), /cannot restore/);
    assert.equal(fs.existsSync(path.join(project, `${SESSION}.jsonl`)), true);
    assert.equal(fs.existsSync(path.join(project, SESSION, 'back\\slash.txt')), true);
  });

  it('restores the mode of the files, and the time of the sub-agent files', async () => {
    let side = path.join(project, SESSION, 'subagents', 'agent-1.jsonl');
    let old = new Date('2026-01-02T03:04:05Z');
    fs.chmodSync(path.join(project, `${SESSION}.jsonl`), 0o640);
    fs.chmodSync(side, 0o644);
    fs.utimesSync(side, old, old);
    await archiveModule.packConversation(folders, await conversation());
    await archiveModule.restoreConversation(folders, SESSION);
    assert.equal(modeOf(path.join(project, `${SESSION}.jsonl`)), 0o640);
    assert.equal(modeOf(side), 0o644);
    assert.equal(fs.statSync(side).mtimeMs, old.getTime());
  });

  it('says that the archive file is missing when only its record is left', async () => {
    await archiveModule.packConversation(folders, await conversation());
    fs.rmSync(archiveFile());
    await assert.rejects(archiveModule.restoreConversation(folders, SESSION), /archive file is missing/);
  });

  it('asks a decoder for no more memory than a small archive needs', async () => {
    await archiveModule.packConversation(folders, await conversation());
    zlib.zstdDecompressSync(fs.readFileSync(archiveFile()), {
      params: {
        [zlib.constants.ZSTD_d_windowLogMax]: 20,
      },
    });
  });

  it('packs nothing without room for the archive', async () => {
    let result = await archiveModule.packConversation(folders, await conversation(), () => true, {
      freeBytes: async () => 100_000_000,
    });
    assert.deepEqual(result, {
      packed: false,
      reason: 'no_space',
    });
    assert.equal(fs.existsSync(path.join(project, `${SESSION}.jsonl`)), true);
  });

  it('packs a restored conversation again, with what was added', async () => {
    await archiveModule.packConversation(folders, await conversation());
    await archiveModule.restoreConversation(folders, SESSION);
    fs.appendFileSync(path.join(project, `${SESSION}.jsonl`), '{"more":1}\n');
    assert.equal((await archiveModule.packConversation(folders, await conversation())).packed, true);
    await archiveModule.restoreConversation(folders, SESSION);
    assert.match(fs.readFileSync(path.join(project, `${SESSION}.jsonl`), 'utf8'), /"more":1/);
  });

  it('restores nothing from a damaged archive', async () => {
    await archiveModule.packConversation(folders, await conversation());
    let bytes = fs.readFileSync(archiveFile());
    bytes[Math.floor(bytes.length / 2)] ^= 0xff;
    fs.writeFileSync(archiveFile(), bytes);
    await assert.rejects(archiveModule.restoreConversation(folders, SESSION));
    assert.deepEqual(fs.readdirSync(project), []);
  });

  it('refuses a record that names a file outside the session', async () => {
    await archiveModule.packConversation(folders, await conversation());
    let record = recordFile();
    let manifest = JSON.parse(fs.readFileSync(record, 'utf8'));
    manifest.files[1].name = `${SESSION}/../../outside`;
    fs.writeFileSync(record, JSON.stringify(manifest));
    await assert.rejects(archiveModule.restoreConversation(folders, SESSION), /not valid/);
  });

  it('gives a conversation that is in its place a new time, so that a packer keeps it', async () => {
    let main = path.join(project, `${SESSION}.jsonl`);
    let old = new Date(Date.now() - 48 * 3_600_000);
    fs.utimesSync(main, old, old);
    let found = await conversation();
    fs.mkdirSync(folders.archive);
    assert.equal(await archiveModule.restoreConversation(folders, SESSION), 'present');
    assert.ok(Date.now() - fs.statSync(main).mtimeMs < 60_000);
    assert.deepEqual(await archiveModule.packConversation(folders, found), {
      packed: false,
      reason: 'changed',
    });
  });

  it('packs and restores nothing while another process holds the lock, and takes over the lock of an ended one', async () => {
    fs.mkdirSync(folders.archive);
    let lock = path.join(folders.archive, `${SESSION}.lock`);
    let hold = (pid, startedAt, acquiredAt = Date.now()) => fs.writeFileSync(lock, JSON.stringify({
      pid,
      host: os.hostname(),
      startedAt,
      acquiredAt,
      token: 'other',
    }));
    hold(process.ppid);
    assert.deepEqual(await archiveModule.packConversation(folders, await conversation()), {
      packed: false,
      reason: 'in_use',
    });
    await assert.rejects(archiveModule.restoreConversation(folders, SESSION, 150), /still in use/);

    hold(process.ppid, null);
    let old = new Date(Date.now() - 2 * 3_600_000);
    fs.utimesSync(lock, old, old);
    assert.equal(await archiveModule.restoreConversation(folders, SESSION, 150), 'present', 'held for hours without a start time');
    hold(process.ppid, null, 1_000);
    assert.equal(await archiveModule.restoreConversation(folders, SESSION, 150), 'present', 'the process is younger than the lock');
    hold(process.ppid, 1_000);
    assert.equal(await archiveModule.restoreConversation(folders, SESSION, 150), 'present', 'another process has the PID now');
    hold(spawnSync(process.execPath, ['-e', '']).pid);
    assert.equal((await archiveModule.packConversation(folders, await conversation())).packed, true);
    assert.equal(fs.existsSync(lock), false);
  });

  it('leaves out links and a session that two projects hold', async () => {
    let other = path.join(folders.projects, '-tmp-other');
    fs.mkdirSync(other);
    fs.symlinkSync(path.join(project, `${SESSION}.jsonl`), path.join(other, '1b2c3d4e-0000-4000-8000-00000000a002.jsonl'));
    assert.deepEqual((await archiveModule.listConversations(folders.projects)).map(item => item.sessionId), [SESSION]);
    fs.copyFileSync(path.join(project, `${SESSION}.jsonl`), path.join(other, `${SESSION}.jsonl`));
    assert.deepEqual(await archiveModule.listConversations(folders.projects), []);
  });

  it('counts the archives and their size before and after', async () => {
    let empty = {
      count: 0,
      bytes: 0,
      packedBytes: 0,
    };
    assert.deepEqual(await archiveModule.conversationTotals(folders.archive), empty);
    let { bytes, packedBytes } = await archiveModule.packConversation(folders, await conversation());
    assert.deepEqual(await archiveModule.conversationTotals(folders.archive), {
      count: 1,
      bytes,
      packedBytes,
    });
  });
});

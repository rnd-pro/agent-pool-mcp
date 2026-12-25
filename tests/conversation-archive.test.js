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

  function archiveFile() {
    return path.join(folders.archive, `${SESSION}.tar.zst`);
  }

  it('packs a conversation with its sub-agent files, removes the original and restores it unchanged', async () => {
    let names = [`${SESSION}.jsonl`, `${SESSION}/subagents/agent-1.jsonl`, `${SESSION}/empty.txt`, LONG_NAME];
    let before = names.map(name => sha256(path.join(project, name)));

    let result = await archiveModule.packConversation(folders, await conversation());

    assert.equal(result.packed, true);
    assert.ok(result.packedBytes < result.bytes * 0.6, `the repeated image is stored once: ${result.packedBytes} of ${result.bytes}`);
    assert.deepEqual(fs.readdirSync(project), []);
    assert.equal(modeOf(folders.archive), 0o700);
    assert.deepEqual(fs.readdirSync(folders.archive).sort(), [`${SESSION}.json`, `${SESSION}.tar.zst`]);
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

  for (let [moment, suffix, archived] of [['is packed', '.part', false], ['has just been packed', '', true]]) {
    it(`keeps the original when it changes while it ${moment}`, async () => {
      let main = path.join(project, `${SESSION}.jsonl`);
      let settled = false;
      let packing = archiveModule.packConversation(folders, await conversation()).finally(() => {
        settled = true;
      });
      while (!settled && !fs.existsSync(archiveFile() + suffix)) await new Promise(resolve => setImmediate(resolve));
      fs.appendFileSync(main, '{"more":1}\n');
      assert.deepEqual(await packing, {
        packed: false,
        reason: 'changed',
      });
      assert.match(fs.readFileSync(main, 'utf8'), /"more":1/);
      assert.equal(fs.existsSync(path.join(project, SESSION, 'subagents', 'agent-1.jsonl')), true);
      assert.equal(fs.existsSync(archiveFile()), archived);
      assert.equal(fs.readdirSync(folders.archive).some(name => name.endsWith('.part')), false);
    });
  }

  // The names in the archive folder and the text of the conversation in each archive.
  function archivedTexts() {
    let names = fs.readdirSync(folders.archive).filter(name => name.endsWith('.tar.zst')).sort();
    return names.map(name => zlib.zstdDecompressSync(fs.readFileSync(path.join(folders.archive, name))).toString('latin1'));
  }

  it('never replaces an archive by a conversation that does not continue it, however long that is', async () => {
    write(`${SESSION}.jsonl`, '{"turn":"first"}\n');
    await archiveModule.packConversation(folders, await conversation());
    // A process that still had the session open writes on: a new file that lacks the old turns.
    write(`${SESSION}.jsonl`, '{"turn":"late"}\n');
    assert.equal(await archiveModule.restoreConversation(folders, SESSION), 'diverged');
    assert.equal(fs.readFileSync(path.join(project, `${SESSION}.jsonl`), 'utf8'), '{"turn":"late"}\n');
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
    assert.match(fs.readFileSync(path.join(project, `${SESSION}.jsonl`), 'utf8'), /"late"/);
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
      await archiveModule.clearLeftovers(folders);
      assert.equal(fs.readFileSync(path.join(project, `${SESSION}.jsonl`), 'utf8'), '{"new":1}\n');
      let kept = fs.readdirSync(project).find(name => name.startsWith(`${SESSION}.kept-`));
      assert.match(fs.readFileSync(path.join(project, kept, `${SESSION}.jsonl`), 'utf8'), /^\{"a":/);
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
    let record = path.join(folders.archive, `${SESSION}.json`);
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
    let hold = (pid, startedAt) => fs.writeFileSync(lock, JSON.stringify({
      pid,
      host: os.hostname(),
      startedAt,
      acquiredAt: Date.now(),
      token: 'other',
    }));
    hold(process.ppid);
    assert.deepEqual(await archiveModule.packConversation(folders, await conversation()), {
      packed: false,
      reason: 'in_use',
    });
    await assert.rejects(archiveModule.restoreConversation(folders, SESSION, 150), /still in use/);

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

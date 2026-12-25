import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { selectStreamingRunner } from '../src/runner/provider-runners.js';
import { getPortalStatePath } from '../src/runtime/paths.js';
import { createTask, failTask, removeTask, setNotifyCallback } from '../src/tools/results.js';

const SESSION = '1b2c3d4e-0000-4000-8000-00000000b001';
const TASK = '1b2c3d4e-0000-4000-8000-00000000b002';
const KEPT = {
  PATH: process.env.PATH,
  CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
};

describe('a resumed run of a packed conversation', () => {
  let root;
  let transcript;
  let launches;
  let notices;

  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-conversation-'));
    launches = path.join(root, 'launches.jsonl');
    transcript = path.join(root, 'config', 'projects', '-tmp-shop', `${SESSION}.jsonl`);
    fs.mkdirSync(path.dirname(transcript), { recursive: true });
    fs.writeFileSync(transcript, '{"turn":1}\n');
    // Answers like the CLI: a session without its file is reported as missing.
    fs.writeFileSync(path.join(root, 'claude'), `#!/usr/bin/env node
const fs = require('node:fs');
let args = process.argv.slice(2);
let resumed = args.includes('--resume');
let found = fs.existsSync(${JSON.stringify(transcript)});
fs.appendFileSync(${JSON.stringify(launches)}, JSON.stringify({ resumed, found }) + '\\n');
console.log(JSON.stringify(resumed && !found
  ? { type: 'result', is_error: true, startup_failure_reason: 'resume_target_not_found' }
  : { type: 'result', result: resumed ? 'resumed' : 'fresh', is_error: false, num_turns: 1 }));
`, { mode: 0o755 });
    process.env.PATH = `${root}${path.delimiter}${KEPT.PATH}`;
    process.env.CLAUDE_CONFIG_DIR = path.join(root, 'config');
    notices = [];
    setNotifyCallback((id, type, data) => {
      if (id === TASK && type === 'event' && String(data.content ?? '').startsWith('[RECOVER]')) notices.push(data.content);
    });
    createTask(TASK, 'go on', null, 'yolo', root, 'impl', null, null, null, null, null, {});
    let { conversationFolders, listConversations, packConversation } = await import('../src/runner/conversation-archive.js');
    let folders = conversationFolders();
    let [conversation] = await listConversations(folders.projects);
    assert.equal((await packConversation(folders, conversation)).packed, true);
    assert.equal(fs.existsSync(transcript), false);
  });

  afterEach(() => {
    setNotifyCallback(null);
    removeTask(TASK);
    for (let [name, value] of Object.entries(KEPT)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    fs.rmSync(getPortalStatePath('conversation-archive'), {
      recursive: true,
      force: true,
    });
    fs.rmSync(root, {
      recursive: true,
      force: true,
    });
  });

  function run() {
    return selectStreamingRunner('claude', TASK)({
      prompt: 'go on',
      cwd: root,
      timeout: 20,
      sessionId: SESSION,
      taskId: TASK,
    });
  }

  function started() {
    return fs.existsSync(launches) ? fs.readFileSync(launches, 'utf8').trim().split('\n').map(line => JSON.parse(line)) : [];
  }

  it('unpacks it before the CLI starts', async () => {
    let result = await run();
    assert.equal(result.response, 'resumed');
    assert.deepEqual(started(), [{
      resumed: true,
      found: true,
    }]);
    assert.equal(fs.readFileSync(transcript, 'utf8'), '{"turn":1}\n');
    assert.match(notices.join('\n'), /was unpacked/);
  });

  it('says why and starts a fresh session when the archive is damaged', async () => {
    let dir = getPortalStatePath('conversation-archive');
    for (let name of fs.readdirSync(dir)) if (name.endsWith('.tar.zst')) fs.writeFileSync(path.join(dir, name), 'damaged');
    let result = await run();
    assert.equal(result.response, 'fresh');
    assert.deepEqual(started().map(launch => launch.resumed), [true, false]);
    assert.match(notices[0], /could not be restored/);
  });

  it('goes on with the packed one when a fragment is in its place, and says so', async () => {
    fs.writeFileSync(transcript, '{"turn":"new"}\n');
    let result = await run();
    assert.equal(result.response, 'resumed');
    assert.equal(fs.readFileSync(transcript, 'utf8'), '{"turn":1}\n');
    assert.match(notices.join('\n'), /not part of this run/);
  });

  it('says that turns can be missing when the end of the conversation was replaced', async () => {
    let head = `{"turn":1,"text":"${'x'.repeat(5_000)}"}\n`;
    fs.writeFileSync(transcript, `${head}{"turn":2}\n`);
    let { conversationFolders, listConversations, packConversation } = await import('../src/runner/conversation-archive.js');
    fs.rmSync(getPortalStatePath('conversation-archive'), { recursive: true });
    let [conversation] = await listConversations(conversationFolders().projects);
    await packConversation(conversationFolders(), conversation);
    fs.writeFileSync(transcript, `${head}{"turn":"new"}\n`);
    assert.equal((await run()).response, 'resumed');
    assert.match(fs.readFileSync(transcript, 'utf8'), /"new"/);
    assert.match(notices.join('\n'), /lacks turns/);
  });

  it('starts nothing for a task that was stopped while its conversation was unpacked', async () => {
    let running = run();
    failTask(TASK, 'stopped');
    let result = await running;
    assert.match(result.errors[0], /ended before/);
    assert.deepEqual(started(), []);
  });
});

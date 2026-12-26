import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { selectStreamingRunner } from '../src/runner/provider-runners.js';
import { getPortalStatePath } from '../src/runtime/paths.js';
import { createGroup } from '../src/tools/groups.js';
import { createTask, failTask, getTask, removeTask, setNotifyCallback } from '../src/tools/results.js';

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

  it('starts nothing, says why and keeps the archive when that is damaged', async () => {
    let dir = getPortalStatePath('conversation-archive');
    for (let name of fs.readdirSync(dir)) if (name.endsWith('.tar.zst')) fs.writeFileSync(path.join(dir, name), 'damaged');
    let before = fs.readdirSync(dir);
    let result = await run();
    assert.deepEqual(started(), []);
    assert.equal(result.exitCode, 1);
    assert.match(result.errors[0], /could not be unpacked/);
    assert.deepEqual(result.resumeFailure, {
      provider: 'claude',
      sessionId: SESSION,
      evidence: 'archive_error',
    });
    assert.match(notices[0], /could not be unpacked/);
    assert.deepEqual(fs.readdirSync(dir), before);
  });

  it('starts nothing when only a late line is in its place, and does not name an archive that is gone', async () => {
    fs.writeFileSync(transcript, '{"turn":"late"}\n');
    let dir = getPortalStatePath('conversation-archive');
    fs.rmSync(path.join(dir, fs.readdirSync(dir).find(name => name.endsWith('.tar.zst'))));
    let result = await run();
    assert.deepEqual(started(), []);
    assert.match(result.errors[0], /archive file is missing.*may lack turns/);
    assert.doesNotMatch(result.errors[0], /is kept/);
  });

  it('ends a delegated run without another profile, and goes on with the conversation once the archive is repaired', async () => {
    let { createServer } = await import('../src/server.js');
    let handler = createServer()._requestHandlers.get('tools/call');
    setNotifyCallback(null);
    createGroup(root, {
      name: 'three-profiles',
      profiles: [
        {
          provider: 'claude',
          model: 'claude-haiku-5-5',
        },
        {
          provider: 'claude',
          model: 'claude-sonnet-5-5',
        },
        {
          provider: 'mock',
        },
      ],
    });
    async function delegate() {
      let response = await handler({
        method: 'tools/call',
        params: {
          name: 'delegate_task',
          arguments: {
            cwd: root,
            prompt: 'go on',
            context_mode: 'off',
            resource_group: 'three-profiles',
            session_id: SESSION,
          },
        },
      }, {});
      let task = getTask(response.structuredContent?.taskId);
      assert.ok(task, response.content[0].text);
      for (let i = 0; i < 500 && ['running', 'queued'].includes(task.status); i += 1) await new Promise(resolve => setTimeout(resolve, 20));
      return task;
    }

    let dir = getPortalStatePath('conversation-archive');
    let archive = path.join(dir, fs.readdirSync(dir).find(name => name.endsWith('.tar.zst')));
    let packed = fs.readFileSync(archive);
    fs.writeFileSync(archive, 'damaged');
    let failed = await delegate();
    assert.equal(failed.status, 'error');
    assert.match(failed.error, /^Nothing was started: .* could not be unpacked: .* Its archive is kept\.$/);
    assert.equal(failed.sessionId, SESSION);
    assert.deepEqual(started(), []);
    assert.deepEqual(failed.liveEvents.filter(event => event.type === 'provider_fallback'), []);

    fs.writeFileSync(archive, packed);
    let resumed = await delegate();
    assert.equal(resumed.status, 'done');
    assert.equal(resumed.result.response, 'resumed');
    assert.deepEqual(started(), [{
      resumed: true,
      found: true,
    }]);
  });

  it('fails a consultation in the session instead of ending it with an empty answer', async () => {
    let { consultPeer } = await import('../src/tools/consult.js');
    let dir = getPortalStatePath('conversation-archive');
    let consult = goOn => consultPeer({
      context: 'Shop',
      proposal: 'Pack the orders',
      provider: 'claude',
      parent_task_id: TASK,
      wait: true,
      ...goOn,
    }, root);
    let first = (await consult()).structuredContent;
    assert.deepEqual([first.status, first.response], ['done', 'fresh']);
    for (let name of fs.readdirSync(dir)) if (name.endsWith('.tar.zst')) fs.writeFileSync(path.join(dir, name), 'damaged');
    let second = await consult({
      session_id: SESSION,
      consultation_grant: first.consultationGrant,
    });
    assert.equal(second.isError, true);
    assert.equal(second.structuredContent.status, 'error');
    assert.match(second.structuredContent.error, /could not be unpacked/);
    assert.equal(getTask(second.structuredContent.taskId).result.unpackFailed, true);
    assert.equal(started().length, 1);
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

import {
  describe,
  it,
  before,
  after,
} from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createGroup } from '../src/tools/groups.js';
import { admissionQueueSnapshot } from '../src/runner/admission-queue.js';
import { getSlotLedger } from '../src/runner/slot-ledger.js';
import { countStartedTasks } from '../src/tools/results.js';

// These tests exercise providers that are disabled by default (src/runner/provider-policy.js).
process.env.AGENT_POOL_PROVIDERS = 'claude,codex,antigravity,opencode,kimi';

const CLIS = {
  antigravity: 'agy',
  opencode: 'opencode',
  codex: 'codex',
  claude: 'claude',
  kimi: 'kimi',
};
const MISSING = /CLI is not installed or not in PATH/;
// A system folder is refused as a workspace only after the CLI was found, so no run ever starts.
const REFUSED_CWD = path.parse(process.cwd()).root;
const REFUSED = /Refusing to delegate/;

describe('provider CLI lookup', () => {
  let previousPath = process.env.PATH;
  let root;
  let bin;
  let callTool;

  let stub = binary => path.join(bin, binary);
  let install = binary => fs.writeFileSync(stub(binary), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
  let delegate = async (provider) => {
    let response = await callTool('delegate_task', {
      cwd: REFUSED_CWD,
      provider,
      prompt: 'p',
    });
    assert.equal(response.isError, true);
    return response;
  };
  let answerOf = async provider => (await delegate(provider)).content[0].text;

  before(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-pool-cli-lookup-'));
    bin = path.join(root, 'bin');
    fs.mkdirSync(bin);
    process.env.PATH = [
      bin,
      '/usr/bin',
      '/bin',
    ].join(path.delimiter);
    let { createServer } = await import('../src/server.js');
    let handler = createServer()._requestHandlers.get('tools/call');
    callTool = (name, args) => handler({
      method: 'tools/call',
      params: {
        name,
        arguments: args,
      },
    }, {});
  });

  after(() => {
    process.env.PATH = previousPath;
    fs.rmSync(root, {
      recursive: true,
      force: true,
    });
  });

  function createClaudeGroup(name, secondProvider) {
    return createGroup(root, {
      name,
      provider: 'claude',
      rotate_on_error: true,
      profiles: [
        {
          provider: 'claude',
          model: 'claude-sonnet-5-5',
        },
        secondProvider,
      ],
    });
  }

  let delegateToGroup = group => callTool('delegate_task', {
    cwd: root,
    resource_group: group,
    prompt: 'p',
    admission_id: `card-of-${group}`,
  });

  it('names the missing CLI of a whole group on a free and on a full host, and leaves no task, slot or waiter', async (t) => {
    createClaudeGroup('missing', {
      provider: 'claude',
      model: 'claude-haiku-4-5',
    });
    let loadavg = t.mock.method(os, 'loadavg');
    for (let load of [
      0,
      9999,
      0,
      9999,
    ]) {
      loadavg.mock.mockImplementation(() => [
        load,
        load,
        load,
      ]);
      let response = await delegateToGroup('missing');
      assert.equal(response.isError, true);
      assert.equal(response.structuredContent?.admission?.reason, 'cli_missing', response.content[0].text);
    }
    let queue = await admissionQueueSnapshot();
    assert.equal(queue.running, 0);
    assert.deepEqual(queue.waiters, []);
    assert.equal(countStartedTasks(), 0);
  });

  it('returns the running task of an admission although the CLI is gone', async () => {
    createClaudeGroup('running', {
      provider: 'claude',
      model: 'claude-haiku-4-5',
    });
    await getSlotLedger().acquire({
      admissionId: 'card-of-running',
    });
    await getSlotLedger().redeem({
      admissionId: 'card-of-running',
      taskId: 'running-task',
    });
    let response = await delegateToGroup('running');
    await getSlotLedger().release({
      admissionId: 'card-of-running',
    });
    assert.equal(response.structuredContent?.taskId, 'running-task', response.content[0].text);
  });

  let itFinds = (provider, binary) => {
    it(`finds ${binary} installed after a refusal and keeps it found`, async () => {
      let refused = await delegate(provider);
      assert.match(refused.content[0].text, MISSING);
      let { admission } = refused.structuredContent;
      assert.equal(admission.reason, 'cli_missing');
      assert.equal(admission.notStarted, true);
      assert.equal(admission.provider, provider);
      assert.equal(admission.message, refused.content[0].text);
      assert.match(await answerOf(provider), MISSING);
      install(binary);
      assert.match(await answerOf(provider), REFUSED);
      fs.rmSync(stub(binary));
      assert.match(await answerOf(provider), REFUSED);
    });
  };

  // Claude comes last: a found CLI stays found, and the group test needs Codex without Claude.
  let { claude, ...others } = CLIS;
  for (let [provider, binary] of Object.entries(others)) itFinds(provider, binary);

  it('asks the host for a group with one CLI left', async (t) => {
    createClaudeGroup('one-left', {
      provider: 'codex',
      model: 'gpt-5.6-sol',
    });
    t.mock.method(os, 'loadavg', () => [
      9999,
      9999,
      9999,
    ]);
    let response = await delegateToGroup('one-left');
    assert.match(String(response.structuredContent?.admission?.reason), /^host_/, response.content[0].text);
  });

  itFinds('claude', claude);
});

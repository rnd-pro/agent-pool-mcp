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

// These tests exercise providers that are disabled by default (src/runner/provider-policy.js).
process.env.AGENT_POOL_PROVIDERS = 'claude,codex,antigravity,opencode,kimi';
// A busy host would answer before the CLI check.
process.env.AGENT_POOL_ADMISSION = 'off';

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

  it('refuses a group none of whose profiles has a CLI, and leaves no task or slot', async () => {
    let { createGroup } = await import('../src/tools/groups.js');
    let { admissionQueueSnapshot } = await import('../src/runner/admission-queue.js');
    let { countStartedTasks } = await import('../src/tools/results.js');
    createGroup(root, {
      name: 'missing',
      provider: 'claude',
      profiles: [
        {
          provider: 'claude',
          model: 'claude-sonnet-5-5',
        },
        {
          provider: 'claude',
          model: 'claude-haiku-4-5',
        },
      ],
    });
    let before = await admissionQueueSnapshot();
    let response = await callTool('delegate_task', {
      cwd: root,
      resource_group: 'missing',
      prompt: 'p',
      admission_id: 'missing-group',
    });
    assert.equal(response.isError, true, response.content[0].text);
    assert.equal(response.structuredContent?.admission?.reason, 'cli_missing', response.content[0].text);
    assert.deepEqual(await admissionQueueSnapshot(), before);
    assert.equal(countStartedTasks(), 0);
  });

  for (let [provider, binary] of Object.entries(CLIS)) {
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
  }
});

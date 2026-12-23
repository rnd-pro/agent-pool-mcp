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
    return response.content[0].text;
  };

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

  for (let [provider, binary] of Object.entries(CLIS)) {
    it(`finds ${binary} installed after a refusal and keeps it found`, async () => {
      assert.match(await delegate(provider), MISSING);
      assert.match(await delegate(provider), MISSING);
      install(binary);
      assert.match(await delegate(provider), REFUSED);
      fs.rmSync(stub(binary));
      assert.match(await delegate(provider), REFUSED);
    });
  }
});

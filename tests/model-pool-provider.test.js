import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createOpenCodeEnv, cleanupTmpConfig } from '../src/runner/provider-config.js';
import { modelPoolModelIds, prepareModelPoolRun, readModelPoolDescriptor } from '../src/runner/model-pool-provider.js';

// These tests exercise providers that are disabled by default (src/runner/provider-policy.js).
process.env.AGENT_POOL_PROVIDERS = 'claude,codex,antigravity,opencode,kimi';

const PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const TOKEN = 'mpg-tenant-token-test-value';

let descriptor = (overrides = {}) => ({
  version: 1,
  baseURL: 'http://127.0.0.1:4120/v1',
  tokenEnv: 'MPG_TENANT_HARNESS_TOKEN',
  models: {
    'pool/free': {
      name: 'pool/free (free)',
      tool_call: true,
      limit: {
        context: 32000,
        output: 4096,
      },
    },
  },
  ...overrides,
});

function portalHome(content, { tokenFile = null } = {}) {
  let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-pool-model-pool-'));
  if (content) {
    fs.mkdirSync(path.join(dir, 'model-pool'));
    fs.writeFileSync(path.join(dir, 'model-pool', 'provider.json'), JSON.stringify(content));
    if (tokenFile) fs.writeFileSync(path.join(dir, 'model-pool', 'tenant-token'), `${tokenFile}\n`);
  }
  return {
    dir,
    env: {
      AGENT_PORTAL_CONFIG_DIR: dir,
    },
  };
}

describe('model pool OpenCode provider', () => {
  it('reads only a loopback descriptor with a token env name, never a token', () => {
    let missing = portalHome(null);
    let remote = portalHome(descriptor({ baseURL: 'https://gateway.example.com/v1' }));
    let good = portalHome(descriptor());
    try {
      assert.equal(readModelPoolDescriptor(missing.env), null);
      assert.equal(readModelPoolDescriptor(remote.env), null);
      assert.deepEqual(modelPoolModelIds(good.env), ['model-pool/pool/free']);
      assert.deepEqual(modelPoolModelIds(missing.env), []);
    } finally {
      for (let home of [missing, remote, good]) fs.rmSync(home.dir, {
        recursive: true,
        force: true,
      });
    }
  });

  it('prepares a run with an env reference in the config and the token only in the child env', () => {
    let fromFile = portalHome(descriptor(), { tokenFile: TOKEN });
    try {
      let unknown = prepareModelPoolRun('model-pool/pool/paid', fromFile.env);
      assert.match(unknown.error, /no model "pool\/paid"/);

      let run = prepareModelPoolRun('model-pool/pool/free', fromFile.env);
      assert.equal(run.error, null);
      assert.deepEqual(run.childEnv, { MPG_TENANT_HARNESS_TOKEN: TOKEN });
      assert.equal(run.provider['model-pool'].npm, '@ai-sdk/openai-compatible');
      assert.equal(run.provider['model-pool'].options.apiKey, '{env:MPG_TENANT_HARNESS_TOKEN}');

      let fromEnv = prepareModelPoolRun('model-pool/pool/free', {
        ...fromFile.env,
        MPG_TENANT_HARNESS_TOKEN: 'from-env',
      });
      assert.equal(fromEnv.childEnv.MPG_TENANT_HARNESS_TOKEN, 'from-env');

      let { tmpDir, envOverrides } = createOpenCodeEnv(null, undefined, {
        model: 'model-pool/pool/free',
        providers: run.provider,
      });
      try {
        let text = fs.readFileSync(envOverrides.OPENCODE_CONFIG, 'utf8');
        let config = JSON.parse(text);
        assert.equal(config.mcp, undefined);
        assert.equal(config.provider['model-pool'].options.baseURL, 'http://127.0.0.1:4120/v1');
        assert.equal(config.provider['model-pool'].models['pool/free'].tool_call, true);
        assert.ok(!text.includes(TOKEN));
      } finally {
        cleanupTmpConfig(tmpDir);
      }
    } finally {
      fs.rmSync(fromFile.dir, {
        recursive: true,
        force: true,
      });
    }
  });

  it('fails closed without a descriptor or a token', () => {
    let missing = portalHome(null);
    let noToken = portalHome(descriptor());
    try {
      assert.match(prepareModelPoolRun('model-pool/pool/free', missing.env).error, /not configured/);
      assert.match(prepareModelPoolRun('model-pool/pool/free', noToken.env).error, /token is missing/);
    } finally {
      for (let home of [missing, noToken]) fs.rmSync(home.dir, {
        recursive: true,
        force: true,
      });
    }
  });
});

function sendRequest(server, method, params, id) {
  return new Promise((resolve, reject) => {
    let buffer = '';
    let timer = setTimeout(() => {
      cleanup();
      reject(new Error(`Timed out waiting for ${method}`));
    }, 5000);
    function cleanup() {
      clearTimeout(timer);
      server.stdout.removeListener('data', onData);
    }
    function onData(chunk) {
      buffer += chunk.toString();
      let lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (let line of lines) {
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (message.id !== id) continue;
        cleanup();
        if (message.error) reject(new Error(message.error.message));
        else resolve(message.result);
        return;
      }
    }
    server.stdout.on('data', onData);
    server.stdin.write(`${JSON.stringify({
      jsonrpc: '2.0',
      id,
      method,
      params,
    })}\n`);
  });
}

async function waitForTask(server, taskId, firstRequestId) {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    let result = await sendRequest(server, 'tools/call', {
      name: 'get_task_result',
      arguments: { task_id: taskId },
    }, firstRequestId + attempt);
    if (!(result.content?.[0]?.text ?? '').includes('Task is still running')) return result;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Task ${taskId} did not complete`);
}

describe('model pool delegation', () => {
  it('runs a pool virtual model standalone with the provider declared and the token in the child env', async () => {
    let home = portalHome(descriptor(), { tokenFile: TOKEN });
    let binDir = path.join(home.dir, 'bin');
    let workspace = path.join(home.dir, 'workspace');
    let record = path.join(home.dir, 'run.json');
    fs.mkdirSync(binDir);
    fs.mkdirSync(workspace);
    fs.writeFileSync(path.join(home.dir, 'agent-portal.json'), JSON.stringify({
      providerModels: {
        opencode: ['deepseek/deepseek-v4-flash'],
      },
    }));
    let opencodePath = path.join(binDir, 'opencode');
    fs.writeFileSync(opencodePath, `#!/usr/bin/env node
const fs = require('node:fs');
const args = process.argv.slice(2);
if (args[0] !== 'run') {
  console.log('[]');
  process.exit(0);
}
fs.writeFileSync(process.env.RUN_RECORD, JSON.stringify({
  args,
  config: fs.readFileSync(process.env.OPENCODE_CONFIG, 'utf8'),
  tokenInEnv: process.env.MPG_TENANT_HARNESS_TOKEN === ${JSON.stringify(TOKEN)},
  pwd: process.env.PWD,
  cwd: process.cwd(),
}));
console.log(JSON.stringify({ type: 'text', text: 'pool answered', sessionID: 'ses-pool' }));
`);
    fs.chmodSync(opencodePath, 0o755);

    let server = spawn(process.execPath, [path.join(PACKAGE_ROOT, 'index.js')], {
      cwd: workspace,
      env: {
        ...process.env,
        PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
        HOME: path.join(home.dir, 'home'),
        AGENT_PORTAL_CONFIG_DIR: home.dir,
        AGENT_POOL_DEPTH: '0',
        MPG_TENANT_HARNESS_TOKEN: '',
        RUN_RECORD: record,
      },
      stdio: [
        'pipe',
        'pipe',
        'pipe',
      ],
    });
    let closed = new Promise(resolve => server.once('close', resolve));
    try {
      await sendRequest(server, 'initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: {
          name: 'model-pool-test',
          version: '1.0.0',
        },
      }, 1);
      let tools = await sendRequest(server, 'tools/list', {}, 2);
      let delegate = tools.tools.find((tool) => tool.name === 'delegate_task');
      assert.match(delegate.inputSchema.properties.model.description, /model-pool\/pool\/free/);

      await sendRequest(server, 'tools/call', {
        name: 'create_group',
        arguments: {
          name: 'free-pool',
          profiles: [
            {
              provider: 'opencode',
              model: 'model-pool/pool/free',
            },
          ],
          max_agents: 1,
        },
      }, 3);
      let delegated = await sendRequest(server, 'tools/call', {
        name: 'delegate_task',
        arguments: {
          resource_group: 'free-pool',
          prompt: 'use the pool',
          cwd: workspace,
          context_mode: 'off',
        },
      }, 4);
      let taskId = (delegated.content?.[0]?.text ?? '').match(/`([0-9a-f-]{36})`/)?.[1];
      assert.ok(taskId, JSON.stringify(delegated));
      let result = await waitForTask(server, taskId, 10);
      assert.match(result.content?.[0]?.text ?? '', /pool answered/);

      let run = JSON.parse(fs.readFileSync(record, 'utf8'));
      assert.ok(run.args.includes('--standalone'));
      assert.equal(run.args[run.args.indexOf('-m') + 1], 'model-pool/pool/free');
      assert.equal(run.tokenInEnv, true);
      assert.equal(fs.realpathSync(run.pwd), run.cwd);
      assert.ok(!run.config.includes(TOKEN));
      let config = JSON.parse(run.config);
      assert.equal(config.provider['model-pool'].options.apiKey, '{env:MPG_TENANT_HARNESS_TOKEN}');
    } finally {
      server.stdin.end();
      server.kill('SIGTERM');
      await closed;
      fs.rmSync(home.dir, {
        recursive: true,
        force: true,
      });
    }
  });
});

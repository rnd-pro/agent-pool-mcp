import { afterEach, beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { admitAgent } from '../src/runner/admission-queue.js';
import { enableEmbeddedShutdown, shutdownPool } from '../src/runner/process-shutdown.js';
import { SlotLedger } from '../src/runner/slot-ledger.js';

let PACKAGE_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let WORKER = `#!${process.execPath}
const fs = require('node:fs');
const args = process.argv.slice(2);
if (!args.includes('exec')) {
  console.log('codex 0.test');
  process.exit(0);
}
fs.appendFileSync(process.env.WORKER_LOG, process.pid + '\\n');
process.on('SIGTERM', () => process.exit(143));
setInterval(() => {}, 1000);
`;

let root;
let server;
let workerLog;
let ledgerDir;
let nextId;

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

let workers = () => fs.existsSync(workerLog) ? fs.readFileSync(workerLog, 'utf8').trim().split('\n').map(Number) : [];

function specs() {
  let dir = path.join(ledgerDir, 'waiting-tasks');
  return fs.existsSync(dir) ? fs.readdirSync(dir).filter((name) => name.endsWith('.json')) : [];
}

async function until(check, what) {
  for (let attempt = 0; attempt < 200; attempt++) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`Timed out: ${what}`);
}

function request(method, params) {
  let id = nextId++;
  return new Promise((resolve, reject) => {
    let buffer = '';
    let timer = setTimeout(() => reject(new Error(`Timed out: ${method}`)), 15_000);
    server.stdout.on('data', function onData(chunk) {
      buffer += chunk;
      for (let line of buffer.split('\n').slice(0, -1)) {
        let message = JSON.parse(line);
        if (message.id !== id) continue;
        clearTimeout(timer);
        server.stdout.off('data', onData);
        resolve(message.result);
      }
      buffer = buffer.slice(buffer.lastIndexOf('\n') + 1);
    });
    server.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
  });
}

async function call(name, args) {
  let result = await request('tools/call', {
    name,
    arguments: args,
  });
  assert.ok(!result.isError, result.content?.[0]?.text);
  return result;
}

let delegate = (args) => call('delegate_task', {
  prompt: 'go',
  cwd: path.join(root, 'workspace'),
  context_mode: 'off',
  ...args,
});

async function stopped(stop) {
  let exit = once(server, 'exit');
  stop();
  let timer = setTimeout(() => server.kill('SIGKILL'), 10_000);
  let [
    code,
  ] = await exit;
  clearTimeout(timer);
  return code;
}

function closePipes() {
  server.stdout.destroy();
  server.stderr.destroy();
  server.stdin.destroy();
}

describe('A shutdown starts nothing new', () => {
  beforeEach(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-pool-shutdown-'));
    workerLog = path.join(root, 'workers.log');
    ledgerDir = path.join(root, 'ledger');
    nextId = 1;
    for (let dir of [
      'bin',
      'workspace',
      'home',
      'portal-home',
    ]) fs.mkdirSync(path.join(root, dir));
    fs.writeFileSync(path.join(root, 'bin/codex'), WORKER, { mode: 0o755 });
    fs.writeFileSync(path.join(root, 'workspace/agent-pool.config.json'), JSON.stringify({
      limits: {
        maxConcurrent: 1,
      },
    }));
    server = spawn(process.execPath, [
      path.join(PACKAGE_ROOT, 'index.js'),
    ], {
      cwd: path.join(root, 'workspace'),
      env: {
        ...process.env,
        PATH: `${path.join(root, 'bin')}${path.delimiter}${process.env.PATH}`,
        HOME: path.join(root, 'home'),
        AGENT_PORTAL_CONFIG_DIR: path.join(root, 'portal-home'),
        AGENT_POOL_LEDGER_DIR: ledgerDir,
        AGENT_POOL_PROVIDERS: 'codex',
        AGENT_POOL_DEPTH: '0',
        AGENT_POOL_ADMISSION: 'off',
        WORKER_LOG: workerLog,
      },
      stdio: 'pipe',
    });
    server.stderr.resume();
    await request('initialize', {
      protocolVersion: '2024-11-05',
      capabilities: {},
      clientInfo: {
        name: 'shutdown-test',
        version: '1.0.0',
      },
    });
  });

  afterEach(() => {
    if (server.exitCode === null && server.signalCode === null) server.kill('SIGKILL');
    for (let pid of workers()) if (pid && isAlive(pid)) process.kill(pid, 'SIGKILL');
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function queueTwo() {
    for (let index = 0; index < 3; index++) await delegate({ provider: 'codex' });
    await until(() => workers().length === 1, 'the first worker runs');
    assert.equal(specs().length, 2);
  }

  for (let [
    name,
    stop,
  ] of [
    [
      'SIGTERM',
      () => server.kill('SIGTERM'),
    ],
    [
      'a gone client',
      closePipes,
    ],
    [
      'SIGTERM and closed pipes',
      () => {
        closePipes();
        server.kill('SIGTERM');
      },
    ],
  ]) {
    it(`keeps the waiting tasks for the next start after ${name}`, async () => {
      await queueTwo();
      assert.equal(await stopped(stop), 0);
      assert.equal(workers().length, 1);
      assert.equal(isAlive(workers()[0]), false);
      assert.equal(specs().length, 2);
      let ledger = JSON.parse(fs.readFileSync(path.join(ledgerDir, 'slots.json'), 'utf8'));
      assert.equal(Object.keys(ledger.waiters).length, 2);
    });
  }

  it('does not go on to the next profile of a stopped run', async () => {
    await call('create_group', {
      name: 'fallback',
      rotation_mode: 'error_fallback',
      profiles: [
        {
          provider: 'codex',
          model: 'first-model',
        },
        {
          provider: 'codex',
          model: 'second-model',
        },
      ],
    });
    await delegate({ resource_group: 'fallback' });
    await until(() => workers().length === 1, 'the first worker runs');
    assert.equal(await stopped(() => server.kill('SIGTERM')), 0);
    assert.equal(workers().length, 1);
    assert.equal(isAlive(workers()[0]), false);
  });
});

describe('An admission under way when the shutdown begins', () => {
  it('stays a waiter although a slot is free', async () => {
    let dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agent-pool-shutdown-'));
    let ledger = new SlotLedger({ dir });
    let free = false;
    let ask = () => admitAgent({
      admissionId: 'waiting',
      taskId: 'waiting',
    }, {
      ledger,
      evaluate: () => free ? { admitted: true } : {
        admitted: false,
        reason: 'concurrency',
      },
    });
    try {
      assert.equal((await ask()).admitted, false);
      free = true;
      let answer;
      await ledger.transaction(() => {
        answer = ask();
        enableEmbeddedShutdown();
        shutdownPool('test');
      });
      answer = await answer;
      assert.equal(answer.admitted, false);
      assert.notEqual(answer.terminal, true);
      let data = JSON.parse(fs.readFileSync(path.join(dir, 'slots.json'), 'utf8'));
      assert.deepEqual(Object.keys(data.waiters), [
        'waiting',
      ]);
      assert.deepEqual(data.slots, {});
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

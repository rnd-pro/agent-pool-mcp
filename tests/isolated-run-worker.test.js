import { spawn } from 'node:child_process';
import { it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// The process and its worker thread both load the test preload, as `node --import` does.
const PRELOAD = new URL('./_ledger-setup.js', import.meta.url).href;
const PATHS = new URL('../src/isolation/path-guard.js', import.meta.url).href;

const RUN = `
  import fs from 'node:fs';
  import path from 'node:path';
  import { Worker, isMainThread, parentPort } from 'node:worker_threads';
  import { ISOLATION_ENV } from ${JSON.stringify(PATHS)};

  function state() {
    let file = path.join(process.env[ISOLATION_ENV.registry], 'slots.json');
    let denied = null;
    try {
      fs.writeFileSync(path.join(process.env.SENTINEL_PROFILE, 'x'), '');
    } catch (error) {
      denied = error.name;
    }
    return {
      home: process.env.HOME,
      environments: Object.keys(JSON.parse(fs.readFileSync(file, 'utf8')).testEnvironments),
      denied,
    };
  }

  if (isMainThread) {
    let main = state();
    let worker = new Worker(new URL(import.meta.url));
    worker.on('message', (thread) => {
      console.log(JSON.stringify({ main, thread }));
    });
  } else {
    parentPort.postMessage(state());
  }
`;

it('a worker thread shares the isolated run of its process and registers nothing', async (t) => {
  let dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'isolated-worker-')));
  t.after(() => fs.rmSync(dir, {
    recursive: true,
    force: true,
  }));
  let script = path.join(dir, 'run.mjs');
  let registry = path.join(dir, 'registry');
  let profile = path.join(dir, 'sentinel', '.agent-portal');
  fs.mkdirSync(profile, {
    recursive: true,
  });
  fs.writeFileSync(script, RUN);
  let child = spawn(process.execPath, ['--import', PRELOAD, script], {
    env: {
      ...process.env,
      TEST_ISOLATION_REGISTRY_DIR: registry,
      TEST_ISOLATION_PROTECT: path.join(dir, 'sentinel'),
      SENTINEL_PROFILE: profile,
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  let text = '';
  child.stdout.on('data', chunk => text += chunk);
  assert.equal(await new Promise(resolve => child.on('close', resolve)), 0);
  let { main, thread } = JSON.parse(text);
  assert.equal(main.environments.length, 1);
  assert.equal(main.denied, 'PathGuardError');
  assert.deepEqual(thread, main);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(registry, 'slots.json'), 'utf8')).testEnvironments, {});
});

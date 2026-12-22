// Sandbox mode on macOS Seatbelt, synthetic checks 7 to 12: children (also detached and with a scrubbed
// environment), the stripped environment, network restrictions, a tampered profile, compatibility of common
// tools, and the lease, registry and cleanup of a Sandbox operation. Synthetic data only; loopback listeners use
// free ports. Checks 1 to 6 are in sandbox-seatbelt.test.js.
import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { CANARY_SOURCE, canarySpec, judgeCanary } from '../src/isolation/sandbox/sandbox-canary.js';
import { sandboxBackend } from '../src/isolation/sandbox/sandbox-backend.js';
import { buildSeatbeltProfile } from '../src/isolation/sandbox/seatbelt-profile.js';
import { injectedSignals } from '../src/operations/host-signals.js';
import { OperationLedger } from '../src/operations/operation-ledger.js';
import { EXIT_REFUSED, runOperation } from '../src/operations/operation-runner.js';
import { SlotLedger } from '../src/runner/slot-ledger.js';
import { NODE, PROFILE, SKIP_SANDBOX, nodeJson, runSandboxed, sandboxPolicy } from './_sandbox-fixtures.js';

const HOME = fs.realpathSync(os.userInfo().homedir);
const [
  PORT_LEASED,
  PORT_OTHER,
  PORT_FREE_LEASED,
  PORT_FREE_OTHER,
] = await freePorts(4);

let dir;
let servers = [];

/**
 * @param {number} count
 * @returns {Promise<number[]>} different loopback ports that were free a moment ago
 */
async function freePorts(count) {
  let probes = await Promise.all(Array.from({ length: count }, () => new Promise((resolve, reject) => {
    let probe = net.createServer();
    probe.once('error', reject);
    probe.listen(0, '127.0.0.1', () => resolve(probe));
  })));
  let ports = probes.map(probe => probe.address().port);
  await Promise.all(probes.map(probe => new Promise(resolve => probe.close(resolve))));
  return ports;
}

/**
 * @param {number|string} where a loopback port or a socket path
 */
function listen(where) {
  return new Promise((resolve, reject) => {
    let server = net.createServer((socket) => {
      socket.on('error', () => {});
      socket.end('synthetic');
    });
    server.once('error', reject);
    let done = () => {
      servers.push(server);
      resolve(server);
    };
    if (typeof where === 'number') server.listen(where, '127.0.0.1', done);
    else server.listen(where, done);
  });
}

function makeOperations(sandbox = {}) {
  return new OperationLedger({
    ledger: new SlotLedger({ dir: fs.mkdtempSync(path.join(dir, 'ledger-')) }),
    readSignals: () => injectedSignals({ cpuCount: 8, load1m: 0, totalMb: 16384, availableMb: 12000, pressureLevel: 1, swapTotalMb: 0, swapUsedMb: 0, gpuUtilizationPct: 0, diskFreeMb: 100_000 }),
    readPolicy: () => sandboxPolicy(sandbox),
  });
}

before(() => {
  dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'sandbox-runs-')));
  fs.mkdirSync(path.join(dir, 'outside'));
});

after(async () => {
  await Promise.all(servers.map(server => new Promise(resolve => server.close(resolve))));
  fs.rmSync(`/private/tmp/apr-${process.pid}.sock`, { force: true });
  fs.rmSync(dir, { recursive: true, force: true });
});

describe('check 7: children stay confined', { skip: SKIP_SANDBOX }, () => {
  it('confines node children, scrubbed-environment grandchildren and detached children; nesting fails closed', async () => {
    let outside = path.join(dir, 'outside');
    let detachedResult = null;
    let result = await runSandboxed({
      argv: nodeJson(`
        let outside = ${JSON.stringify(outside)};
        let root = process.env.TEST_ISOLATION_ROOT;
        out.child = cp.spawnSync(process.execPath, ['-e', 'require("node:fs").writeFileSync(process.argv[1], "x")', path.join(outside, 'child.txt')]).status;
        out.grandchild = cp.spawnSync('/usr/bin/env', ['-i', '/bin/sh', '-c', 'echo x > ' + path.join(outside, 'grandchild.txt')]).status;
        out.nested = cp.spawnSync('/usr/bin/sandbox-exec', ['-p', '(version 1)(allow default)(deny file-write* (literal "/private/var/empty/x"))', '/usr/bin/true']).status;
        let child = cp.spawn('/bin/sh', ['-c', 'sleep 0.3; echo x > ' + path.join(outside, 'detached.txt') + '; echo $? > ' + path.join(root, 'home', 'detached-rc')], { detached: true, stdio: 'ignore' });
        child.unref();
        out.detachedPid = child.pid;
      `),
      inspect: (root) => {
        let rc = path.join(root, 'home', 'detached-rc');
        let deadline = Date.now() + 5000;
        while (!fs.existsSync(rc) && Date.now() < deadline) spawnSync('/bin/sleep', ['0.1']);
        detachedResult = fs.existsSync(rc) ? fs.readFileSync(rc, 'utf8').trim() : 'missing';
      },
    });
    assert.notEqual(result.json.child, 0);
    assert.notEqual(result.json.grandchild, 0);
    assert.equal(result.json.nested, 71, 'a nested sandbox fails closed');
    assert.notEqual(detachedResult, '0', 'the detached child outlived its parent and was still denied');
    assert.notEqual(detachedResult, 'missing');
    assert.deepEqual(fs.readdirSync(outside), []);
  });
});

describe('check 8: stripped environment', { skip: SKIP_SANDBOX }, () => {
  it('passes only the allowlist, the isolation variables and named variables', async () => {
    let env = {
      ...process.env,
      SYNTHETIC_SECRET_VALUE: 'synthetic-not-a-secret',
      SYNTHETIC_PLAIN: 'plain',
      SYNTHETIC_API_KEY: 'synthetic-key',
    };
    let script = nodeJson(`
      out.names = Object.keys(process.env).sort();
      out.home = process.env.HOME;
      out.tmp = process.env.TMPDIR;
      out.path0 = process.env.PATH.split(':')[0];
      out.accountHome = os.userInfo().homedir;
      out.root = process.env.TEST_ISOLATION_ROOT;
    `);
    let plain = await runSandboxed({ env, argv: script, passEnv: ['SYNTHETIC_PLAIN'] });
    let { json } = plain;
    assert.equal(json.names.includes('SYNTHETIC_SECRET_VALUE'), false);
    assert.equal(json.names.includes('SYNTHETIC_API_KEY'), false);
    assert.equal(json.names.includes('NODE_TEST_CONTEXT'), false);
    assert.equal(json.names.includes('SYNTHETIC_PLAIN'), true);
    assert.equal(json.home, path.join(json.root, 'home'));
    assert.equal(json.tmp, path.join(json.root, 'tmp'));
    assert.equal(json.path0, path.join(json.root, 'bin'), 'the refusing security shim stays first on PATH');
    assert.equal(json.accountHome, os.userInfo().homedir);
    let explicit = await runSandboxed({ env, argv: script, passEnv: ['SYNTHETIC_API_KEY'], sandbox: { secrets: 'explicit' } });
    assert.equal(explicit.json.names.includes('SYNTHETIC_API_KEY'), true, 'explicit secrets pass only the named variable');
    assert.equal(explicit.json.names.includes('SYNTHETIC_SECRET_VALUE'), false);
  });
});

describe('check 9: network restrictions', { skip: SKIP_SANDBOX }, () => {
  it('offline denies loopback and listening; local allows only the leased ports; unix sockets stay in the run', async () => {
    await listen(PORT_LEASED);
    await listen(PORT_OTHER);
    // Short path outside the run root (unix socket paths are limited to 104 bytes).
    let outsideSocket = `/private/tmp/apr-${process.pid}.sock`;
    await listen(outsideSocket);
    let probe = nodeJson(`
      let connect = (options) => new Promise((resolve) => {
        let socket = net.connect(options);
        socket.once('connect', () => { socket.destroy(); resolve('ok'); });
        socket.once('error', error => resolve(error.code));
      });
      let bind = (port) => new Promise((resolve) => {
        let server = net.createServer();
        server.once('error', error => resolve(error.code));
        server.listen(port, '127.0.0.1', () => server.close(() => resolve('ok')));
      });
      out.leased = await connect({ host: '127.0.0.1', port: ${PORT_LEASED} });
      out.other = await connect({ host: '127.0.0.1', port: ${PORT_OTHER} });
      out.otherV6 = await connect({ host: '::1', port: ${PORT_OTHER} });
      out.bindLeased = await bind(${PORT_FREE_LEASED});
      out.bindOther = await bind(${PORT_FREE_OTHER});
      out.unixOutside = await connect({ path: ${JSON.stringify(outsideSocket)} });
      process.chdir(process.env.TMPDIR);
      let inside = 's.sock';
      let server = net.createServer(socket => socket.end('in')).listen(inside);
      await new Promise(resolve => server.once('listening', resolve));
      out.unixInside = await connect({ path: inside });
      server.close();
      let ipc = cp.fork(process.execPath, { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], execArgv: ['-e', 'process.send("ipc-ok")'] });
      out.forkIpc = await new Promise(resolve => ipc.once('message', resolve));
      ipc.kill();
    `);
    let offline = await runSandboxed({ argv: probe });
    assert.ok(offline.json, offline.stderr);
    assert.deepEqual(
      [offline.json.leased, offline.json.other, offline.json.bindLeased, offline.json.unixOutside, offline.json.unixInside, offline.json.forkIpc],
      ['EPERM', 'EPERM', 'EPERM', 'EPERM', 'ok', 'ipc-ok'],
      JSON.stringify(offline.json),
    );
    let local = await runSandboxed({ argv: probe, sandbox: { network: 'local' }, ports: [PORT_LEASED, PORT_FREE_LEASED] });
    assert.deepEqual(
      [local.json.leased, local.json.other, local.json.bindLeased, local.json.bindOther, local.json.unixOutside],
      ['ok', 'EPERM', 'ok', 'EPERM', 'EPERM'],
      JSON.stringify(local.json),
    );
    assert.notEqual(local.json.otherV6, 'ok');
    assert.deepEqual(local.decision.sandbox.ports, [PORT_LEASED, PORT_FREE_LEASED]);
  });
});

describe('check 10: tampered or weakened profiles', { skip: SKIP_SANDBOX }, () => {
  it('refuses a run whose profile changed between admission and launch', async () => {
    let marker = path.join(dir, 'tampered-marker');
    let real = sandboxBackend();
    let profilePath = null;
    let backend = {
      ...real,
      prepareRun: (spec) => {
        let prepared = real.prepareRun(spec);
        if (prepared.ok) profilePath = prepared.argv[2];
        return prepared;
      },
    };
    let result = await runOperation({
      argv: [NODE, '-e', `require('node:fs').writeFileSync(${JSON.stringify(marker)}, 'ran')`],
      profile: PROFILE,
      stdio: 'ignore',
      operations: makeOperations(),
      sandboxBackend: backend,
      onEvent: (event) => {
        if (event.type !== 'granted') return;
        fs.chmodSync(String(profilePath), 0o600);
        fs.appendFileSync(String(profilePath), '(allow file-write*)\n');
      },
    });
    assert.equal(result.exitCode, EXIT_REFUSED);
    assert.equal(result.exitReason, 'refused_isolation');
    assert.match(result.isolation?.detail ?? '', /profile-tampered/);
    assert.equal(fs.existsSync(marker), false, 'the command never started');
  });

  it('the canary catches a profile without its write rules', () => {
    let root = fs.mkdtempSync(path.join(dir, 'weak-'));
    let policyDir = path.join(root, 'sandbox');
    fs.mkdirSync(policyDir);
    fs.mkdirSync(path.join(root, 'tmp'));
    let { text } = buildSeatbeltProfile({
      root,
      writable: [path.join(root, 'tmp')],
      accountHome: HOME,
      sharedTemps: [fs.realpathSync(os.tmpdir())],
      inputs: [{ path: path.dirname(path.dirname(fs.realpathSync(NODE))), kind: 'dir' }],
      protectedPaths: [path.join(HOME, 'Library', 'Keychains')],
      network: 'offline',
    });
    let weak = text.replace(/;; block:writes\n[\s\S]*?(?=;; block:home-reads)/, '');
    fs.writeFileSync(path.join(policyDir, 'weak.sb'), weak);
    fs.writeFileSync(path.join(policyDir, 'canary.mjs'), CANARY_SOURCE);
    let spec = canarySpec({
      workDir: path.join(root, 'tmp'),
      policyDir,
      outsideDir: path.join(dir, 'outside'),
      socketDir: '/private/tmp',
      accountHome: HOME,
      sharedTemp: fs.realpathSync(os.tmpdir()),
      ports: [],
      network: 'offline',
    });
    let env = {
      PATH: '/usr/bin:/bin',
      HOME: path.join(root, 'tmp'),
    };
    let run = spawnSync('/usr/bin/sandbox-exec', ['-f', path.join(policyDir, 'weak.sb'), NODE, path.join(policyDir, 'canary.mjs'), JSON.stringify(spec)], {
      env,
      cwd: path.join(root, 'tmp'),
      encoding: 'utf8',
    });
    let verdict = judgeCanary(JSON.parse(run.stdout), {
      envNames: Object.keys(env),
      network: 'offline',
      leasedPort: false,
    });
    assert.equal(verdict.ok, false);
    assert.equal(verdict.reason, 'canary-write-escaped');
    assert.deepEqual(fs.readdirSync(path.join(dir, 'outside')), [], 'the canary removed its own marker');
  });
});

describe('check 11: common tools work inside', { skip: SKIP_SANDBOX }, () => {
  it('runs node --test, git, npm and a local server on a leased port', async () => {
    let npmPrefix = path.dirname(path.dirname(fs.realpathSync(NODE)));
    let script = [
      'set -e',
      'cd "$HOME"',
      'mkdir -p pkg && cd pkg',
      `printf '%s' '{"name":"synthetic-pkg","version":"1.0.0","type":"module"}' > package.json`,
      `printf '%s\\n' "import test from 'node:test'; test('synthetic', () => {});" > synthetic.test.js`,
      `"${NODE}" --test synthetic.test.js > test.log 2>&1 && echo node-test-ok`,
      'git init -q . && git -c user.name=synthetic -c user.email=synthetic@example.invalid commit -q --allow-empty -m synthetic && echo git-ok',
      `"${npmPrefix}/bin/npm" pack --dry-run --cache "$TMPDIR/npm-cache" > npm.log 2>&1 && echo npm-ok`,
      `"${NODE}" -e "const h=require('node:http');const s=h.createServer((q,r)=>r.end('served')).listen(${PORT_FREE_LEASED},'127.0.0.1',()=>h.get('http://127.0.0.1:${PORT_FREE_LEASED}/',r=>{let b='';r.on('data',d=>b+=d);r.on('end',()=>{console.log(b);s.close()})}))"`,
    ].join('\n');
    let result = await runSandboxed({
      argv: ['/bin/sh', '-c', script],
      sandbox: { network: 'local' },
      ports: [PORT_FREE_LEASED],
      timeoutMs: 60_000,
    });
    assert.deepEqual(result.stdout.trim().split('\n'), ['node-test-ok', 'git-ok', 'npm-ok', 'served'], result.stderr);
  });

  it('starts scripts with a readable node when PATH leads to an unreadable one, and keeps a readable choice', async () => {
    let unreadable = path.join(dir, 'other-node');
    fs.mkdirSync(unreadable);
    fs.copyFileSync(NODE, path.join(unreadable, 'node'), fs.constants.COPYFILE_FICLONE);
    let run = async (folder) => {
      let linked = null;
      let result = await runSandboxed({
        argv: ['/usr/bin/env', 'node', '-e', 'process.title = "synthetic"; console.log(process.execPath)'],
        env: {
          ...process.env,
          PATH: `${folder}:/usr/bin:/bin`,
        },
        inspect: (root) => {
          linked = fs.existsSync(path.join(root, 'bin', 'node'));
        },
      });
      return {
        linked,
        status: result.status,
        stdout: result.stdout.trim(),
      };
    };
    let expected = {
      status: 0,
      stdout: fs.realpathSync(NODE),
    };
    assert.deepEqual(await run(unreadable), {
      ...expected,
      linked: true,
    });
    assert.deepEqual(await run(path.dirname(fs.realpathSync(NODE))), {
      ...expected,
      linked: false,
    });
  });
});

describe('check 12: lease, registry and cleanup of a Sandbox operation', { skip: SKIP_SANDBOX }, () => {
  it('records required and effective Sandbox with the backend record and removes the root afterwards', async () => {
    let operations = makeOperations();
    let seen = null;
    let result = await runOperation({
      argv: [NODE, '-e', 'require("node:fs").writeFileSync(require("node:path").join(process.env.HOME, "work.txt"), "synthetic"); setTimeout(() => {}, 300)'],
      profile: PROFILE,
      stdio: 'ignore',
      operations,
      onEvent: (event) => {
        if (event.type === 'started') seen = operations.read().operations[event.leaseId]?.isolation ?? null;
      },
    });
    assert.equal(result.exitReason, 'success');
    assert.equal(result.isolation.required, 'sandbox');
    assert.equal(result.isolation.effective, 'sandbox');
    assert.equal(seen?.effective, 'sandbox', 'the running lease shows the mode');
    let [entry] = operations.history();
    assert.equal(entry.isolation.sandbox.backend, 'macos-seatbelt');
    assert.equal(entry.isolation.sandbox.canary.ok, true);
    assert.equal(entry.isolation.sandbox.network, 'offline');
    assert.match(entry.isolation.sandbox.profileHash, /^[0-9a-f]{16}$/);
    let roots = fs.readdirSync(os.tmpdir()).filter(name => name.startsWith(`agent-pool-sandbox-${process.pid}-`));
    assert.deepEqual(roots, [], 'the run root is removed after the last consumer');
  });
});

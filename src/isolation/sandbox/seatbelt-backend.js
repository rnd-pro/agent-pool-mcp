/**
 * macOS Seatbelt backend of the Sandbox mode (sandbox-backend.js): `/usr/bin/sandbox-exec` by absolute path
 * with a profile generated for each run (seatbelt-profile.js), written read-only into the run's policy folder,
 * which the run cannot write. A run is admitted only after the host probe (seatbelt-probe.js) and its canary
 * (sandbox-canary.js) under the exact launch pass; otherwise it is refused with a reason before anything
 * starts.
 *
 * Run root layout: `home`, `tmp` and the policy's work folders are writable; `sandbox` (profile, canary),
 * `bin` (the refusing `security` shim, a `node` link when PATH leads to an unreadable one) and the registry marker are not.
 *
 * @module agent-pool/isolation/sandbox/seatbelt-backend
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';

import { canonicalPath, isInside, protectedRoots, resolveProgram, validateIsolationRoot } from '../path-guard.js';
import { CANARY_SOURCE, canarySpec, judgeCanary } from './sandbox-canary.js';
import { sandboxLaunchConflict } from './sandbox-compat.js';
import { CREDENTIAL_PATHS, sandboxEnv } from './sandbox-policy.js';
import { ProfileInputError, buildSeatbeltProfile, profileProblem } from './seatbelt-profile.js';
import { SEATBELT_EXECUTABLE, createSeatbeltProbe } from './seatbelt-probe.js';

/** Keychain folders of the account and the system (the account one is relative to the home). */
const KEYCHAIN_PATHS = Object.freeze([
  'Library/Keychains',
]);

const SYSTEM_PROTECTED = Object.freeze([
  '/Library/Keychains',
  '/private/var/db/SystemKeys',
]);

const SHARED_TEMPS = Object.freeze([
  '/private/tmp',
  '/private/var/tmp',
]);

/**
 * @param {string} reason
 * @param {string} detail
 * @param {object} [summary]
 * @returns {import('./sandbox-backend.js').Refusal}
 */
function refuse(reason, detail, summary) {
  return {
    ok: false,
    reason,
    detail,
    ...(summary ? { summary } : {}),
  };
}

/**
 * The run's read inputs in the account home: the policy's paths, the program it starts, and the Node.js
 * runtime the canary uses.
 * @param {object} input
 * @param {string[]} input.readPaths
 * @param {string[]} input.argv
 * @param {NodeJS.ProcessEnv} input.env
 * @param {string} input.home canonical account home
 * @param {string[]} input.protectedPaths
 * @returns {{inputs: {path: string, kind: 'dir'|'file'}[]} | {reason: string, detail: string}}
 */
function readInputs({ readPaths, argv, env, home, protectedPaths }) {
  let inputs = new Map();
  for (let item of readPaths) {
    let real = canonicalPath(item);
    let stat = fs.statSync(real, { throwIfNoEntry: false });
    if (!stat) return { reason: 'input-missing', detail: `The read path ${item} does not exist.` };
    if (isInside(home, real)) return { reason: 'input-too-broad', detail: `The read path ${item} contains the account home.` };
    let hit = protectedPaths.find(entry => isInside(real, entry) || isInside(entry, real));
    if (hit) return { reason: 'input-protected', detail: `The read path ${item} overlaps the protected ${hit}.` };
    inputs.set(real, stat.isDirectory() ? 'dir' : 'file');
  }
  let program = resolveProgram(argv[0], env);
  if (program) {
    let real = canonicalPath(program);
    if (isInside(real, home) && !inputs.has(real)) inputs.set(real, 'file');
  }
  let runtime = path.dirname(path.dirname(canonicalPath(process.execPath)));
  if (isInside(runtime, home) && runtime !== home) inputs.set(runtime, 'dir');
  return {
    inputs: [...inputs].map(([item, kind]) => ({
      path: item,
      kind,
    })),
  };
}

/**
 * Link `node` in the run's `bin` folder (first on PATH, not writable by the run) to this process's Node.js when
 * the one PATH leads to is unreadable inside: a script that starts through `env node` would run it anyway, since
 * exec needs no read access, and macOS crashes a program that sets its process title without reading its own files.
 * @param {string} root
 * @param {NodeJS.ProcessEnv} env
 * @param {(target: string) => boolean} readable
 */
function linkReadableNode(root, env, readable) {
  let found = resolveProgram('node', env);
  if (!found) return;
  let folder = canonicalPath(path.dirname(found));
  if (readable(folder) && readable(canonicalPath(found))) return;
  let bin = path.join(root, 'bin');
  fs.mkdirSync(bin, { recursive: true, mode: 0o700 });
  fs.symlinkSync(canonicalPath(process.execPath), path.join(bin, 'node'));
}

/**
 * @param {object} [options]
 * @param {string} [options.executable]
 * @param {string} [options.platform]
 * @returns {import('./sandbox-backend.js').SandboxBackend}
 */
export function createSeatbeltBackend({ executable = SEATBELT_EXECUTABLE, platform = process.platform } = {}) {
  let probe = createSeatbeltProbe({
    executable,
    platform,
  });

  /**
   * @param {import('./sandbox-backend.js').RunSpec} spec
   * @returns {import('./sandbox-backend.js').PreparedRun|import('./sandbox-backend.js').Refusal}
   */
  function prepareRun({ root, env, isolationNames, argv, cwd = null, policy, ports = [], passEnv = [], profiles }) {
    let started = performance.now();
    let host = probe();
    if (!host.ok) return refuse(host.reason ?? 'backend-broken', host.detail ?? 'The sandbox backend is not available.');
    let conflict = sandboxLaunchConflict(argv);
    if (conflict) return refuse(conflict.reason, conflict.detail);
    let home = canonicalPath(os.userInfo().homedir);
    let realRoot;
    try {
      realRoot = validateIsolationRoot(root, profiles, env);
      if (isInside(realRoot, home)) throw new Error('it is inside the account home');
      if ((fs.statSync(realRoot).mode & 0o077) !== 0) throw new Error('it is not private (mode 0700)');
    } catch (error) {
      return refuse('root-invalid', `The run root cannot hold a sandbox: ${error.message}`);
    }
    if (policy.network === 'local' && !ports.length) return refuse('network-ports-missing', 'Local network needs leased ports; the run has none.');
    let protectedPaths = [...new Set([
      ...protectedRoots(profiles, env),
      ...[...CREDENTIAL_PATHS, ...KEYCHAIN_PATHS].map(item => path.join(home, item)),
      ...SYSTEM_PROTECTED,
    ].map(item => canonicalPath(item)))];
    let found = readInputs({
      readPaths: policy.readPaths,
      argv,
      env,
      home,
      protectedPaths,
    });
    if ('reason' in found) return refuse(found.reason, found.detail);
    let launchEnv = sandboxEnv({
      env,
      isolationNames,
      passEnv,
      policy,
    });
    if (!launchEnv.ok) return refuse(launchEnv.reason, launchEnv.detail);
    let writable = ['home', 'tmp', ...policy.writePaths].map(name => path.join(realRoot, name));
    for (let folder of writable) fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    let runEnv = {
      ...launchEnv.env,
      TMPDIR: path.join(realRoot, 'tmp'),
    };
    let runCwd = cwd ? canonicalPath(cwd) : path.join(realRoot, 'home');
    let sharedTemps = [...new Set([canonicalPath(os.tmpdir()), ...SHARED_TEMPS])];
    let readable = target => isInside(target, realRoot)
      || found.inputs.some(input => isInside(target, input.path))
      || ![home, ...sharedTemps].some(top => isInside(target, top));
    if (!readable(runCwd)) return refuse('cwd-unreadable', `The working folder ${cwd} is not readable inside the sandbox; use the run root or a read path.`);
    let profile;
    try {
      profile = buildSeatbeltProfile({
        root: realRoot,
        writable,
        accountHome: home,
        sharedTemps,
        inputs: found.inputs,
        protectedPaths,
        network: policy.network,
        ports,
      });
    } catch (error) {
      if (error instanceof ProfileInputError) return refuse('profile-input-invalid', error.message);
      throw error;
    }
    linkReadableNode(realRoot, runEnv, readable);
    let policyDir = path.join(realRoot, 'sandbox');
    fs.mkdirSync(policyDir, { mode: 0o700 });
    let profilePath = path.join(policyDir, 'run.sb');
    let canaryPath = path.join(policyDir, 'canary.mjs');
    fs.writeFileSync(profilePath, profile.text, { mode: 0o400 });
    fs.writeFileSync(canaryPath, CANARY_SOURCE, { mode: 0o400 });
    let wrap = command => [executable, '-f', profilePath, ...command];
    let summary = {
      backend: 'macos-seatbelt',
      profileHash: profile.hash.slice(0, 16),
      network: policy.network,
      ports: policy.network === 'local' ? [...ports] : [],
      inputs: found.inputs.map(input => input.path),
      writable: writable.map(folder => path.relative(realRoot, folder)),
      mcp: policy.mcp,
      secrets: policy.secrets,
      env: Object.keys(runEnv).sort(),
    };
    let canaryStarted = performance.now();
    let spec = canarySpec({
      workDir: path.join(realRoot, 'tmp'),
      policyDir,
      outsideDir: canonicalPath(os.tmpdir()),
      socketDir: SHARED_TEMPS[0],
      accountHome: home,
      sharedTemp: canonicalPath(os.tmpdir()),
      ports,
      network: policy.network,
    });
    // A listener outside the root: a connect the sandbox allowed would succeed (the kernel queues it while
    // spawnSync blocks this thread); a missing socket would only say ENOENT.
    let listener = net.createServer(socket => socket.destroy());
    listener.on('error', () => {});
    listener.listen(String(spec.unixOutside));
    let run;
    try {
      run = spawnSync(executable, ['-f', profilePath, process.execPath, canaryPath, JSON.stringify(spec)], {
        env: runEnv,
        cwd: runCwd,
        encoding: 'utf8',
        timeout: 10_000,
      });
    } finally {
      listener.close();
      fs.rmSync(String(spec.unixOutside), { force: true });
    }
    let report = null;
    try {
      report = JSON.parse(run.stdout);
    } catch {
      report = null;
    }
    let canary = judgeCanary(report, {
      envNames: Object.keys(runEnv),
      network: policy.network,
      leasedPort: Boolean(spec.netLeased),
    });
    summary.canary = {
      ok: canary.ok,
      ms: Math.round(performance.now() - canaryStarted),
      checks: canary.checks,
    };
    summary.probe = host.checks.map(check => check.name);
    if (!canary.ok) return refuse(canary.reason ?? 'canary-failed', canary.detail ?? 'The canary failed.', summary);
    let verify = () => {
      let text;
      try {
        text = fs.readFileSync(profilePath, 'utf8');
      } catch {
        return 'the profile is missing';
      }
      return profileProblem(text, profile.hash);
    };
    let problem = verify();
    if (problem) return refuse('profile-tampered', `Before launch: ${problem}.`, summary);
    summary.admissionMs = Math.round(performance.now() - started);
    return {
      ok: true,
      argv: wrap(argv),
      env: runEnv,
      cwd: runCwd,
      verify,
      summary,
    };
  }

  return {
    name: 'macos-seatbelt',
    probe,
    prepareRun,
  };
}

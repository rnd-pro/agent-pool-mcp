/**
 * Host probe of the macOS Seatbelt backend, before any run is admitted:
 *
 * - `platform`: macOS only (`platform-unsupported`);
 * - `executable`: `/usr/bin/sandbox-exec` is a regular root-owned file in a root-owned folder, writable by
 *   nobody else (`backend-missing`, `backend-untrusted`);
 * - `not-nested`: a profile with one deny rule applies; exit 71 means this process already runs in a sandbox,
 *   where no further sandbox can be applied (`already-sandboxed`). A bare allow-all profile is not enough: it
 *   applies even inside another sandbox;
 * - `template`: a generated profile for a probe root compiles and runs `/usr/bin/true` (`profile-invalid` on
 *   exit 65, the profile syntax error).
 *
 * The result is cached per process and invalidated when the OS release or the executable changes.
 *
 * @module agent-pool/isolation/sandbox/seatbelt-probe
 */
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { canonicalPath } from '../path-guard.js';
import { buildSeatbeltProfile } from './seatbelt-profile.js';

export const SEATBELT_EXECUTABLE = '/usr/bin/sandbox-exec';

/** sandbox-exec exit status when a sandbox cannot be applied inside another one. */
export const EXIT_NESTED = 71;
/** sandbox-exec exit status of a profile it cannot compile. */
export const EXIT_PROFILE = 65;

/**
 * @param {fs.Stats} stat
 * @returns {boolean}
 */
function rootOnly(stat) {
  return stat.uid === 0 && (stat.mode & 0o022) === 0;
}

/**
 * @param {string} executable
 * @returns {{ok: boolean, reason: string|null, detail: string}}
 */
function checkExecutable(executable) {
  let stat;
  try {
    stat = fs.lstatSync(executable);
  } catch {
    return {
      ok: false,
      reason: 'backend-missing',
      detail: `${executable} is not installed.`,
    };
  }
  let folder = fs.statSync(path.dirname(executable));
  if (!stat.isFile() || !rootOnly(stat) || !rootOnly(folder)) {
    return {
      ok: false,
      reason: 'backend-untrusted',
      detail: `${executable} must be a regular file owned by root in a root-owned folder, writable by nobody else.`,
    };
  }
  return {
    ok: true,
    reason: null,
    detail: `${executable}: root-owned, mode ${(stat.mode & 0o777).toString(8)}`,
  };
}

/**
 * @param {string} executable
 * @returns {{ok: boolean, reason: string|null, detail: string}}
 */
function checkNotNested(executable) {
  let run = spawnSync(executable, ['-p', '(version 1)(allow default)(deny file-write* (literal "/private/var/empty/agent-pool-probe"))', '/usr/bin/true'], {
    stdio: 'ignore',
    timeout: 5000,
  });
  if (run.status === 0) {
    return {
      ok: true,
      reason: null,
      detail: 'a restricting profile applies',
    };
  }
  return {
    ok: false,
    reason: run.status === EXIT_NESTED ? 'already-sandboxed' : 'backend-broken',
    detail: run.status === EXIT_NESTED
      ? 'This process already runs inside a sandbox; a run sandbox cannot be applied inside it.'
      : `sandbox-exec failed with ${run.error?.code ?? `exit ${run.status}`}.`,
  };
}

/**
 * @param {string} executable
 * @returns {{ok: boolean, reason: string|null, detail: string}}
 */
function checkTemplate(executable) {
  let probeRoot = canonicalPath(fs.mkdtempSync(path.join(os.tmpdir(), 'agent-pool-sandbox-probe-')));
  try {
    let profile = buildSeatbeltProfile({
      root: probeRoot,
      writable: [probeRoot],
      accountHome: canonicalPath(os.userInfo().homedir),
      sharedTemps: [canonicalPath(os.tmpdir())],
      inputs: [],
      protectedPaths: ['/Library/Keychains'],
      network: 'local',
      ports: [1],
    });
    let file = path.join(probeRoot, 'probe.sb');
    fs.writeFileSync(file, profile.text, { mode: 0o400 });
    let run = spawnSync(executable, ['-f', file, '/usr/bin/true'], {
      stdio: 'ignore',
      timeout: 5000,
    });
    if (run.status === 0) {
      return {
        ok: true,
        reason: null,
        detail: 'the generated profile compiles and runs',
      };
    }
    let reasons = {
      [EXIT_PROFILE]: 'profile-invalid',
      [EXIT_NESTED]: 'already-sandboxed',
    };
    return {
      ok: false,
      reason: reasons[String(run.status)] ?? 'backend-broken',
      detail: `The generated profile was not accepted (${run.error?.code ?? `exit ${run.status}`}).`,
    };
  } finally {
    fs.rmSync(probeRoot, { recursive: true, force: true });
  }
}

/**
 * @param {string} executable
 * @returns {string}
 */
function cacheKey(executable) {
  try {
    let stat = fs.statSync(executable);
    return `${os.release()}:${stat.ino}:${stat.size}:${stat.mtimeMs}`;
  } catch {
    return `${os.release()}:missing`;
  }
}

/**
 * @param {object} [options]
 * @param {string} [options.executable]
 * @param {string} [options.platform]
 * @returns {(options?: {force?: boolean}) => import('./sandbox-backend.js').ProbeResult}
 */
export function createSeatbeltProbe({ executable = SEATBELT_EXECUTABLE, platform = process.platform } = {}) {
  let cached = null;
  return ({ force = false } = {}) => {
    let key = cacheKey(executable);
    if (!force && cached?.key === key) return cached.result;
    let started = performance.now();
    let checks = [];
    let steps = [
      ['platform', () => (platform === 'darwin'
        ? { ok: true, reason: null, detail: `macOS ${os.release()}` }
        : { ok: false, reason: 'platform-unsupported', detail: `${platform} is not macOS.` })],
      ['executable', () => checkExecutable(executable)],
      ['not-nested', () => checkNotNested(executable)],
      ['template', () => checkTemplate(executable)],
    ];
    let failed = null;
    for (let [name, step] of steps) {
      let outcome = step();
      checks.push({
        name,
        ok: outcome.ok,
        detail: outcome.detail,
      });
      if (!outcome.ok) {
        failed = outcome;
        break;
      }
    }
    let result = {
      ok: !failed,
      backend: 'macos-seatbelt',
      reason: failed?.reason ?? null,
      detail: failed?.detail ?? null,
      checks,
      checkedAt: Date.now(),
      ms: Math.round(performance.now() - started),
    };
    cached = {
      key,
      result,
    };
    return result;
  };
}

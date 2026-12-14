// Fixtures of the Sandbox mode tests (macOS Seatbelt): a policy with one Sandbox profile, admission of a
// command through the operation admission (isolation-admission.js) and a run of the admitted launch with its
// output captured, and the test-only native checker (tests/fixtures/sandbox-check.c). Synthetic data only.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { sandboxBackend } from '../src/isolation/sandbox/sandbox-backend.js';
import { admitOperation } from '../src/operations/isolation-admission.js';
import { resolveHostResourcesPolicy } from '../src/operations/profiles.js';

export const NODE = process.execPath;
export const PROFILE = 'sandbox-check';

let probe = sandboxBackend().probe();
/** Reason to skip the Seatbelt tests on this host, or false. */
export const SKIP_SANDBOX = probe.ok ? false : `no OS sandbox backend here (${probe.reason})`;

/**
 * @param {object} [sandbox] the profile's Sandbox policy
 * @returns {import('../src/operations/profiles.js').HostResourcesPolicy}
 */
export function sandboxPolicy(sandbox = {}) {
  return resolveHostResourcesPolicy({
    rampMs: 0,
    heartbeatMs: 500,
    profiles: {
      [PROFILE]: {
        cpu: 1,
        ramMb: 256,
        isolation: 'sandbox',
        test: true,
        sandbox,
      },
    },
  });
}

/**
 * @param {object} options
 * @param {string[]} options.argv
 * @param {object} [options.sandbox]
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {number[]} [options.ports]
 * @param {string[]} [options.passEnv]
 * @param {string|null} [options.cwd]
 * @param {import('../src/isolation/sandbox/sandbox-backend.js').SandboxBackend} [options.backend]
 */
export function admitSandbox({ argv, sandbox = {}, env = process.env, ports = [], passEnv = [], cwd = null, backend }) {
  return admitOperation({
    policy: sandboxPolicy(sandbox),
    profileName: PROFILE,
    env,
    cwd,
    argv,
    ports,
    isolation: { passEnv },
    ...(backend ? { backend } : {}),
  });
}

/**
 * Admit a command and run the admitted launch, capturing its output. `inspect` sees the run root before it is
 * released (and removed).
 * @param {Parameters<typeof admitSandbox>[0] & {inspect?: (root: string) => void, timeoutMs?: number}} options
 * @returns {Promise<{decision: object, status: number|null, stdout: string, stderr: string, json: any, root: string|null}>}
 */
export async function runSandboxed({ inspect, timeoutMs = 30_000, ...options }) {
  let admitted = await admitSandbox(options);
  if (admitted.decision.blocked) {
    return {
      decision: admitted.decision,
      status: null,
      stdout: '',
      stderr: '',
      json: null,
      root: null,
    };
  }
  let root = String(admitted.env.TEST_ISOLATION_ROOT);
  try {
    let argv = /** @type {string[]} */ (admitted.argv);
    let run = spawnSync(argv[0], argv.slice(1), {
      env: admitted.env,
      cwd: admitted.cwd ?? undefined,
      encoding: 'utf8',
      timeout: timeoutMs,
    });
    let json = null;
    try {
      json = JSON.parse(run.stdout);
    } catch {
      json = null;
    }
    inspect?.(root);
    return {
      decision: admitted.decision,
      status: run.status,
      stdout: run.stdout,
      stderr: run.stderr,
      json,
      root,
    };
  } finally {
    admitted.release();
  }
}

/**
 * A node command whose script prints one JSON object.
 * @param {string} body statements that fill `out`
 * @returns {string[]}
 */
export function nodeJson(body) {
  return [NODE, '--input-type=module', '-e', `import fs from 'node:fs'; import os from 'node:os'; import path from 'node:path'; import net from 'node:net'; import cp from 'node:child_process';
let out = {};
let code = (fn) => { try { let value = fn(); return value === undefined ? 'ok' : value; } catch (error) { return error.code || error.message; } };
${body}
process.stdout.write(JSON.stringify(out));`];
}

/**
 * Compile the test-only native checker into `dir` with the Xcode command line tools.
 * @param {string} dir
 * @returns {{file: string|null, skip: string|false}}
 */
export function compileChecker(dir) {
  let source = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures', 'sandbox-check.c');
  let file = path.join(dir, 'sandbox-check');
  let run = spawnSync('/usr/bin/clang', ['-O0', '-o', file, source], {
    encoding: 'utf8',
    timeout: 60_000,
  });
  if (run.status !== 0 || !fs.existsSync(file)) {
    return {
      file: null,
      skip: `the native checker did not compile: ${(run.stderr || run.error?.message || '').trim().slice(0, 200)}`,
    };
  }
  return {
    file,
    skip: false,
  };
}

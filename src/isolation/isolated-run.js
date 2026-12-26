/**
 * Isolated runs: a private per-run root in the system temp folder with HOME, XDG and the isolation variables
 * inside it, a refusing `security` first on PATH (keychain-guard.js), and the root registered so it is removed
 * after the last consumer, or by the next sweep when the run is cancelled or killed.
 *
 * - `startIsolatedRun` turns this process into an isolated run (a test preload, a demo or a review script):
 *   it changes `process.env` and installs the in-process write and Keychain guards, which children inherit.
 *   A worker thread that loads the same preload uses the run of its process and registers none of its own: it can
 *   be terminated at any point, also as the holder of the registry lock, which then waits for the whole process.
 * - `prepareIsolatedChild` builds the environment of one child (an `op run` command) without changing this
 *   process; the caller releases it when the child's tree has ended.
 *
 * @module agent-pool/isolation/isolated-run
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isMainThread } from 'node:worker_threads';

import { writeKeychainShim } from './keychain-guard.js';
import { ISOLATION_ENV, assertDestination, canonicalPath, isolatedChildEnv } from './path-guard.js';
import { ROOT_MARKER, TestEnvironmentRegistry } from './test-env-registry.js';
import { installWriteGuard } from './write-guard.js';

/**
 * @param {object} options
 * @param {string} options.owner
 * @param {string} options.prefix
 * @param {string} options.runId
 * @param {string[]} options.profiles
 * @param {string[]} options.clearEnv
 * @param {(home: string, root: string) => Record<string, string>} options.productEnv
 * @param {NodeJS.ProcessEnv} options.base the environment to start from (not changed)
 * @param {boolean} [options.processOwned]
 */
async function createIsolationRoot({ owner, prefix, runId, profiles, clearEnv, productEnv, base, processOwned = false }) {
  let root = canonicalPath(fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-${process.pid}-`)));
  let kept = { ...base };
  for (let name of clearEnv) delete kept[name];
  let env = isolatedChildEnv({
    root,
    runId,
    base: kept,
  });
  let home = /** @type {string} */ (env.HOME);
  fs.mkdirSync(home, { mode: 0o700 });
  let shim = writeKeychainShim(root);
  let product = productEnv(home, root);
  Object.assign(env, product, {
    PATH: [shim, kept.PATH].filter(Boolean).join(path.delimiter),
  });
  for (let value of [home, ...Object.values(product).filter(item => path.isAbsolute(item))]) {
    assertDestination(value, {
      profiles,
      env,
    });
  }
  let registry = new TestEnvironmentRegistry({ profiles });
  if (!processOwned) await registry.sweep();
  let { id } = await registry.register({
    owner,
    runId,
    root,
    consumer: processOwned ? { localPid: process.pid } : undefined,
  });
  return {
    root,
    home,
    env,
    id,
    registry,
  };
}

/** The run this thread's process already is in; the thread got its environment and needs only the guards. */
function joinIsolatedRun(profiles, env) {
  installWriteGuard({
    profiles,
    env,
  });
  let root = /** @type {string} */ (env[ISOLATION_ENV.root]);
  return {
    root,
    home: /** @type {string} */ (env.HOME),
    runId: /** @type {string} */ (env[ISOLATION_ENV.runId]),
    id: JSON.parse(fs.readFileSync(path.join(root, ROOT_MARKER), 'utf8')).id,
    registry: new TestEnvironmentRegistry({ profiles }),
  };
}

/**
 * @param {object} options
 * @param {string} options.owner suite or tool name recorded in the registry
 * @param {string[]} options.profiles real-profile folders (path-guard.js)
 * @param {string} [options.prefix] name prefix of the root folder
 * @param {string[]} [options.clearEnv] inherited path variables to drop (they could point anywhere)
 * @param {(home: string, root: string) => Record<string, string>} [options.productEnv] product variables; absolute paths are checked
 * @param {NodeJS.ProcessEnv} [options.env]
 * @param {boolean} [options.processOwned] own this fixture until exit and defer host-wide cleanup to a sweep
 * @returns {Promise<{root: string, home: string, runId: string, id: string, registry: TestEnvironmentRegistry}>}
 */
export async function startIsolatedRun({ owner, profiles, prefix = 'isolated-run', clearEnv = [], productEnv = () => ({}), env = process.env, processOwned = false }) {
  if (!isMainThread && env[ISOLATION_ENV.root]) return joinIsolatedRun(profiles, env);
  let runId = env[ISOLATION_ENV.runId] || `${owner}-${process.pid}-${Date.now().toString(36)}`;
  let created = await createIsolationRoot({
    owner,
    prefix,
    runId,
    profiles,
    clearEnv,
    productEnv,
    base: env,
    processOwned,
  });
  for (let name of clearEnv) delete env[name];
  Object.assign(env, created.env);
  installWriteGuard({
    profiles,
    env,
  });
  process.on('exit', () => {
    if (processOwned) created.registry.releaseOwnedSync(created.id, created.root);
    else created.registry.releaseSync(created.id);
  });
  return {
    root: created.root,
    home: created.home,
    runId,
    id: created.id,
    registry: created.registry,
  };
}

/**
 * The isolated environment of one child run, registered with this process (the child's holder) as its
 * consumer. This process is not changed. Call `release` once the child's process tree has ended.
 * @param {object} options
 * @param {string} options.owner
 * @param {string} options.runId
 * @param {string[]} options.profiles
 * @param {string} [options.prefix]
 * @param {string[]} [options.clearEnv]
 * @param {(home: string, root: string) => Record<string, string>} [options.productEnv]
 * @param {NodeJS.ProcessEnv} [options.base]
 * @returns {Promise<{root: string, env: NodeJS.ProcessEnv, release: () => void}>}
 */
export async function prepareIsolatedChild({ owner, runId, profiles, prefix = 'isolated-child', clearEnv = [], productEnv = () => ({}), base = process.env }) {
  let created = await createIsolationRoot({
    owner,
    prefix,
    runId,
    profiles,
    clearEnv,
    productEnv,
    base,
  });
  return {
    root: created.root,
    env: created.env,
    release: () => {
      created.registry.releaseSync(created.id);
    },
  };
}

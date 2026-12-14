/**
 * Start an isolated run in this process (a test preload, a demo or a review script): a private per-run
 * root in the system temp folder, HOME, XDG and isolation variables inside it (inherited by every child),
 * real-profile writes refused in-process, and the root registered so it is removed after the last consumer,
 * or by the next run's sweep when this one is cancelled or killed.
 *
 * @module agent-pool/isolation/isolated-run
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { ISOLATION_ENV, assertDestination, canonicalPath, isolatedChildEnv } from './path-guard.js';
import { TestEnvironmentRegistry } from './test-env-registry.js';
import { installWriteGuard } from './write-guard.js';

/**
 * @param {object} options
 * @param {string} options.owner suite or tool name recorded in the registry
 * @param {string[]} options.profiles real-profile folders (path-guard.js)
 * @param {string} [options.prefix] name prefix of the root folder
 * @param {string[]} [options.clearEnv] inherited path variables to drop (they could point anywhere)
 * @param {(home: string, root: string) => Record<string, string>} [options.productEnv] product variables; absolute paths are checked
 * @param {NodeJS.ProcessEnv} [options.env]
 * @returns {Promise<{root: string, home: string, runId: string, id: string, registry: TestEnvironmentRegistry}>}
 */
export async function startIsolatedRun({ owner, profiles, prefix = 'isolated-run', clearEnv = [], productEnv = () => ({}), env = process.env }) {
  let root = canonicalPath(fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-${process.pid}-`)));
  let runId = env[ISOLATION_ENV.runId] || `${owner}-${process.pid}-${Date.now().toString(36)}`;
  for (let name of clearEnv) delete env[name];
  let childEnv = isolatedChildEnv({
    root,
    runId,
    base: {},
  });
  let home = /** @type {string} */ (childEnv.HOME);
  fs.mkdirSync(home, { mode: 0o700 });
  Object.assign(env, childEnv, productEnv(home, root));
  installWriteGuard({
    profiles,
    env,
  });
  for (let value of [home, ...Object.values(productEnv(home, root)).filter(item => path.isAbsolute(item))]) {
    assertDestination(value, {
      profiles,
      env,
    });
  }
  let registry = new TestEnvironmentRegistry({ profiles });
  await registry.sweep();
  let { id } = await registry.register({
    owner,
    runId,
    root,
  });
  process.on('exit', () => {
    registry.releaseSync(id);
  });
  return {
    root,
    home,
    runId,
    id,
    registry,
  };
}

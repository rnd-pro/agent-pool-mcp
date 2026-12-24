/**
 * What an operation ran and on which commit, for the operation history: enough to tell later whether a named command
 * (a test run) succeeded for a commit, without storing the command.
 *
 * @module agent-pool/operations/checkout-commit
 */
import { execFile } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

const GIT_TIMEOUT_MS = 15_000;
const run = promisify(execFile);

/**
 * The commit of a clean checkout, or null: a changed or untracked file, a changed submodule, a folder that is not the
 * top of its checkout (the same command does something else there) and an unreadable state have none.
 * @param {string} cwd
 * @returns {Promise<string|null>}
 */
export async function checkoutCommit(cwd) {
  let env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
  let git = async args => (await run('git', ['--no-optional-locks', ...args], {
    cwd,
    env,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: 16 * 1024 * 1024,
  })).stdout.trim();
  try {
    let [commit, top] = (await git(['rev-parse', 'HEAD', '--show-toplevel'])).split('\n');
    if (fs.realpathSync(top) !== fs.realpathSync(cwd)) return null;
    return await git(['status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=none']) ? null : commit;
  } catch {
    return null;
  }
}

/**
 * A hash that names a command with all its arguments. The folder of the program does not count.
 * @param {string[]} argv
 * @returns {string}
 */
export function commandHash(argv) {
  return crypto.createHash('sha256')
    .update(JSON.stringify([path.basename(argv[0]), ...argv.slice(1)]))
    .digest('hex');
}

/**
 * The newest finished run of a command on a commit.
 * @param {object[]} history operation history, oldest first
 * @param {{commit: string, argv: string[]}} wanted
 * @returns {object|null} its history entry, whatever the result was
 */
export function commandRunOn(history, { commit, argv }) {
  let hash = commandHash(argv);
  return history.findLast(entry => entry.commit === commit && entry.commandHash === hash) ?? null;
}

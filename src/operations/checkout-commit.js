/**
 * What an operation ran and on which commit, for the operation history: enough to tell later whether a named command
 * (a test run) succeeded for a commit, without storing the command.
 *
 * @module agent-pool/operations/checkout-commit
 */
import { spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';

/** For all reads of one state together: an operation waits for them, so a slow Git costs the record, not the run. */
const READ_LIMIT_MS = 3000;
const OUTPUT_LIMIT = 16 * 1024 * 1024;

/**
 * The commit of a clean checkout, or null: a changed or untracked file, a changed submodule, a folder that is not the
 * top of its checkout (the same command does something else there) and a state that cannot be read in time have none.
 * @param {string} cwd
 * @param {{signal?: AbortSignal, limitMs?: number}} [options] `signal` ends the read at once
 * @returns {Promise<string|null>}
 */
export async function checkoutCommit(cwd, { signal, limitMs = READ_LIMIT_MS } = {}) {
  let env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !name.startsWith('GIT_')));
  let child = null;
  let ended = false;
  let end;
  // Not the end of Git itself: one that hangs in a system call does not even end when it is killed.
  let limit = new Promise((resolve) => { end = () => resolve(null); });
  let timer = setTimeout(end, limitMs);
  signal?.addEventListener('abort', end, { once: true });
  let git = args => new Promise((resolve, reject) => {
    if (ended) throw new Error('The read has ended');
    // Its own process group: Git starts filters and a Git for each submodule, which must end with it.
    let started = spawn('git', ['--no-optional-locks', ...args], {
      cwd,
      env,
      detached: true,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    child = started;
    let output = '';
    started.stdout.setEncoding('utf8');
    started.stdout.on('data', (text) => {
      output += text;
      if (output.length > OUTPUT_LIMIT) end();
    });
    started.once('error', reject);
    started.once('close', (code) => {
      child = null;
      if (code === 0) resolve(output.trim());
      else reject(new Error(`Git ended with ${code}`));
    });
  });
  let read = async () => {
    try {
      let [commit, top] = (await git(['rev-parse', 'HEAD', '--show-toplevel'])).split('\n');
      if (fs.realpathSync(top) !== fs.realpathSync(cwd)) return null;
      return await git(['status', '--porcelain', '--untracked-files=normal', '--ignore-submodules=none']) ? null : commit;
    } catch {
      return null;
    }
  };
  try {
    return signal?.aborted ? null : await Promise.race([read(), limit]);
  } finally {
    ended = true;
    clearTimeout(timer);
    signal?.removeEventListener('abort', end);
    if (child?.pid) {
      // A Git that ended can still have a child that holds its output, so its group is not empty.
      try {
        process.kill(-child.pid, 'SIGKILL');
      } catch { /* the group has ended */ }
      child.stdout.destroy();
      child.unref();
    }
  }
}

/**
 * A hash that names a command with all its arguments, as the caller wrote it: a program with a folder is another command
 * than the bare name, because any folder can hold a program of that name.
 * @param {string[]} argv
 * @returns {string}
 */
export function commandHash(argv) {
  return crypto.createHash('sha256').update(JSON.stringify(argv)).digest('hex');
}

/**
 * The newest finished run of a command that says something about a commit: any run that began and ended on it clean, and
 * one that began on it and did not succeed, whatever it left behind. Only an entry with this `commit` proves a success.
 * @param {object[]} history operation history, oldest first
 * @param {{commit: string, argv: string[]}} wanted
 * @returns {object|null} its history entry, whatever the result was
 */
export function commandRunOn(history, { commit, argv }) {
  let hash = commandHash(argv);
  return history.findLast(entry => entry.commandHash === hash && (entry.commit === commit
    || (entry.startCommit === commit && entry.exitReason !== 'success'))) ?? null;
}

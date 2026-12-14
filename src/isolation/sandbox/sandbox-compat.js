/**
 * Launches a Sandbox run refuses before anything starts, because they cannot work inside an OS sandbox or
 * would switch off a program's own safeguards:
 *
 * - `nested-sandbox`: the command starts a sandbox itself (`sandbox-exec`); an OS sandbox cannot be applied
 *   inside another one, so it would fail anyway;
 * - `browser-own-sandbox`: Chrome or Chromium keeps its own sandbox, which cannot start inside this one; a
 *   browser runs under the browser profile with an isolated user-data-dir instead (browser-launch.js);
 * - `inner-safeguard-disabled`: a flag that turns off a program's own sandbox or permission checks
 *   (`--no-sandbox`, `--dangerously-skip-permissions`, `--dangerously-bypass-approvals-and-sandbox`, a
 *   `danger-full-access` sandbox mode). Each CLI keeps its own safeguards.
 *
 * Commands a script starts later are outside this check; inside the sandbox a nested sandbox fails closed.
 *
 * @module agent-pool/isolation/sandbox/sandbox-compat
 */
import path from 'node:path';

const BROWSER_NAMES = /^(chrome|chromium|google chrome|google chrome for testing|chrome-headless-shell|headless_shell)$/i;

export const SAFEGUARD_FLAGS = Object.freeze([
  '--no-sandbox',
  '--disable-setuid-sandbox',
  '--dangerously-skip-permissions',
  '--dangerously-bypass-approvals-and-sandbox',
  '--yolo',
]);

const SANDBOX_MODE_FLAGS = new Set([
  '--sandbox',
  '-s',
]);

/**
 * @param {string} program
 * @returns {boolean}
 */
export function isBrowserProgram(program) {
  return BROWSER_NAMES.test(path.basename(program)) || /\.app\/Contents\/MacOS\/(Google Chrome|Chromium)/.test(program);
}

/**
 * @param {string[]} argv
 * @returns {string|null} the flag that disables a safeguard
 */
export function disabledSafeguard(argv) {
  for (let [index, arg] of argv.entries()) {
    let [flag, inline] = arg.split('=', 2);
    if (SAFEGUARD_FLAGS.includes(flag)) return flag;
    if (SANDBOX_MODE_FLAGS.has(flag) && (inline ?? argv[index + 1]) === 'danger-full-access') return `${flag} danger-full-access`;
    if (arg === '-c' && /^sandbox_mode\s*=\s*"?danger-full-access/.test(argv[index + 1] ?? '')) return '-c sandbox_mode=danger-full-access';
  }
  return null;
}

/**
 * @param {string[]} argv the command the run would start
 * @returns {{reason: string, detail: string}|null}
 */
export function sandboxLaunchConflict(argv) {
  if (argv.some(arg => path.basename(arg) === 'sandbox-exec')) {
    return {
      reason: 'nested-sandbox',
      detail: 'The command starts an OS sandbox itself; a sandbox cannot be applied inside the run sandbox.',
    };
  }
  if (argv.some(arg => isBrowserProgram(arg))) {
    return {
      reason: 'browser-own-sandbox',
      detail: 'Chrome keeps its own sandbox, which cannot start inside the run sandbox. Run it under the browser profile with an isolated user-data-dir.',
    };
  }
  let flag = disabledSafeguard(argv);
  if (flag) {
    return {
      reason: 'inner-safeguard-disabled',
      detail: `The command turns off the program's own safeguards (${flag}); a Sandbox run keeps them.`,
    };
  }
  return null;
}

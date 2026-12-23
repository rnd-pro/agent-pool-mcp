/**
 * SSH utilities — shell escaping and remote command building.
 *
 * @module agent-pool/runner/ssh
 */

import { execFile } from 'node:child_process';

/**
 * Escape a string for safe use in a remote shell command.
 * Wraps in single quotes, escaping any embedded single quotes.
 *
 * @param {string} arg - Argument to escape
 * @returns {string} Shell-safe argument
 */
export function escapeShellArg(arg) {
  // Replace single quotes: ' → '\''
  // Then wrap entire string in single quotes
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

/**
 * Build spawn arguments for SSH remote execution.
 * Uses `echo REMOTE_PID:$$` to capture remote PID for cleanup.
 *
 * @param {object} runner - Runner config
 * @param {string} runner.host - SSH host
 * @param {string} [runner.cwd] - Remote working directory
 * @param {string[]} cliArgs - CLI arguments
 * @param {string} localCwd - Local cwd (fallback for remote)
 * @param {string} [provider] - CLI provider binary
 * @param {{unset: readonly string[], set: Record<string, string>}|null} [remoteEnv] - Changes to the remote environment
 * @returns {{command: string, args: string[]}}
 */
export function buildSshSpawn(runner, cliArgs, localCwd, provider = 'agy', remoteEnv = null) {
  const remoteCwd = runner.cwd ?? localCwd;

  // Build safe remote command with PID echo
  const safeArgs = cliArgs.map(escapeShellArg).join(' ');
  // The empty echo ends a line a login script left open. `exec env` keeps the echoed PID: env replaces itself
  // with the provider.
  const envPrefix = remoteEnv ? `env ${[
    ...remoteEnv.unset.flatMap(name => ['-u', name]),
    ...Object.entries(remoteEnv.set).map(([name, value]) => `${name}=${value}`),
  ].map(escapeShellArg).join(' ')} ` : '';
  const remoteCmd = `cd ${escapeShellArg(remoteCwd)} && echo && echo "REMOTE_PID:$$" && exec ${envPrefix}${escapeShellArg(provider)} ${safeArgs}`;

  return {
    command: 'ssh',
    args: [runner.host, remoteCmd],
  };
}

/**
 * Parse a REMOTE_PID line. 0 and 1 are no PIDs to signal: `kill -1` reaches every process of the user.
 *
 * @param {string} line - One complete stdout line
 * @returns {number|null} Remote PID or null
 */
export function parseRemotePid(line) {
  const match = line.match(/^REMOTE_PID:([1-9]\d{0,9})$/);
  const pid = match ? Number(match[1]) : null;
  return isRemotePid(pid) ? pid : null;
}

function isRemotePid(pid) {
  return Number.isSafeInteger(pid) && pid > 1;
}

/**
 * Finds the PID that buildSshSpawn echoes before the provider starts. Only complete lines count, the first valid
 * one wins, and the search ends at the first JSON event, so the provider's output cannot name another process.
 *
 * @returns {{feed: (chunk: string|Buffer) => void, readonly pid: number|null}}
 */
export function createRemotePidReader() {
  let pid = null;
  let isDone = false;
  let rest = '';
  return {
    feed(chunk) {
      if (isDone) return;
      const lines = (rest + chunk.toString()).split('\n');
      rest = lines.pop();
      for (const line of lines.map(item => item.replace(/\r$/, ''))) {
        pid = parseRemotePid(line);
        isDone = pid !== null || line.startsWith('{');
        if (isDone) return;
      }
    },
    get pid() {
      return pid;
    },
  };
}

/**
 * The remote command that stops a process and succeeds only once it is gone. The process is signalled with its
 * group only when it leads that group: this depends on the ssh server, so the host itself checks it.
 *
 * @param {number} remotePid
 * @returns {string}
 */
export function remoteStopCommand(remotePid) {
  if (!isRemotePid(remotePid)) throw new Error('Invalid remote PID.');
  return `sh -c ${escapeShellArg([
    `kill -0 ${remotePid} 2>/dev/null || exit 0`,
    `if [ "$(ps -o pgid= -p ${remotePid} 2>/dev/null | tr -d " ")" = "${remotePid}" ]; then kill -TERM -${remotePid}; else kill -TERM ${remotePid}; fi`,
    'for i in 1 2 3; do sleep 1; kill -0 ' + remotePid + ' 2>/dev/null || exit 0; done',
    'exit 1',
  ].join('; '))}`;
}

/**
 * Stop a remote process via SSH.
 *
 * @param {string} host - SSH host
 * @param {number} remotePid - Remote PID to stop
 * @returns {Promise<boolean>} Whether the host confirmed that the process ended
 */
export function killRemoteProcess(host, remotePid) {
  return new Promise((resolve) => {
    execFile('ssh', [host, remoteStopCommand(remotePid)], {
      timeout: 15_000,
    }, error => resolve(!error));
  });
}

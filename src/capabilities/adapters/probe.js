/**
 * Local probes for availability checks: binary lookup and short status commands. Probes never generate,
 * synthesize or send anything to a paid service.
 *
 * @module agent-pool/capabilities/adapters/probe
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * @param {string} name a command name or an absolute path
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string|null} the executable's path
 */
export function findBinary(name, env = process.env) {
  let executable = (file) => {
    try {
      fs.accessSync(file, fs.constants.X_OK);
      return fs.statSync(file).isFile();
    } catch {
      return false;
    }
  };
  if (path.isAbsolute(name)) return executable(name) ? name : null;
  for (let dir of String(env.PATH ?? '').split(path.delimiter).filter(Boolean)) {
    let candidate = path.join(dir, name);
    if (executable(candidate)) return candidate;
  }
  return null;
}

/**
 * @param {string} binary
 * @param {string[]} args
 * @param {{timeoutMs?: number}} [options]
 * @returns {Promise<{code: number|null, output: string}>}
 */
export function runProbe(binary, args, { timeoutMs = 10_000 } = {}) {
  return new Promise((resolve) => {
    execFile(binary, args, {
      timeout: timeoutMs,
      encoding: 'utf8',
    }, (error, stdout, stderr) => {
      resolve({
        code: error ? (typeof error.code === 'number' ? error.code : null) : 0,
        output: `${stdout ?? ''}\n${stderr ?? ''}`,
      });
    });
  });
}

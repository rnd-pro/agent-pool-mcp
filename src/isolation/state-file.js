/**
 * Read a JSON state file (a ledger, a history, a group rotation) without ever taking a damaged file for an
 * empty one. A missing file is the empty state; a file that cannot be read, is not valid JSON or has the
 * wrong shape throws a CorruptStateError, so the caller stops before it writes a fresh state over it. The
 * damaged file stays where it is, unchanged, for review or repair; this module never writes.
 *
 * Product-neutral: Node.js built-ins only.
 *
 * @module agent-pool/isolation/state-file
 */
import fs from 'node:fs';

export class CorruptStateError extends Error {
  /**
   * @param {string} file
   * @param {string} label what the file holds, for the message
   * @param {string} problem
   */
  constructor(file, label, problem) {
    super(`The ${label} file ${file} is not valid (${problem}). It was left unchanged and nothing was written over it; repair or move it, then retry.`);
    this.name = 'CorruptStateError';
    this.code = 'corrupt-state';
    this.path = file;
  }
}

/**
 * @template T
 * @param {string} file
 * @param {object} options
 * @param {() => T} options.empty the state of a missing file
 * @param {(data: any) => boolean} [options.valid] shape check of a parsed file
 * @param {string} [options.label]
 * @returns {T}
 */
export function readStateJson(file, { empty, valid = data => Boolean(data) && typeof data === 'object', label = 'state' }) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return empty();
    throw new CorruptStateError(file, label, `unreadable: ${error.code ?? error.message}`);
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch {
    throw new CorruptStateError(file, label, 'not JSON');
  }
  if (!valid(data)) throw new CorruptStateError(file, label, 'unexpected shape');
  return data;
}

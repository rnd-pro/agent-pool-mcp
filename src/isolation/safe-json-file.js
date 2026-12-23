/**
 * Safe writes for a JSON settings file, product-neutral (Node.js built-ins only):
 * - the caller's schema check runs before any write; an invalid value is refused;
 * - a file that does not parse is never replaced silently: reads throw, writes need `replaceInvalid`;
 * - every write is an atomic replace (temp file in the same folder, fsync, rename, folder fsync) under a
 *   lock, with an optional revision check (sha256 of the current bytes) against concurrent edits;
 * - the previous bytes are kept as a versioned backup (folder 0700, files 0600, newest `keep` retained);
 * - a history line per change records times, revisions, reason and the changed key paths, never values;
 * - rollback is two steps: a preview (validity, redacted changes, a confirmation token bound to the
 *   current revision) and a confirmed rollback, which is itself a backed-up write.
 *
 * @module agent-pool/isolation/safe-json-file
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const SECRET_KEY = /(secret|token|password|passphrase|api[-_]?key|credential|auth|cookie|private)/i;
const BACKUP_ID = /^[A-Za-z0-9._-]+\.bak$/;
const HISTORY_FILE = 'history.jsonl';
const UNREADABLE_LOCK_MS = 1000;

export class SafeFileError extends Error {
  /**
   * @param {'schema'|'invalid-file'|'conflict'|'unknown-backup'|'lock-timeout'} code
   * @param {string} message
   * @param {Record<string, any>} [details]
   */
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'SafeFileError';
    this.code = code;
    this.details = details;
  }
}

/**
 * @param {Buffer|string} bytes
 * @returns {string}
 */
export function revisionOf(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

/**
 * Minimal exclusive lock (O_EXCL file with the holder PID); a lock of a dead holder, or one
 * that stays unreadable, is broken. Callers with their own lock helper pass it as `withLock` instead.
 * @template T
 * @param {string} lockPath
 * @param {() => T} fn
 * @param {number} [timeoutMs]
 * @returns {T}
 */
export function withExclusiveLock(lockPath, fn, timeoutMs = 5000) {
  let deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      let fd = fs.openSync(lockPath, 'wx', 0o600);
      fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
      fs.closeSync(fd);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let holder = null;
      let writtenAt = fs.statSync(lockPath, { throwIfNoEntry: false })?.mtimeMs ?? Infinity;
      try {
        holder = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      } catch {
        // being written or released
      }
      if (holder ? !pidAlive(holder.pid) : Date.now() - writtenAt > UNREADABLE_LOCK_MS) fs.rmSync(lockPath, { force: true });
      if (Date.now() > deadline) throw new SafeFileError('lock-timeout', `Timed out waiting for ${lockPath}.`);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lockPath, { force: true });
  }
}

/**
 * @param {unknown} pid
 * @returns {boolean}
 */
function pidAlive(pid) {
  if (!Number.isInteger(pid)) return false;
  try {
    process.kill(/** @type {number} */ (pid), 0);
    return true;
  } catch (error) {
    return error.code === 'EPERM';
  }
}

/**
 * Key paths whose values differ between two JSON values (objects are walked, arrays compared whole).
 * @param {unknown} before
 * @param {unknown} after
 * @param {string} [prefix]
 * @returns {{path: string, change: 'added'|'removed'|'changed'}[]}
 */
export function changedPaths(before, after, prefix = '') {
  let isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  if (isObject(before) && isObject(after)) {
    let keys = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
    return keys.flatMap((key) => {
      let keyPath = prefix ? `${prefix}.${key}` : key;
      if (!(key in before)) return [{ path: keyPath, change: /** @type {const} */ ('added') }];
      if (!(key in after)) return [{ path: keyPath, change: /** @type {const} */ ('removed') }];
      return changedPaths(before[key], after[key], keyPath);
    });
  }
  if (JSON.stringify(before) === JSON.stringify(after)) return [];
  return [{ path: prefix || '(root)', change: 'changed' }];
}

/**
 * A short, redacted rendering of a value for previews: secret-like keys and long values are hidden.
 * @param {string} keyPath
 * @param {unknown} value
 * @returns {string}
 */
export function redactedValue(keyPath, value) {
  if (value === undefined) return '(none)';
  if (SECRET_KEY.test(keyPath)) return '(redacted)';
  if (value !== null && typeof value === 'object') return Array.isArray(value) ? `(list of ${value.length})` : '(object)';
  let text = JSON.stringify(value);
  return text.length > 80 ? '(long value)' : text;
}

/**
 * @param {unknown} root
 * @param {string} keyPath
 * @returns {unknown}
 */
function valueAt(root, keyPath) {
  if (keyPath === '(root)') return root;
  return keyPath.split('.').reduce((value, key) => (value && typeof value === 'object' ? value[key] : undefined), root);
}

/**
 * @param {object} options
 * @param {string} options.file the JSON file
 * @param {(value: unknown) => string[]} [options.validate] schema errors (empty when valid)
 * @param {(target: string) => void} [options.guard] throws when the destination is not allowed (path-guard)
 * @param {<T>(lockPath: string, fn: () => T) => T} [options.withLock]
 * @param {string} [options.backupDir] defaults to `.<name>.backups` beside the file
 * @param {number} [options.keep=10] backups retained
 * @param {number} [options.historyLimit=200] history lines retained
 * @param {number} [options.mode=0o600] mode of the file, backups and history
 */
export function createSafeJsonFile({
  file,
  validate = () => [],
  guard = () => {},
  withLock = withExclusiveLock,
  backupDir = path.join(path.dirname(file), `.${path.basename(file)}.backups`),
  keep = 10,
  historyLimit = 200,
  mode = 0o600,
}) {
  let lockPath = `${file}.lock`;

  let readRaw = () => {
    let bytes;
    try {
      bytes = fs.readFileSync(file);
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
    let value;
    let parseError = null;
    try {
      value = JSON.parse(bytes.toString('utf8'));
    } catch (error) {
      parseError = error.message;
    }
    return {
      bytes,
      value,
      parseError,
      revision: revisionOf(bytes),
    };
  };

  let backupPath = (id) => {
    if (!BACKUP_ID.test(id)) throw new SafeFileError('unknown-backup', `Backup id ${id} is not valid.`);
    let target = path.join(backupDir, id);
    if (!fs.existsSync(target)) throw new SafeFileError('unknown-backup', `No backup ${id}.`);
    return target;
  };

  let listBackups = () => {
    let names;
    try {
      names = fs.readdirSync(backupDir).filter(name => BACKUP_ID.test(name));
    } catch {
      return [];
    }
    return names.sort().reverse().map((id) => {
      let stat = fs.statSync(path.join(backupDir, id));
      return {
        id,
        size: stat.size,
        createdAt: stat.mtimeMs,
        revision: id.split('.').at(-2) ?? null,
      };
    });
  };

  let appendHistory = (entry) => {
    let historyPath = path.join(backupDir, HISTORY_FILE);
    fs.appendFileSync(historyPath, `${JSON.stringify(entry)}\n`, { mode });
    let lines = fs.readFileSync(historyPath, 'utf8').split('\n').filter(Boolean);
    if (lines.length > historyLimit) fs.writeFileSync(historyPath, `${lines.slice(-historyLimit).join('\n')}\n`, { mode });
  };

  let backup = (current) => {
    fs.mkdirSync(backupDir, {
      recursive: true,
      mode: 0o700,
    });
    fs.chmodSync(backupDir, 0o700);
    let stamp = new Date().toISOString().replace(/[:.]/g, '-');
    let id = `${path.basename(file)}.${stamp}.${crypto.randomBytes(3).toString('hex')}.${current.revision.slice(0, 16)}.bak`;
    fs.writeFileSync(path.join(backupDir, id), current.bytes, {
      mode,
      flag: 'wx',
    });
    for (let old of listBackups().slice(keep)) fs.rmSync(path.join(backupDir, old.id), { force: true });
    return id;
  };

  let replace = (bytes) => {
    let tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`);
    let fd = fs.openSync(tmp, 'wx', mode);
    try {
      fs.writeSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    try {
      fs.renameSync(tmp, file);
    } catch (error) {
      fs.rmSync(tmp, { force: true });
      throw error;
    }
    let dirFd = fs.openSync(path.dirname(file), 'r');
    try {
      fs.fsyncSync(dirFd);
    } catch {
      // folder fsync is best-effort on some filesystems
    } finally {
      fs.closeSync(dirFd);
    }
  };

  let schemaCheck = (value) => {
    let errors = validate(value);
    if (errors.length) throw new SafeFileError('schema', `Refused to write ${file}: ${errors.join('; ')}`, { errors });
  };

  /**
   * Write under the lock; the caller already holds it.
   * @param {unknown} value
   * @param {{expectedRevision?: string|null, reason?: string, replaceInvalid?: boolean, action?: string}} options
   */
  let writeLocked = (value, { expectedRevision, reason = 'write', replaceInvalid = false, action = 'write' }) => {
    let current = readRaw();
    let currentRevision = current?.revision ?? null;
    if (expectedRevision !== undefined && expectedRevision !== currentRevision) {
      throw new SafeFileError('conflict', `${file} changed since revision ${String(expectedRevision).slice(0, 12)}.`, { currentRevision });
    }
    if (current?.parseError && !replaceInvalid) {
      throw new SafeFileError('invalid-file', `${file} does not parse (${current.parseError}); it is kept as is.`);
    }
    let bytes = `${JSON.stringify(value, null, 2)}\n`;
    if (current && !current.parseError && current.bytes.toString('utf8') === bytes) {
      return {
        revision: currentRevision,
        backupId: null,
        unchanged: true,
      };
    }
    let backupId = current ? backup(current) : null;
    replace(bytes);
    let revision = revisionOf(bytes);
    fs.mkdirSync(backupDir, {
      recursive: true,
      mode: 0o700,
    });
    appendHistory({
      at: new Date().toISOString(),
      action,
      reason,
      pid: process.pid,
      from: currentRevision,
      to: revision,
      backupId,
      changed: current?.parseError ? [{ path: '(root)', change: 'changed' }] : changedPaths(current?.value, value),
    });
    return {
      revision,
      backupId,
    };
  };

  return {
    file,
    backupDir,

    /**
     * @returns {{exists: boolean, value: any, revision: string|null}}
     */
    read() {
      let current = readRaw();
      if (!current) {
        return {
          exists: false,
          value: undefined,
          revision: null,
        };
      }
      if (current.parseError) throw new SafeFileError('invalid-file', `${file} does not parse (${current.parseError}).`, { revision: current.revision });
      return {
        exists: true,
        value: current.value,
        revision: current.revision,
      };
    },

    /**
     * @param {unknown} value
     * @param {{expectedRevision?: string|null, reason?: string, replaceInvalid?: boolean}} [options]
     * @returns {{revision: string, backupId: string|null}}
     */
    write(value, options = {}) {
      schemaCheck(value);
      guard(file);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      return withLock(lockPath, () => writeLocked(value, options));
    },

    /**
     * Read, mutate and write in one locked step; the mutation result is returned.
     * @template T
     * @param {(value: any) => T} mutate receives the current value (or `fallback()` when the file is missing)
     * @param {{reason?: string, fallback?: () => any}} [options]
     * @returns {T}
     */
    update(mutate, { reason = 'update', fallback = () => ({}) } = {}) {
      guard(file);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      return withLock(lockPath, () => {
        let current = readRaw();
        if (current?.parseError) throw new SafeFileError('invalid-file', `${file} does not parse (${current.parseError}); it is kept as is.`);
        let value = current ? current.value : fallback();
        let unchanged = current ? JSON.stringify(current.value) : null;
        let result = mutate(value);
        // A mutation that changes nothing (a refused stale edit, for example) writes nothing and adds no backup.
        if (unchanged !== null && JSON.stringify(value) === unchanged) return result;
        schemaCheck(value);
        writeLocked(value, {
          expectedRevision: current?.revision ?? null,
          reason,
        });
        return result;
      });
    },

    listBackups,

    /** @returns {object[]} oldest first */
    history() {
      try {
        return fs.readFileSync(path.join(backupDir, HISTORY_FILE), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
      } catch {
        return [];
      }
    },

    /**
     * What a rollback to `backupId` would change, without values of secret-like keys.
     * @param {string} backupId
     */
    previewRollback(backupId) {
      let bytes = fs.readFileSync(backupPath(backupId));
      let current = readRaw();
      let backupValue;
      let errors = [];
      try {
        backupValue = JSON.parse(bytes.toString('utf8'));
        errors = validate(backupValue);
      } catch (error) {
        errors = [`backup does not parse: ${error.message}`];
      }
      let currentValue = current && !current.parseError ? current.value : undefined;
      let keysOf = value => (value !== null && typeof value === 'object' && !Array.isArray(value) ? Object.keys(value).sort() : null);
      let changes = errors.length ? [] : changedPaths(currentValue, backupValue).map(item => ({
        ...item,
        secret: SECRET_KEY.test(item.path),
        current: redactedValue(item.path, valueAt(currentValue, item.path)),
        restored: redactedValue(item.path, valueAt(backupValue, item.path)),
        currentKeys: keysOf(valueAt(currentValue, item.path)),
        restoredKeys: keysOf(valueAt(backupValue, item.path)),
      }));
      let currentRevision = current?.revision ?? null;
      return {
        backupId,
        currentRevision,
        backupRevision: revisionOf(bytes),
        valid: errors.length === 0,
        errors,
        changes,
        confirmToken: revisionOf(`${backupId}:${currentRevision}`),
      };
    },

    /**
     * Restore a backup after a preview: the token must match the preview of the current revision, so a
     * stale preview or a concurrent edit is refused. The replaced content is backed up first.
     * @param {string} backupId
     * @param {{confirmToken: string, reason?: string}} options
     * @returns {{revision: string, backupId: string|null, restored: string}}
     */
    rollback(backupId, { confirmToken, reason = 'rollback' }) {
      let source = backupPath(backupId);
      guard(file);
      return withLock(lockPath, () => {
        let current = readRaw();
        let currentRevision = current?.revision ?? null;
        if (confirmToken !== revisionOf(`${backupId}:${currentRevision}`)) {
          throw new SafeFileError('conflict', 'The rollback preview is stale or unconfirmed; preview again.', { currentRevision });
        }
        let value = JSON.parse(fs.readFileSync(source, 'utf8'));
        schemaCheck(value);
        let result = writeLocked(value, {
          expectedRevision: currentRevision,
          reason,
          replaceInvalid: true,
          action: 'rollback',
        });
        return {
          ...result,
          restored: backupId,
        };
      });
    },
  };
}

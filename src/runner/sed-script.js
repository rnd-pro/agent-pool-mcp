/**
 * Read-only check of sed invocations for the run guard: in-place edits, script files and any script that writes a
 * file or runs a program (the `w`, `W` and `e` commands and the `w` and `e` flags of `s`) are refused. Scripts are
 * scanned command by command, skipping addresses, the text of `a`, `i` and `c`, labels and file names, so a letter
 * inside a regular expression does not count.
 *
 * @module agent-pool/runner/sed-script
 */

const SED_SHORT_OPTIONS = /^-[nErsuze]+$/;
const SED_LONG_OPTIONS = new Set([
  '--quiet',
  '--silent',
  '--regexp-extended',
  '--separate',
  '--null-data',
  '--zero-terminated',
  '--posix',
  '--unbuffered',
  '--debug',
  '--expression',
]);
const SED_WRITE_COMMANDS = new Set(['w', 'W', 'e']);

/**
 * @typedef {{script: string, index: number}} Cursor
 */

/**
 * @param {Cursor} cursor
 * @returns {void}
 */
function skipLine(cursor) {
  let end = cursor.script.indexOf('\n', cursor.index);
  cursor.index = end === -1 ? cursor.script.length : end;
}

/**
 * @param {Cursor} cursor
 * @param {string} delimiter
 * @returns {boolean} the delimiter closes the text that follows
 */
function skipDelimited(cursor, delimiter) {
  while (cursor.index < cursor.script.length) {
    let char = cursor.script[cursor.index++];
    if (char === '\\') {
      cursor.index++;
      continue;
    }
    if (char === delimiter) return true;
  }
  return false;
}

/**
 * @param {Cursor} cursor
 * @returns {boolean} false when a regular expression address is not closed
 */
function skipAddress(cursor) {
  let char = cursor.script[cursor.index];
  if (char === '/' || char === '\\') {
    let delimiter = '/';
    if (char === '\\') {
      cursor.index++;
      delimiter = cursor.script[cursor.index];
    }
    cursor.index++;
    if (!skipDelimited(cursor, delimiter)) return false;
    while (cursor.script[cursor.index] === 'I' || cursor.script[cursor.index] === 'M') cursor.index++;
    return true;
  }
  if (/[\d$+~]/.test(char ?? '')) {
    cursor.index++;
    while (/[\d~]/.test(cursor.script[cursor.index] ?? '')) cursor.index++;
  }
  return true;
}

/**
 * @param {Cursor} cursor
 * @returns {boolean} false when an address is malformed
 */
function skipAddresses(cursor) {
  if (!skipAddress(cursor)) return false;
  if (cursor.script[cursor.index] !== ',') return true;
  cursor.index++;
  while (cursor.script[cursor.index] === ' ') cursor.index++;
  return skipAddress(cursor);
}

/**
 * The `s` command: the pattern and the replacement; the flags that follow are read as commands by the caller, so
 * an `e` or `w` flag is refused there.
 *
 * @param {Cursor} cursor
 * @returns {boolean} false when the command is not closed
 */
function skipSubstitution(cursor) {
  let delimiter = cursor.script[cursor.index++];
  if (delimiter === undefined || !skipDelimited(cursor, delimiter) || !skipDelimited(cursor, delimiter)) return false;
  while (/[gpiIMm0-9]/.test(cursor.script[cursor.index] ?? '')) cursor.index++;
  return true;
}

/**
 * @param {Cursor} cursor
 * @returns {boolean} false when the command is not closed
 */
function skipTransliteration(cursor) {
  let delimiter = cursor.script[cursor.index++];
  return delimiter !== undefined && skipDelimited(cursor, delimiter) && skipDelimited(cursor, delimiter);
}

/**
 * @param {Cursor} cursor
 * @returns {boolean}
 */
function skipToLineEnd(cursor) {
  skipLine(cursor);
  return true;
}

/**
 * @param {Cursor} cursor
 * @returns {boolean}
 */
function skipLabel(cursor) {
  while (cursor.index < cursor.script.length && !/[\n;}]/.test(cursor.script[cursor.index])) cursor.index++;
  return true;
}

const COMMAND_SKIPS = new Map([
  ['s', skipSubstitution],
  ['y', skipTransliteration],
  ['a', skipToLineEnd],
  ['i', skipToLineEnd],
  ['c', skipToLineEnd],
  ['r', skipToLineEnd],
  ['R', skipToLineEnd],
  [':', skipLabel],
  ['b', skipLabel],
  ['t', skipLabel],
  ['T', skipLabel],
]);

/**
 * @param {string} script one sed script
 * @returns {boolean} the script writes a file or runs a program
 */
function sedScriptWrites(script) {
  let cursor = { script, index: 0 };
  while (cursor.index < script.length) {
    let char = script[cursor.index];
    if (/[\s;{}]/.test(char)) {
      cursor.index++;
      continue;
    }
    if (char === '#') {
      skipLine(cursor);
      continue;
    }
    if (!skipAddresses(cursor)) return true;
    while (/[\s!]/.test(script[cursor.index] ?? '')) cursor.index++;
    let command = script[cursor.index++];
    if (command === undefined) return false;
    if (SED_WRITE_COMMANDS.has(command)) return true;
    let skip = COMMAND_SKIPS.get(command);
    if (skip && !skip(cursor)) return true;
  }
  return false;
}

/**
 * @param {string[]} args the words after `sed`
 * @returns {boolean} the invocation edits nothing in place, reads no script file, and its scripts write nothing
 */
export function sedReadOnly(args) {
  let scripts = [];
  let operands = [];
  for (let index = 0; index < args.length; index++) {
    let arg = args[index];
    if (arg.startsWith('--')) {
      let equals = arg.indexOf('=');
      let name = equals === -1 ? arg : arg.slice(0, equals);
      if (!SED_LONG_OPTIONS.has(name)) return false;
      if (name === '--expression') scripts.push(equals === -1 ? args[++index] : arg.slice(equals + 1));
      continue;
    }
    if (arg.startsWith('-') && arg.length > 1) {
      if (!SED_SHORT_OPTIONS.test(arg)) return false;
      let at = arg.indexOf('e');
      if (at !== -1) {
        let attached = arg.slice(at + 1);
        scripts.push(attached === '' ? args[++index] : attached);
      }
      continue;
    }
    operands.push(arg);
  }
  if (scripts.some(script => script === undefined)) return false;
  if (!scripts.length) {
    if (!operands.length) return true;
    scripts.push(operands.shift());
  }
  return scripts.every(script => !sedScriptWrites(script));
}

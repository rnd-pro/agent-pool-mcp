/**
 * Splits a shell command into its chained or piped parts, each with its words unquoted, following POSIX quoting,
 * backslash escapes and comments. A redirection survives only as a harmless form: input from a file, a file
 * descriptor duplication, or output to /dev/null. Substitutions, subshells, process substitutions, heredocs and
 * other writes return null.
 *
 * @module agent-pool/runner/shell-parts
 */

const DOUBLE_QUOTE_ESCAPES = new Set(['$', '`', '"', '\\', '\n']);
const BLANKS = new Set([' ', '\t', '\r']);
const OPERATOR_CHARS = new Set([';', '|', '&']);
const DOUBLE_OPERATORS = ['&&', '||'];
const UNSAFE_CHARS = new Set(['`', '(', ')']);
const NULL_DEVICE = '/dev/null';
const BRACE_LIST = /,|\.\./;
const GLOB_CHARS = new Set(['*', '?', '[']);

/**
 * @typedef {object} ShellPart
 * @property {string[]} words the part's words, quotes and escapes removed
 * @property {string} separator the operator before the part: `&&`, `||`, `|`, `;`, `&`, a newline, or `''` for the first part
 * @property {boolean} expands a parameter expansion (`$name`, `${...}`) is read outside single quotes: its value is unknown here
 * @property {boolean} globs a pattern (`*`, `?`, `[`) is read unquoted: the shell expands it into a number of words
 */

/**
 * @typedef {object} ScanState
 * @property {ShellPart[]} parts
 * @property {string[]} words the words of the part being read
 * @property {string|null} word the word being read, null between words
 * @property {string} separator the operator before the part being read
 * @property {string|null} redirect the redirection operator waiting for its target word
 * @property {boolean} expands a parameter expansion was read in the part being read
 * @property {boolean} globs an unquoted pattern character was read in the part being read
 * @property {boolean} quoted the word being read holds a quoted or escaped character
 * @property {boolean} refused a redirection that writes was read
 */

/**
 * @param {string} text
 * @param {number} start the index after the opening double quote
 * @returns {{value: string, end: number, expands: boolean}|null} null when the string substitutes a command or is not closed
 */
function readDoubleQuoted(text, start) {
  let value = '';
  let expands = false;
  let index = start;
  while (index < text.length) {
    let char = text[index];
    if (char === '"') return { value, end: index + 1, expands };
    if (char === '\\' && DOUBLE_QUOTE_ESCAPES.has(text[index + 1])) {
      if (text[index + 1] !== '\n') value += text[index + 1];
      index += 2;
      continue;
    }
    if (char === '`' || (char === '$' && text[index + 1] === '(')) return null;
    if (char === '$') expands = true;
    value += char;
    index++;
  }
  return null;
}

/**
 * @param {string} text
 * @param {number} index the position of `{`
 * @returns {boolean} the braces list alternatives (`{-o,out}`) or a range (`{a..b}`) that the shell expands
 */
function braceExpands(text, index) {
  let depth = 0;
  for (let cursor = index; cursor < text.length; cursor++) {
    let char = text[cursor];
    if (char === '\\') {
      cursor++;
    } else if (char === '\'' || char === '"') {
      let close = text.indexOf(char, cursor + 1);
      if (close === -1) return true;
      cursor = close;
    } else if (char === '{') {
      depth++;
    } else if (char === '}' && --depth === 0) {
      return BRACE_LIST.test(text.slice(index + 1, cursor));
    }
  }
  return false;
}

/**
 * @param {string} text
 * @param {number} index the position of `<` or `>`
 * @returns {string|null} the redirection operator, or null for a heredoc, a read-write open or a process substitution
 */
function redirectOperator(text, index) {
  let next = text.slice(index, index + 2);
  if (text[index] === '<') {
    if (next === '<&') return '<&';
    return ['<', '>', '('].includes(text[index + 1]) ? null : '<';
  }
  if (next === '>>' || next === '>&' || next === '>|') return next;
  return text[index + 1] === '(' ? null : '>';
}

/**
 * @param {string} operator
 * @param {string} target the word after the operator
 * @returns {boolean} the redirection writes nowhere, or only duplicates a descriptor
 */
function redirectAllowed(operator, target) {
  if (operator === '<') return true;
  if (operator === '<&' || operator === '>&') return /^\d+$/.test(target);
  return (operator === '>' || operator === '>>') && target === NULL_DEVICE;
}

/**
 * @param {ScanState} state
 * @param {string} value
 * @returns {void}
 */
function append(state, value) {
  state.word = (state.word ?? '') + value;
}

/**
 * @param {ScanState} state
 * @returns {void}
 */
function endWord(state) {
  if (state.word === null) return;
  if (state.redirect) {
    if (!redirectAllowed(state.redirect, state.word)) state.refused = true;
    state.redirect = null;
  } else {
    state.words.push(state.word);
  }
  state.word = null;
  state.quoted = false;
}

/**
 * @param {ScanState} state
 * @param {string} next the operator that starts the following part
 * @returns {void}
 */
function endPart(state, next) {
  endWord(state);
  if (state.redirect) state.refused = true;
  state.parts.push({ words: state.words, separator: state.separator, expands: state.expands, globs: state.globs });
  state.words = [];
  state.separator = next;
  state.expands = false;
  state.globs = false;
}

/**
 * @param {{text: string, index: number}} cursor
 * @param {ScanState} state
 * @returns {boolean} false when the command must be refused
 */
function scanRedirect(cursor, state) {
  let operator = redirectOperator(cursor.text, cursor.index);
  if (!operator || state.redirect) return false;
  if (state.word !== null && !state.quoted && /^\d+$/.test(state.word)) {
    state.word = null;
    state.quoted = false;
  } else {
    endWord(state);
  }
  state.redirect = operator;
  cursor.index += operator.length;
  return true;
}

/**
 * @param {{text: string, index: number}} cursor
 * @param {ScanState} state
 * @returns {boolean}
 */
function scanOperator(cursor, state) {
  let operator = DOUBLE_OPERATORS.find(candidate => cursor.text.startsWith(candidate, cursor.index)) ?? cursor.text[cursor.index];
  endPart(state, operator);
  cursor.index += operator.length;
  return true;
}

/**
 * @param {{text: string, index: number}} cursor
 * @param {ScanState} state
 * @returns {boolean}
 */
function scanBackslash(cursor, state) {
  let next = cursor.text[cursor.index + 1];
  state.quoted = true;
  if (next !== '\n') append(state, next ?? '\\');
  cursor.index += 2;
  return true;
}

/**
 * @param {{text: string, index: number}} cursor
 * @param {ScanState} state
 * @returns {boolean}
 */
function scanSingleQuote(cursor, state) {
  let close = cursor.text.indexOf('\'', cursor.index + 1);
  if (close === -1) return false;
  state.quoted = true;
  append(state, cursor.text.slice(cursor.index + 1, close));
  cursor.index = close + 1;
  return true;
}

/**
 * @param {{text: string, index: number}} cursor
 * @param {ScanState} state
 * @returns {boolean}
 */
function scanDoubleQuote(cursor, state) {
  let quoted = readDoubleQuoted(cursor.text, cursor.index + 1);
  if (!quoted) return false;
  state.expands ||= quoted.expands;
  state.quoted = true;
  append(state, quoted.value);
  cursor.index = quoted.end;
  return true;
}

/**
 * @param {{text: string, index: number}} cursor
 * @param {ScanState} state
 * @returns {boolean} false for a character that substitutes, groups, or writes through `&>`
 */
function scanUnquoted(cursor, state) {
  let { text, index } = cursor;
  let char = text[index];
  if (UNSAFE_CHARS.has(char) || (char === '$' && text[index + 1] === '\'') || (char === '&' && text[index + 1] === '>')) {
    return false;
  }
  if (char === '{' && braceExpands(text, index)) return false;
  if (char === '$') state.expands = true;
  if (GLOB_CHARS.has(char)) state.globs = true;
  if (char === '<' || char === '>') return scanRedirect(cursor, state);
  if (char === '#' && state.word === null) {
    let newline = text.indexOf('\n', index);
    cursor.index = newline === -1 ? text.length : newline;
    return true;
  }
  if (BLANKS.has(char)) {
    endWord(state);
    cursor.index++;
    return true;
  }
  if (char === '\n') {
    endPart(state, '\n');
    cursor.index++;
    return true;
  }
  if (OPERATOR_CHARS.has(char)) return scanOperator(cursor, state);
  append(state, char);
  cursor.index++;
  return true;
}

/**
 * @param {{text: string, index: number}} cursor
 * @param {ScanState} state
 * @returns {boolean} false when the command must be refused
 */
function scanCharacter(cursor, state) {
  let char = cursor.text[cursor.index];
  if (char === '\\') return scanBackslash(cursor, state);
  if (char === '\'') return scanSingleQuote(cursor, state);
  if (char === '"') return scanDoubleQuote(cursor, state);
  return scanUnquoted(cursor, state);
}

/**
 * @param {string} command
 * @returns {ShellPart[]|null} null when the command substitutes, groups, uses a heredoc, or writes through a redirection
 */
export function shellParts(command) {
  let cursor = { text: String(command ?? ''), index: 0 };
  let state = {
    parts: [],
    words: [],
    word: null,
    separator: '',
    redirect: null,
    expands: false,
    globs: false,
    quoted: false,
    refused: false,
  };
  while (cursor.index < cursor.text.length) {
    if (state.refused || !scanCharacter(cursor, state)) return null;
  }
  endPart(state, '');
  return state.refused ? null : state.parts;
}

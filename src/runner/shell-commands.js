/**
 * The simple commands of a shell text in the order they run, each with its words and the directory it runs in.
 *
 * Unlike shell-parts.js, which gives up on anything it cannot prove harmless, this reader follows substitutions,
 * subshells, redirections and heredocs, so text inside quotes or a heredoc is never taken for a command. A value
 * only the shell knows (a substitution, an unset variable) becomes UNKNOWN inside its word.
 *
 * @module agent-pool/runner/shell-commands
 */

import path from 'node:path';

export const UNKNOWN = '\0';

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
const KEYWORDS = new Set(['if', 'then', 'elif', 'else', 'while', 'until', 'do', '!', '{', '}']);
// Programs that run the command named by their arguments.
const RUNNERS = new Set(['sudo', 'env', 'nohup', 'exec', 'command', 'builtin', 'time', 'nice', 'timeout', 'caffeinate', 'xargs']);
// Their options that take a word, such as `sudo -u user`.
const RUNNER_VALUE_OPTION = /^-[ugsIdECktwa]$/;
const ASSIGNMENT = /^(\w+)=([^]*)$/;
const BLANK = /[ \t\r]/;
const MAX_DEPTH = 8;

/**
 * @typedef {object} ShellCommand
 * @property {string} name the program's base name
 * @property {string[]} args
 * @property {string|null} cwd null when a `cd` before it went to an unknown place
 * @property {boolean} piped its input is the output of the command before it
 *
 * @typedef {object} Scope
 * @property {string|null} cwd
 * @property {Record<string, string>} vars
 */

/**
 * @param {string} text
 * @param {{ cwd: string|null, home: string, vars?: Record<string, string> }} options
 * @returns {ShellCommand[]}
 */
export function shellCommands(text, { cwd, home, vars = {} }) {
  let reader = new Reader(String(text ?? ''), home, []);
  reader.read({
    cwd,
    vars: {
      HOME: home,
      ...vars,
    },
  });
  return reader.commands;
}

/**
 * @param {string} word
 * @param {string|null} cwd
 * @returns {string|null} the absolute path, or null when it is not known here
 */
export function resolveWord(word, cwd) {
  if (word.includes(UNKNOWN) || (!cwd && !path.isAbsolute(word))) return null;
  return path.resolve(cwd ?? '/', word);
}

class Reader {
  constructor(text, home, commands, depth = 0) {
    this.text = text;
    this.home = home;
    this.commands = commands;
    this.depth = depth;
    this.index = 0;
  }

  /**
   * Reads commands up to `closer`, or to the end of the text.
   * @param {Scope} scope changed by `cd` and assignments
   * @param {string} [closer]
   */
  read(scope, closer = '') {
    let { text } = this;
    let words = [];
    let word = null;
    let skipTarget = false;
    let piped = false;
    let heredocs = [];
    let append = value => { word = (word ?? '') + value; };
    let endWord = () => {
      if (word === null) return;
      if (skipTarget) skipTarget = false;
      else words.push(word);
      word = null;
    };
    let endCommand = (nextPiped = false) => {
      endWord();
      skipTarget = false;
      if (words.length) this.run(words, scope, piped);
      words = [];
      piped = nextPiped;
    };
    while (this.index < text.length) {
      let char = text[this.index];
      let next = text[this.index + 1];
      if (char === closer) {
        this.index++;
        break;
      }
      if (char === '\\') {
        if (next !== '\n') append(next ?? '');
        this.index += 2;
      } else if (char === '\'') {
        append(this.quotedUntil('\'', this.index + 1));
      } else if (char === '"') {
        append(this.doubleQuoted(scope));
      } else if (char === '$' || char === '`') {
        append(this.expansion(scope));
      } else if (char === '~' && word === null) {
        append(this.tilde());
      } else if (char === '#' && word === null) {
        let end = text.indexOf('\n', this.index);
        this.index = end === -1 ? text.length : end;
      } else if (BLANK.test(char)) {
        endWord();
        this.index++;
      } else if (char === '<' || char === '>' || (char === '&' && next === '>')) {
        if (/^\d+$/.test(word ?? '')) word = null;
        endWord();
        if (next === '(' && char !== '&') {
          this.index += 2;
          this.nested(scope);
          append(UNKNOWN);
          continue;
        }
        let [operator] = /^(<<<|<<-?|&>>?|[<>][<>&|]?)/.exec(text.slice(this.index, this.index + 3));
        this.index += operator.length;
        if (operator === '<<' || operator === '<<-') {
          let [match, delimiter] = /^[ \t]*['"\\]?([\w.-]+)['"]?/.exec(text.slice(this.index)) ?? ['', ''];
          this.index += match.length;
          if (delimiter) heredocs.push({ delimiter, tabs: operator === '<<-', shell: SHELLS.has(path.basename(words[0] ?? '')) });
        } else {
          skipTarget = true;
        }
      } else if (char === '\n') {
        endCommand();
        this.index++;
        for (let heredoc of heredocs) this.heredoc(heredoc, scope);
        heredocs = [];
      } else if (char === '(') {
        endCommand();
        this.index++;
        this.nested(scope);
      } else if (char === ';' || char === '|' || char === '&' || char === ')') {
        let double = next === char && char !== ')';
        endCommand(char === '|' && !double);
        this.index += double || (char === '|' && next === '&') ? 2 : 1;
      } else {
        append(char);
        this.index++;
      }
    }
    endCommand();
  }

  /** A subshell or substitution: its `cd` and variables end with it. */
  nested(scope, closer = ')') {
    this.read({
      cwd: scope.cwd,
      vars: { ...scope.vars },
    }, closer);
  }

  quotedUntil(quote, start) {
    let end = this.text.indexOf(quote, start);
    if (end === -1) end = this.text.length;
    this.index = end + 1;
    return this.text.slice(start, end);
  }

  doubleQuoted(scope) {
    let value = '';
    this.index++;
    while (this.index < this.text.length && this.text[this.index] !== '"') {
      let char = this.text[this.index];
      if (char === '\\') {
        value += this.text[this.index + 1] ?? '';
        this.index += 2;
      } else if (char === '$' || char === '`') {
        value += this.expansion(scope);
      } else {
        value += char;
        this.index++;
      }
    }
    this.index++;
    return value;
  }

  expansion(scope) {
    let rest = this.text.slice(this.index, this.index + 200);
    if (rest[0] === '`') {
      this.index++;
      this.nested(scope, '`');
      return UNKNOWN;
    }
    if (rest.startsWith('$(')) {
      this.index += 2;
      this.nested(scope);
      return UNKNOWN;
    }
    if (rest.startsWith('$\'')) return this.quotedUntil('\'', this.index + 2);
    let named = /^\$(?:(\w+)|\{(\w+)\})/.exec(rest);
    if (named) {
      this.index += named[0].length;
      let name = named[1] ?? named[2];
      if (name === 'PWD') return scope.cwd ?? UNKNOWN;
      return Object.hasOwn(scope.vars, name) ? scope.vars[name] : UNKNOWN;
    }
    if (rest.startsWith('${')) {
      this.quotedUntil('}', this.index);
      return UNKNOWN;
    }
    this.index++;
    return '$';
  }

  tilde() {
    let [match, user] = /^~([\w.-]*)/.exec(this.text.slice(this.index, this.index + 200));
    let after = this.text[this.index + match.length];
    this.index += match.length;
    if (after !== undefined && !/[\s/;|&)<>]/.test(after)) return match;
    return user ? path.join(path.dirname(this.home), user) : this.home;
  }

  heredoc({ delimiter, tabs, shell }, scope) {
    let lines = this.text.slice(this.index).split('\n');
    let end = lines.findIndex(line => (tabs ? line.replace(/^\t+/, '') : line) === delimiter);
    let body = lines.slice(0, end === -1 ? lines.length : end).join('\n');
    this.index += end === -1 ? body.length : lines.slice(0, end + 1).join('\n').length;
    if (shell) this.script(body, scope);
  }

  /** Text another shell runs. */
  script(text, scope) {
    if (this.depth >= MAX_DEPTH) return;
    new Reader(text, this.home, this.commands, this.depth + 1).read({
      cwd: scope.cwd,
      vars: { ...scope.vars },
    });
  }

  /**
   * @param {string[]} words
   * @param {Scope} scope
   * @param {boolean} piped
   */
  run(words, scope, piped) {
    let rest = [...words];
    while (rest.length) {
      let assignment = ASSIGNMENT.exec(rest[0]);
      if (!assignment && !KEYWORDS.has(rest[0])) break;
      if (assignment) scope.vars[assignment[1]] = assignment[2];
      rest.shift();
    }
    if (!rest.length) return;
    let [first, ...args] = rest;
    let name = path.basename(first);
    if (name === 'export' || name === 'local' || name === 'declare') {
      this.run(args.filter(word => ASSIGNMENT.test(word)), scope, false);
    } else if (RUNNERS.has(name)) {
      if (name === 'command' && /^-[vV]/.test(args[0] ?? '')) return;
      let start = runnerTarget(args);
      if (start !== -1) this.run(args.slice(start), { cwd: scope.cwd, vars: { ...scope.vars } }, piped || name === 'xargs');
    } else if (name === 'eval') {
      this.script(args.join(' '), scope);
    } else if (SHELLS.has(name)) {
      let flag = args.findIndex(word => /^-\w*c$/.test(word));
      if (flag !== -1) this.script(args[flag + 1] ?? '', scope);
    } else if (args.includes('op') && args[args.indexOf('op') + 1] === 'run' && args.includes('--')) {
      this.run(args.slice(args.indexOf('--') + 1), scope, false);
    } else if (name === 'cd' || name === 'pushd') {
      let target = args.find(word => word === '-' || !word.startsWith('-')) ?? this.home;
      scope.cwd = target === '-' ? null : resolveWord(target, scope.cwd);
    } else if (name === 'popd') {
      scope.cwd = null;
    } else {
      this.commands.push({ name, args, cwd: scope.cwd, piped });
    }
  }
}

/**
 * @param {string[]} args a runner's arguments, such as `-u user FOO=1 find /`
 * @returns {number} the index of the program it runs, or -1
 */
function runnerTarget(args) {
  return args.findIndex((word, index) => {
    if (word.startsWith('-') || ASSIGNMENT.test(word) || /^\d+[smhd]?$/.test(word) || word === '{}') return false;
    return !RUNNER_VALUE_OPTION.test(args[index - 1] ?? '');
  });
}

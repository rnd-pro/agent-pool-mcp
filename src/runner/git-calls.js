/**
 * The Git calls of a shell line: where the command of a call stands among its options, and its arguments.
 *
 * @module agent-pool/runner/git-calls
 */

// Options before the Git command whose value is a word of its own.
const GIT_VALUE_OPTIONS = new Set([
  '-C',
  '-c',
  '--attr-source',
  '--config-env',
  '--git-dir',
  '--namespace',
  '--super-prefix',
  '--work-tree',
]);

/**
 * @param {string[]} words the words after `git`
 * @returns {number} the index of the subcommand in the words, or -1
 */
export function gitSubcommandIndex(words) {
  for (let index = 0; index < words.length; index++) {
    let word = words[index];
    if (GIT_VALUE_OPTIONS.has(word)) {
      index += 1;
      continue;
    }
    if (!word.startsWith('-')) return index;
  }
  return -1;
}

/**
 * @typedef {object} GitCall
 * @property {string|undefined} subcommand undefined when the call names none, or none that can be read here
 * @property {string[]} args
 * @property {boolean} definesAlias
 */

/**
 * @param {string[]} words the words after `git`
 * @returns {GitCall}
 */
export function gitCallOf(words) {
  let at = gitSubcommandIndex(words);
  let options = at === -1 ? words : words.slice(0, at);
  return {
    subcommand: words[at],
    args: at === -1 ? [] : words.slice(at + 1),
    definesAlias: options.some(word => /^(?:--config-env=)?alias\./i.test(word)),
  };
}

/**
 * The Git calls named in a shell line, chained and quoted ones included, by their words only.
 *
 * @param {string} command
 * @returns {GitCall[]}
 */
export function gitCalls(command) {
  let calls = [];
  // The shell drops a backslash, and with it a line break after it.
  let text = String(command ?? '').replace(/\\(?:\r?\n)?/g, '');
  // A substituted command is judged by itself, and its place in the outer call keeps an unknown word.
  let texts = [];
  for (let outer = null; outer !== text;) {
    outer = text;
    text = outer.replace(/\$\(([^()]*)\)|`([^`]*)`/g, (_, inner, quoted) => {
      texts.push(inner ?? quoted);
      return '$_';
    });
  }
  for (let part of [text, ...texts].flatMap(item => item.split(/[;&|()<>`\n]+/))) {
    let words = part.split(/[\s'"]+/).filter(Boolean);
    words.forEach((word, index) => {
      if (word.split('/').at(-1) === 'git') calls.push(gitCallOf(words.slice(index + 1)));
    });
  }
  return calls;
}

/**
 * @param {string} write a refused Git subcommand, possibly followed by its first argument
 * @returns {string|null} guidance for the blocked operation without echoing a remote or ref
 */
export function gitDeliveryHint(write) {
  let [operation] = write.split(' ', 1);
  if (operation !== 'merge' && operation !== 'push') return null;
  return `Report the blocked git ${operation} and this reason to the responsible orchestrator on the same card. `
    + 'For an authorized, independently audited pull request the orchestrator can request a merge through '
    + 'workflow_board commit_card with gitMerge. This does not authorize a direct push.';
}

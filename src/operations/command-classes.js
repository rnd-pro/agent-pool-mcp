/**
 * Which shell commands are heavy operations that should queue for host capacity through
 * `agent-pool op run`, and the profile each one suggests. Used by the optional operation guard of
 * pool-launched Claude Code runs (claude-run-guard.js) to refuse an unwrapped heavy command with a hint.
 *
 * The check reads only the command text, so it is a coverage aid, not enforcement: a script that starts a
 * browser or a build inside itself, a renamed tool or an interpreter one-liner passes unseen.
 *
 * @module agent-pool/operations/command-classes
 */

/** Text that shows the command already runs under an operation lease. */
const WRAPPED_PATTERN = /(^|[\s/])(agent-pool(-mcp)?\s+op\s+run|operations\/cli\.js\s+(op\s+)?run)\b/;

/**
 * Ordered: the first match names the profile.
 * @type {Array<{profile: string, pattern: RegExp}>}
 */
const HEAVY_COMMANDS = [
  {
    profile: 'install',
    pattern: /^(npm|pnpm|yarn|bun)\s+(ci|install|i|add)(\s|$)/,
  },
  {
    profile: 'build',
    pattern: /^((npm|pnpm|yarn|bun)\s+(run\s+)?build\S*|npx\s+(tsc|esbuild|vite\s+build|webpack|rollup)|make(\s|$)|cargo\s+build|go\s+build|docker\s+(build|compose\s+build))/,
  },
  {
    profile: 'browser',
    pattern: /^(npx\s+(playwright|puppeteer)|\S*(chrome|chromium)\S*\s.*--headless)/i,
  },
  {
    profile: 'heavy-test',
    pattern: /^((npm|pnpm|yarn|bun)\s+(run\s+)?test\S*|npm\s+t(\s|$)|node\s+(.*\s)?--test(\s|$)|npx\s+(vitest|jest|mocha)|cargo\s+test|go\s+test|pytest)/,
  },
];

/**
 * Split a command line at `&&`, `||`, `;`, `|` and newlines, and drop leading `VAR=value` assignments,
 * `env`, `nice`, `time` and `cd <dir> &&`-style prefixes of each part.
 * @param {string} command
 * @returns {string[]}
 */
export function commandSegments(command) {
  return String(command ?? '')
    .split(/&&|\|\||;|\||\n/)
    .map(part => part.trim()
      .replace(/^(\(|\{)\s*/, '')
      .replace(/^((\w+=\S*|env|nice(\s+-n\s*-?\d+)?|time|command|exec)\s+)+/, '')
      .trim())
    .filter(Boolean);
}

/**
 * @param {string} command a Bash tool command
 * @returns {{heavy: false} | {heavy: true, profile: string, segment: string}}
 */
export function classifyCommand(command) {
  let text = String(command ?? '');
  if (WRAPPED_PATTERN.test(text)) return { heavy: false };
  for (let segment of commandSegments(text)) {
    let match = HEAVY_COMMANDS.find(entry => entry.pattern.test(segment));
    if (match) {
      return {
        heavy: true,
        profile: match.profile,
        segment: segment.split(/\s+/).slice(0, 3).join(' '),
      };
    }
  }
  return { heavy: false };
}

/**
 * The refusal of an unwrapped heavy command, or null when the command may run.
 * @param {string} command
 * @param {string} mark prefix that identifies the guard
 * @param {string} [wrapper] how the run calls the wrapper
 * @returns {string|null}
 */
export function operationGuardRefusal(command, mark, wrapper = 'agent-pool op run') {
  let verdict = classifyCommand(command);
  if (!verdict.heavy) return null;
  return `${mark} \`${verdict.segment}\` is a heavy operation and must queue for host capacity. Run it as `
    + `\`${wrapper} --profile ${verdict.profile} --label "<short label>" -- <command>\` in the background `
    + '(run_in_background) and end your turn: you are woken when it exits, and no turn is spent while it waits.';
}

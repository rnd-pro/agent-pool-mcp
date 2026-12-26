import { pushTaskEvent } from '../tools/results.js';
import { boundedProcessError } from './process-error.js';

/**
 * @param {string} line that was not read as an event
 * @returns {boolean} whether it holds the start of one, also behind other text: it can be the cut-off record of a tool
 */
export function isCutOffEvent(line) {
  return line.trimStart().startsWith('{') || line.includes('{"');
}

/**
 * The event of one line, also when the CLI printed other text before it on that line.
 *
 * @param {string} line
 * @param {(event: Record<string, any>) => boolean} isEvent
 * @returns {Record<string, any>|null}
 */
export function readEvent(line, isEvent) {
  for (let text of [line, line.slice(Math.max(0, line.indexOf('{"')))]) {
    try {
      let event = JSON.parse(text);
      if (event && typeof event === 'object' && !Array.isArray(event) && isEvent(event)) return event;
    } catch (error) {
      if (!(error instanceof SyntaxError)) throw error;
    }
  }
  return null;
}

/**
 * One line of a CLI's event stream. A line that is no event becomes an error event with a mark: `unreadable` for a
 * line that can hide the record of a tool, with `unknown` when it is complete JSON of no known kind, `plainText` for a
 * notice or banner, which shows no work of the run.
 *
 * @param {string} line
 * @param {string} cli
 * @param {(event: Record<string, any>) => boolean} isEvent
 * @returns {Record<string, any>}
 */
export function parseEventLine(line, cli, isEvent) {
  let event = readEvent(line, isEvent);
  if (event) return event;
  return {
    type: 'error',
    ...(isCutOffEvent(line) ? { unreadable: true } : { plainText: true }),
    ...(readEvent(line, () => true) ? { unknown: true } : {}),
    message: `${cli} emitted an invalid JSON event. Check the CLI output format.`,
  };
}

/**
 * @param {object[]} events
 * @returns {boolean} whether an event of the output was cut off
 */
export function hasUnreadableLine(events) {
  return events.some(event => event.unreadable);
}

/**
 * The events that can hold an error of the run. JSON of an unknown kind is none in a run that ended normally with an answer.
 *
 * @param {object[]} events
 * @param {boolean} isAnswered
 * @returns {object[]}
 */
export function errorEvents(events, isAnswered) {
  return isAnswered ? events.filter(event => !event.unknown) : events;
}

/**
 * @param {import('node:stream').Readable} stdout
 * @param {{provider: string, taskId?: string, watchdog?: {kick: () => void}|null}} source
 * @param {(event: Record<string, any>) => void} receive
 * @returns {() => void}
 */
export function readSessionStream(stdout, { provider, taskId, watchdog }, receive) {
  let connected = false;
  let buffer = '';
  let read = line => {
    if (line.trim()) receive(parseEventLine(line, provider, event => typeof (event.type ?? event.role) === 'string'));
  };
  stdout.setEncoding('utf8').on('data', chunk => {
    watchdog?.kick();
    if (!connected && taskId) {
      connected = true;
      pushTaskEvent(taskId, {
        type: 'message',
        role: 'system',
        content: `✅ Connected to ${provider}...`,
      });
    }
    let lines = (buffer + chunk).split('\n');
    buffer = lines.pop();
    lines.forEach(read);
  });
  return () => read(buffer);
}

/**
 * @param {string} stderr
 * @param {number|null} code
 * @param {string|undefined} taskSecret
 * @returns {string[]}
 */
export function sessionDiagnostics(stderr, code, taskSecret) {
  if (!stderr.trim()) return [];
  let message = taskSecret ? stderr.replaceAll(taskSecret, '[redacted]') : stderr;
  return [boundedProcessError(message, code)];
}

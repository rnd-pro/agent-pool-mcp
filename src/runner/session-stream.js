import { pushTaskEvent } from '../tools/results.js';
import { boundedProcessError } from './process-error.js';

function parseEvent(line, provider) {
  try {
    let event = JSON.parse(line);
    if (event && typeof event === 'object' && !Array.isArray(event)) return event;
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
  }
  return {
    type: 'error',
    unreadable: true,
    message: `${provider} emitted an invalid JSON event. Check the CLI output format.`,
  };
}

/**
 * @param {object[]} events
 * @returns {boolean} whether a line of the output could not be read: it can be the cut-off record of a tool
 */
export function hasUnreadableLine(events) {
  return events.some(event => event.unreadable);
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
    if (line.trim()) receive(parseEvent(line, provider));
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

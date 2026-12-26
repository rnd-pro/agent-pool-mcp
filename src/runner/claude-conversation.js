import { getTask, pushTaskEvent } from '../tools/results.js';
import { runClaudeStreaming } from './claude-runner.js';
import { conversationFolders, earlierArchives, restoreConversation } from './conversation-archive.js';

function endedBefore(sessionId, exitCode, error) {
  return {
    sessionId,
    response: '',
    stats: null,
    toolCalls: [],
    toolResults: [],
    errors: [error],
    exitCode,
    totalEvents: 0,
  };
}

/**
 * Runs one Claude Code turn. A conversation that was packed is unpacked first. When that fails, nothing starts: a fresh
 * session would go on without what it is asked about, and the archive stays for a later attempt.
 *
 * @param {Parameters<typeof runClaudeStreaming>[0]} options
 * @returns {Promise<object>}
 */
export async function runClaudeConversation(options) {
  let { sessionId, taskId } = options;
  if (!sessionId) return runClaudeStreaming(options);
  let say = (content) => {
    if (taskId) pushTaskEvent(taskId, {
      type: 'message',
      role: 'system',
      content: `[RECOVER] ${content}`,
    });
  };
  try {
    let folders = conversationFolders();
    let state = await restoreConversation(folders, sessionId, undefined, notice => say(`Claude session ${sessionId}: ${notice}.`));
    if (state === 'restored') say(`Claude session ${sessionId} was unpacked from the conversation archive.`);
    if (state === 'diverged' || (await earlierArchives(folders, sessionId)).length) {
      say(`The saved conversation of Claude session ${sessionId} lacks turns that are in another archive or were packed before, so they can be missing in this run. Both are kept.`);
    }
  } catch (error) {
    let reason = `Nothing was started: the packed conversation of Claude session ${sessionId} could not be unpacked: ${error.message}.${error.isArchiveThere ? ' Its archive is kept.' : ''}`;
    console.error(`[agent-pool] ${reason}`);
    say(reason);
    return {
      ...endedBefore(sessionId, 1, reason),
      unpackFailed: true,
      resumeFailure: {
        provider: 'claude',
        sessionId,
        evidence: 'archive_error',
      },
    };
  }
  // Unpacking takes time, and the task can be stopped meanwhile.
  let task = taskId ? getTask(taskId) : null;
  if (task && task.status !== 'running') return endedBefore(sessionId, null, 'The task ended before its conversation was unpacked.');
  return runClaudeStreaming(options);
}

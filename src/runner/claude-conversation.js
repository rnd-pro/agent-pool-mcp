import { getTask, pushTaskEvent } from '../tools/results.js';
import { runClaudeStreaming } from './claude-runner.js';
import { conversationFolders, earlierArchives, restoreConversation } from './conversation-archive.js';

/**
 * Runs one Claude Code turn. A conversation that was packed is unpacked first. When that fails, the turn starts all
 * the same: without its conversation file the CLI reports the session as missing, and the runner starts a fresh one.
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
    let state = await restoreConversation(folders, sessionId);
    if (state === 'restored') say(`Claude session ${sessionId} was unpacked from the conversation archive.`);
    if (state === 'diverged' || (await earlierArchives(folders, sessionId)).length) {
      say(`The saved conversation of Claude session ${sessionId} does not continue the one that was packed before, so earlier turns can be missing in this run. Both are kept.`);
    }
  } catch (error) {
    console.error(`[agent-pool] Packed session ${sessionId} was not restored: ${error.message}`);
    say(`The packed conversation of Claude session ${sessionId} could not be restored: ${error.message}. Without it the run starts a fresh session.`);
  }
  // Unpacking takes time, and the task can be stopped meanwhile.
  let task = taskId ? getTask(taskId) : null;
  if (task && task.status !== 'running') return {
    sessionId,
    response: '',
    stats: null,
    toolCalls: [],
    toolResults: [],
    errors: ['The task ended before its conversation was unpacked.'],
    exitCode: null,
    totalEvents: 0,
  };
  return runClaudeStreaming(options);
}

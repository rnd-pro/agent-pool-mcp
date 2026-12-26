import { getTask, pushTaskEvent } from '../tools/results.js';
import { runClaudeStreaming } from './claude-runner.js';
import { conversationFolders, earlierArchives, restoreConversation } from './conversation-archive.js';

/**
 * Unpack the requested archive before launching Claude. A failed restore stops this attempt.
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
    console.error(`[agent-pool] Packed session ${sessionId} was not restored: ${error.message}`);
    let message = 'The packed conversation of Claude session ' + sessionId + ' could not be restored: ' + error.message;
    say(message);
    return {
      sessionId, response: '', stats: null, toolCalls: [], toolResults: [],
      errors: [message], exitCode: null, totalEvents: 0,
      resumeFailure: { provider: 'claude', sessionId, evidence: 'archive_error' },
    };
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

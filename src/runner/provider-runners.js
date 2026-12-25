/**
 * The streaming runner of each provider, shared by every pool launch path (delegate and its group
 * fallbacks, consult_peer). `mock` is the built-in no-spawn test runner.
 *
 * @module agent-pool/runner/provider-runners
 */

import { runAntigravityStreaming } from './antigravity-runner.js';
import { runOpencodeStreaming } from './opencode-runner.js';
import { runCodexStreaming } from './codex-runner.js';
import { runClaudeConversation } from './claude-conversation.js';
import { runKimiStreaming } from './kimi-runner.js';

const RUNNERS = {
  opencode: runOpencodeStreaming,
  codex: runCodexStreaming,
  claude: runClaudeConversation,
  kimi: runKimiStreaming,
  antigravity: runAntigravityStreaming,
};

/**
 * @param {string} taskId
 * @returns {() => Promise<object>}
 */
function mockRunner(taskId) {
  return async () => {
    await new Promise(r => setTimeout(r, 100));
    process.stderr.write(`__TASK_NOTIFY__${JSON.stringify({
      jsonrpc: '2.0',
      method: 'notifications/task/event',
      params: { taskId, type: 'event', data: { type: 'message', role: 'assistant', content: 'Integration Test Success' } },
    })}\n`);
    return { exitCode: 0, response: 'Mock final response' };
  };
}

/**
 * @param {string} provider
 * @param {string} taskId
 * @returns {(options: object) => Promise<object>}
 */
export function selectStreamingRunner(provider, taskId) {
  if (provider === 'mock') return mockRunner(taskId);
  let runner = RUNNERS[provider];
  if (!runner) throw new Error(`Unknown provider "${provider}": no runner`);
  return runner;
}

/**
 * MCP response text for a task: progress while it runs, the answer or failure once it ends.
 *
 * @module agent-pool/tools/task-result-format
 */

import { getSystemLoad } from '../runner/process-manager.js';
import { readTaskResult } from '../runner/result-store.js';
import { preview, taskStore } from './task-store.js';
import { privateSessionField } from './session-fields.js';
import { classifyError, COACHING_HINTS } from './task-error-hints.js';

// The journal consumes settled effects only. Never copy a task record, prompt, CLI environment,
// working directory, session handle or a running task's raw events into this response.
function sessionResult(taskId, entry) {
  let status = entry?.status ?? 'unknown';
  let result = {};
  if (entry?.result && ['done', 'error'].includes(status)) {
    for (let key of [
      'response', 'errors', 'warnings', 'exitCode', 'toolCalls', 'toolResults', 'stats', 'effortCheck',
      'routeViolation', 'routeCheck', 'suspended', 'projectTransactions',
    ]) {
      if (entry.result[key] !== undefined) result[key] = entry.result[key];
    }
  }
  let data = {
    schema: 'portal-session/v1', taskId, status, result,
    ...(entry?.approvalMode ? { mode: entry.approvalMode } : {}),
    ...(status === 'error' ? { error: entry.error } : {}),
  };
  let structuredContent = JSON.parse(JSON.stringify(data, (key, value) =>
    privateSessionField(key) ? undefined : value));
  return { content: [{ type: 'text', text: status }], structuredContent };
}

/**
 * Format task result for MCP response.
 * When task is running, returns coaching hints to encourage parallel work.
 *
 * @param {string} taskId
 * @param {{structured?: boolean}} [options]
 * @returns {{content: Array<{type: string, text: string}>, isError?: boolean, structuredContent?: object}}
 */
export function formatTaskResult(taskId, { structured = false } = {}) {
  // A result persisted before an Agent Pool restart is still answered.
  let entry = taskStore.get(taskId) ?? readTaskResult(taskId);
  if (structured) return sessionResult(taskId, entry);
  if (!entry) {
    return {
      content: [{ type: 'text', text: `❌ Task not found: \`${taskId}\`` }],
      isError: true,
    };
  }

  if (entry.status === 'running') {
    return formatRunningTaskResult(entry);
  }

  if (entry.status === 'cancelled') {
    return {
      content: [{ type: 'text', text: `🛑 Task was cancelled.` }],
    };
  }

  if (entry.status === 'error') {
    let errorText = entry.error ?? 'Unknown error';
    let retryHint = classifyError(errorText, entry.result?.provider ?? entry.provider);
    return {
      content: [
        { type: 'text', text: `❌ Task failed: ${errorText}\n\n${retryHint}` },
        // The failed run's record (route check, session) for callers that keep it.
        ...(entry.result ? [{ type: 'text', text: `__RESULT_JSON__:${JSON.stringify(entry.result)}` }] : []),
      ],
      isError: true,
    };
  }

  return formatCompletedTaskResult(entry);
}

function formatRunningTaskResult(entry) {
  const elapsed = ((Date.now() - entry.startedAt) / 1000).toFixed(0);
  entry.pollCount++;

  // Use custom hint if set, otherwise rotate through coaching hints
  const hint = entry.waitHint
    ? entry.waitHint
    : COACHING_HINTS[(entry.pollCount - 1) % COACHING_HINTS.length];

  // Build progress from live events
  let progress = '';
  if (entry.liveEvents.length > 0) {
    const tools = entry.liveEvents.filter((e) => e.type === 'tool_use');
    const toolResults = entry.liveEvents.filter((e) => e.type === 'tool_result');
    const messages = entry.liveEvents.filter((e) => e.type === 'message' && e.role === 'assistant');
    const parts = [];

    // Show last 3 tool calls with args and results
    if (tools.length > 0) {
      const toolLines = tools.slice(-3).map((t) => {
        const name = t.tool_name ?? t.name ?? '?';
        const args = t.parameters ?? t.arguments ?? {};
        // Extract the most meaningful arg — Antigravity uses file_path, path, query, etc.
        const detail = args.file_path ?? args.path ?? args.file ?? args.query ?? args.symbol ?? args.command ?? '';
        let shortDetail = '';
        if (typeof detail === 'string' && detail.length > 0) {
          // Absolute paths: always trim from start — the tail (project/file) matters most
          const display = detail.startsWith('/') && detail.length > 30
            ? '…' + detail.slice(-30)
            : detail.length > 60 ? '…' + detail.slice(-55) : detail;
          shortDetail = ` → ${display}`;
        }

        let resultInfo = '';
        let id = t.id ?? t.tool_id;
        if (id) {
          let result = toolResults.find(r => (r.tool_use_id ?? r.tool_id) === id);
          if (result) {
            // Calculate duration from timestamps
            if (t.timestamp && result.timestamp) {
              const duration = ((new Date(result.timestamp) - new Date(t.timestamp)) / 1000).toFixed(1);
              resultInfo += ` (${duration}s)`;
            }
            // Show brief result output
            const output = result.output ?? '';
            if (output && typeof output === 'string' && output.length > 0) {
              resultInfo += ` ${result.status === 'success' ? '✓' : '✗'} ${output.substring(0, 60)}`;
            }
          } else {
            resultInfo = ' [RUN] running...';
          }
        }
        return `  \`${name}\`${shortDetail}${resultInfo}`;
      });
      parts.push(`🔧 Tools (${tools.length}):\n${toolLines.join('\n')}`);
    }

    // Show last assistant message (agent's thinking/conclusion)
    if (messages.length > 0) {
      const lastMsg = messages[messages.length - 1];
      const text = (lastMsg.content ?? lastMsg.text ?? '').substring(0, 150);
      if (text) parts.push(`💬 ${text}`);
    }

    if (parts.length > 0) {
      progress = `\n\n**Progress:**\n${parts.join('\n')}`;
    }
  } else if (parseInt(elapsed) > 10) {
    progress = '\n\n[WAIT] *Cold start — Antigravity CLI initialization takes ~15-20s*';
  }

  // Time since last event — key diagnostic
  let activityInfo = '';
  if (entry.lastEventAt) {
    const silentSec = ((Date.now() - entry.lastEventAt) / 1000).toFixed(0);
    if (parseInt(silentSec) > 60) {
      activityInfo = `\n⏱️ Last event ${silentSec}s ago — model may be thinking or rate-limited.`;
    }
  }

  // Stderr diagnostics — parse rate limits, extract actionable info
  let stderrInfo = '';
  if (entry.stderr) {
    const raw = entry.stderr;

    // Count rate limit occurrences
    const rateLimitCount = (raw.match(/429|Too Many Requests|RESOURCE[_ ]EXHAUSTED/gi) || []).length;

    // Forward-compatible: extract retry delay if present in stderr.
    // Currently Google SDK does NOT include retryDelayMs in console.error output,
    // but if Antigravity CLI or SDK adds it in the future, this parser will pick it up.
    // Supported formats:
    // retryDelay: '42s'  (Google API RetryInfo)
    // retryDelayMs: 42000  (Antigravity CLI error object)
    // Retry-After: 30  (HTTP header)
    let retrySeconds = null;
    const msMatch = raw.match(/retryDelayMs[:"'\s]*(\d+)/i);
    const secMatch = raw.match(/retryDelay[:"'\s]*'?(\d+)s'?/i);
    const headerMatch = raw.match(/Retry-After[:"'\s]*(\d+)/i);
    if (msMatch) retrySeconds = Math.ceil(parseInt(msMatch[1]) / 1000);
    else if (secMatch) retrySeconds = parseInt(secMatch[1]);
    else if (headerMatch) retrySeconds = parseInt(headerMatch[1]);

    if (rateLimitCount > 0) {
      const parts = [`⚡ Rate limited (429 × ${rateLimitCount})`];
      if (retrySeconds) {
        const resetAt = new Date(Date.now() + retrySeconds * 1000);
        const resetTime = resetAt.toLocaleTimeString('en-US', { hour: '2-digit', minute: '2-digit', hour12: false });
        parts.push(`resets ~${resetTime} (${retrySeconds}s)`);
      }
      stderrInfo = `\n${parts.join(' — ')}`;
    } else {
      // Show other errors (non-rate-limit)
      const lines = raw.trim().split('\n')
        .filter((l) => !l.includes('IDEClient') && !l.includes('YOLO mode') && !l.includes('Loaded cached') && l.trim())
        .slice(-3);
      if (lines.length > 0) {
        stderrInfo = `\n📋 stderr: ${lines.join(' | ').substring(0, 200)}`;
      }
    }
  }

  // PID alive check
  let pidStatus = '';
  if (entry.pid) {
    try {
      process.kill(entry.pid, 0); // signal 0 = check alive
      pidStatus = ' (alive)';
    } catch {
      pidStatus = ' (dead ⚠️)';
    }
  }

  // System load awareness during polling
  const load = getSystemLoad();
  const loadInfo = load.warning ? `\n\n${load.warning}` : '';

  const modeLabel = entry.approvalMode === 'plan' ? '🔒 read-only' : entry.approvalMode === 'yolo' ? '✏️ full-access' : `⚙️ ${entry.approvalMode}`;

  return {
    content: [
      {
        type: 'text',
        text: `[RUN] Task is still running (${elapsed}s elapsed, ${entry.liveEvents.length} events).\n\n- **Prompt**: ${preview(entry.prompt, 100)}...\n- **Mode**: ${modeLabel}\n- **PID**: ${entry.pid ?? 'unknown'}${pidStatus}${activityInfo}${stderrInfo}${progress}\n\n[INFO] **${hint}**${loadInfo}\n\nCheck again later with \`get_task_result\`.`,
      },
      {
        type: 'text',
        text: `__EVENTS__:${JSON.stringify(entry.liveEvents)}`,
      }
    ],
  };
}

function formatCompletedTaskResult(entry) {
  const result = entry.result;

  const sections = [];

  // Soft timeout indicator
  if (result.softTimeout) {
    sections.push(`> [WAIT] **Soft timeout** reached after ${result.timeoutSeconds}s. Process may still be running — partial result below.`);
  }
  if (result.bootstrapStalled) {
    sections.push(`> [ERR] **Bootstrap stalled** after ${result.timeoutSeconds}s. The runner killed the process because Codex did not emit a substantive JSONL event.`);
  }

  // Agent failed to produce a response (either non-zero exit or caught error)
  const hasErrorExit = result.exitCode && result.exitCode !== 0;
  const hasCaughtErrors = result.errors && result.errors.length > 0;

  if ((hasErrorExit || hasCaughtErrors) && !result.response) {
    sections.push(`## [ERR] Agent Failed (exit code ${result.exitCode})\n\nThe agent process terminated without producing a response.`);
    if (result.toolCalls?.length > 0) {
      const lastTools = result.toolCalls.slice(-5).map((t) => `- \`${t.name}\``).join('\n');
      sections.push(`### Last Tool Calls\n\n${lastTools}`);
    }
    if (result.errors?.length > 0) {
      sections.push(`### Errors\n\n${result.errors.join('\n')}`);
    }
    // Include stderr diagnostics (rate limits, etc.)
    if (entry.stderr) {
      const rateLimitCount = (entry.stderr.match(/429|Too Many Requests|RESOURCE[_ ]EXHAUSTED/gi) || []).length;
      if (rateLimitCount > 0) {
        sections.push(`### Cause: Rate Limit\n\n⚡ **${rateLimitCount} rate limit errors (429)** during execution. Task failed because API quota was exhausted.\n\n💡 Wait a few minutes for quota to reset, then retry.`);
      } else {
        const stderrLines = entry.stderr.trim().split('\n')
          .filter((l) => !l.includes('IDEClient') && !l.includes('YOLO mode') && !l.includes('Loaded cached') && l.trim())
          .slice(-5);
        if (stderrLines.length > 0) {
          sections.push(`### Stderr\n\n\`\`\`\n${stderrLines.join('\n')}\n\`\`\``);
        }
      }
    }
    let signal = (result.errors ?? []).join(' ') || `exit code ${result.exitCode}`;
    sections.push(`### Recovery\n\n${classifyError(signal, result.provider ?? entry.provider)}`);
  }

  if (result.response) {
    sections.push(`## Agent Response\n\n${result.response}`);
  }
  if (result.toolCalls?.length > 0 && result.response) {
    const toolSummary = result.toolCalls.map((t) => `- **${t.name}**`).join('\n');
    sections.push(`## Tools Used (${result.toolCalls.length})\n\n${toolSummary}`);
  }
  if (result.errors?.length > 0 && result.response) {
    sections.push(`## Errors\n\n${result.errors.join('\n')}`);
  }
  let statParts = [];
  for (let warning of result.warnings ?? []) statParts.push(`- Warning: ${warning}`);
  if (entry.approvalMode) statParts.push(`- Mode: ${entry.approvalMode}`);
  if (result.sessionId) statParts.push(`- Session ID: \`${result.sessionId}\``);
  if (entry.provider) statParts.push(`- Provider: ${entry.provider}`);
  if (entry.model) statParts.push(`- Model: ${entry.model}`);
  if (entry.resourceGroup) statParts.push(`- Resource group: ${entry.resourceGroup}`);
  if (entry.chatId) statParts.push(`- Chat ID: \`${entry.chatId}\``);
  if (result.stats) {
    const s = result.stats;
    const models = Object.keys(s.models ?? {});
    if (models.length > 0) statParts.push(`- Models: ${models.join(', ')}`);
    if (s.total_tokens) statParts.push(`- Tokens: ${s.total_tokens} total`);
    if (s.tokens) {
      const tks = typeof s.tokens === 'object' ? s.tokens.total : s.tokens;
      statParts.push(`- Tokens: ${tks} total`);
    }
    if (s.subagents?.count > 0) statParts.push(`- Sub-agents: ${s.subagents.count} (${s.subagents.tokens} tokens)`);
    if (s.helper?.tokens > 0) statParts.push(`- Helper calls: ${s.helper.tokens} tokens`);
    // A USD figure is the CLI's API-equivalent estimate, not a charge: the wording says so.
    if (s.consultations?.count > 0) {
      const consultCost = s.consultations.costUsd === null ? 'no API-equivalent estimate' : `API-equivalent estimate $${Number(s.consultations.costUsd).toFixed(4)}`;
      statParts.push(`- Consultations: ${s.consultations.count} (${s.consultations.tokens} tokens, ${consultCost})`);
    }
    if (s.cost !== undefined && s.cost !== null) statParts.push(`- API-equivalent estimate: $${Number(s.cost).toFixed(4)}`);
    let durationMs = s.duration_ms ?? s.durationMs;
    if (durationMs) statParts.push(`- Duration: ${(durationMs / 1000).toFixed(1)}s`);
  }
  if (result.exitCode !== null && result.exitCode !== undefined) {
    statParts.push(`- Exit code: ${result.exitCode}`);
  }
  sections.push(`## Stats\n\n${statParts.join('\n')}`);

  return {
    content: [
      { type: 'text', text: sections.join('\n\n---\n\n') },
      { type: 'text', text: `__RESULT_JSON__:${JSON.stringify(result)}` }
    ],
  };
}

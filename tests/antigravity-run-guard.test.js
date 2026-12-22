import { describe, it, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  antigravityHookResponse,
  antigravityRunControls,
  decideAntigravityToolUse,
  normalizeAntigravityToolEvent,
} from '../src/runner/antigravity-run-guard.js';
import { claudeRunGuard, RUN_GUARD_MARK, SUSPEND_REACHED_SUFFIX } from '../src/runner/claude-run-guard.js';
import { builtInModelRouting } from '../src/runner/model-routing.js';

function agyEvent(name, args = {}, extra = {}) {
  return {
    hookEventName: 'PreToolUse',
    cwd: '/tmp/work',
    modelName: 'gemini-4-neon-low',
    conversationId: 'conv-root',
    rootConversationId: 'conv-root',
    toolCall: {
      id: 'call_1',
      name,
      args,
    },
    ...extra,
  };
}

describe('antigravity PreToolUse run guard', () => {
  let policy = builtInModelRouting();

  it('fails closed on malformed input or guard and emits strict protojson', () => {
    let badInput = antigravityHookResponse('not-json', '{}');
    assert.deepEqual(Object.keys(badInput).sort(), ['decision', 'reason']);
    assert.equal(badInput.decision, 'deny');
    assert.ok(badInput.reason.includes(RUN_GUARD_MARK));

    let badGuard = antigravityHookResponse(JSON.stringify(agyEvent('read_file', { Path: 'a.js' })), '');
    assert.equal(badGuard.decision, 'deny');
    assert.ok(!('hookSpecificOutput' in badGuard));

    let missingTool = antigravityHookResponse(JSON.stringify({ hookEventName: 'PreToolUse', toolCall: {} }), JSON.stringify(claudeRunGuard({ stage: 'execute', provider: 'antigravity' }, policy)));
    assert.equal(missingTool.decision, 'deny');

    let badMcp = antigravityHookResponse(
      JSON.stringify(agyEvent('call_mcp_tool', { ServerName: 'agent-portal' })),
      JSON.stringify(claudeRunGuard({ stage: 'execute', provider: 'antigravity' }, policy)),
    );
    assert.equal(badMcp.decision, 'deny');
  });

  it('refuses git history writes in execute stage while allowing edits and normal shell checks', () => {
    let guard = claudeRunGuard({ stage: 'execute', provider: 'antigravity', workItemId: 'card-7' }, policy);
    let guardJson = JSON.stringify(guard);

    let commit = antigravityHookResponse(JSON.stringify(agyEvent('run_command', { CommandLine: 'git commit -m "nope"' })), guardJson);
    assert.equal(commit.decision, 'deny');
    assert.match(commit.reason, /Git history writes/);

    let push = antigravityHookResponse(JSON.stringify(agyEvent('run_command', { CommandLine: 'git push origin main' })), guardJson);
    assert.equal(push.decision, 'deny');

    let testRun = antigravityHookResponse(JSON.stringify(agyEvent('run_command', { CommandLine: 'npm test' })), guardJson);
    assert.deepEqual(testRun, { decision: 'allow' });

    let edit = antigravityHookResponse(JSON.stringify(agyEvent('write_file', { Path: '/tmp/work/a.js', Content: 'ok' })), guardJson);
    assert.deepEqual(edit, { decision: 'allow' });

    let requestStage = antigravityHookResponse(
      JSON.stringify(agyEvent('mcp_agent-portal_workflow_board', {
        action: 'request_stage',
        cardId: 'card-7',
        runId: 'run-1',
        stage: 'audit',
        plan: 'verify',
        toolSummary: 'Request audit stage',
      })),
      guardJson,
    );
    assert.equal(requestStage.decision, 'deny');
    assert.match(requestStage.reason, /Only the orchestrate stage may request a stage/);
  });

  it('enforces orchestrateOnly boundaries while allowing own request_stage with Antigravity toolSummary', () => {
    let guard = claudeRunGuard({ stage: 'orchestrate', provider: 'antigravity', workItemId: 'card-42' }, policy);

    for (let tool of ['write_file', 'write_to_file', 'edit_file', 'replace_file_content', 'multi_replace_file_content', 'sed_file', 'notebook_edit', 'delete_knowledge']) {
      let refused = decideAntigravityToolUse(agyEvent(tool, { Path: '/tmp/work/a.js' }), guard);
      assert.ok(refused?.includes(RUN_GUARD_MARK), `expected ${tool} to be refused`);
    }

    assert.ok(decideAntigravityToolUse(agyEvent('run_command', { CommandLine: 'rm -rf tmp' }), guard));
    assert.ok(decideAntigravityToolUse(agyEvent('send_command_input', { Input: 'y\n' }), guard));
    assert.ok(decideAntigravityToolUse(agyEvent('browser_click', { Element: 'btn' }), guard));
    assert.equal(decideAntigravityToolUse(agyEvent('run_command', { CommandLine: 'git status' }), guard), null);

    // Antigravity injects framework `toolSummary` into MCP args before the server sees them.
    let requestStage = decideAntigravityToolUse(agyEvent('mcp_agent-portal_workflow_board', {
      action: 'request_stage',
      cardId: 'card-42',
      runId: 'run-9',
      stage: 'execute',
      plan: 'Implement step 1',
      testingMode: 'required',
      toolSummary: 'Request execute stage',
    }), guard);
    assert.equal(requestStage, null);

    let invalidTestingMode = decideAntigravityToolUse(agyEvent('mcp_agent-portal_workflow_board', {
      action: 'request_stage',
      cardId: 'card-42',
      runId: 'run-9',
      stage: 'execute',
      plan: 'Implement step 1',
      testingMode: 'invalid',
      toolSummary: 'Request execute stage',
    }), guard);
    assert.ok(invalidTestingMode?.includes(RUN_GUARD_MARK));

    let wrongCard = decideAntigravityToolUse(agyEvent('mcp_agent-portal_workflow_board', {
      action: 'request_stage',
      cardId: 'card-999',
      runId: 'run-9',
      stage: 'execute',
      plan: 'Wrong card',
      toolSummary: 'Request execute stage',
    }), guard);
    assert.ok(wrongCard?.includes(RUN_GUARD_MARK));

    let lazyRead = decideAntigravityToolUse(agyEvent('call_mcp_tool', {
      ServerName: 'agent-portal',
      ToolName: 'workflow_board',
      Arguments: { action: 'get_board', toolSummary: 'Read board' },
    }), guard);
    assert.equal(lazyRead, null);

    let lazyWrite = decideAntigravityToolUse(agyEvent('call_mcp_tool', {
      ServerName: 'team-memory-google-docs',
      ToolName: 'edit_google_doc',
      Arguments: { documentId: 'doc-1', operations: [] },
    }), guard);
    assert.ok(lazyWrite?.includes(RUN_GUARD_MARK));
  });

  it('enforces readOnly audit runs, consultation boundaries, and refuses unmanaged native subagents', () => {
    let auditGuard = claudeRunGuard({ stage: 'audit', provider: 'antigravity', readOnly: true, workItemId: 'card-1' }, policy);
    assert.ok(decideAntigravityToolUse(agyEvent('write_file', { Path: '/tmp/work/x.js' }), auditGuard));
    assert.equal(decideAntigravityToolUse(agyEvent('run_command', { CommandLine: 'git diff --stat' }), auditGuard), null);
    assert.equal(decideAntigravityToolUse(agyEvent('run_command', { CommandLine: 'npm run build > /tmp/build.log' }), auditGuard), null);
    assert.equal(decideAntigravityToolUse(agyEvent('open_browser_url', { Url: 'http://127.0.0.1:1/' }), auditGuard), null);
    assert.ok(decideAntigravityToolUse(agyEvent('run_command', { CommandLine: 'pkill node' }), auditGuard));
    let research = claudeRunGuard({ stage: 'execute', provider: 'antigravity', readOnly: true, workItemId: 'card-1' }, policy);
    assert.ok(decideAntigravityToolUse(agyEvent('run_command', { CommandLine: 'touch /tmp/work/x' }), research));

    let executeGuard = claudeRunGuard({ stage: 'execute', provider: 'antigravity', workItemId: 'card-1' }, policy);
    for (let tool of ['invoke_subagent', 'define_subagent', 'run_workflow', 'browser_subagent', 'swarm', 'schedule']) {
      let refused = decideAntigravityToolUse(agyEvent(tool, { TypeName: 'self', Model: 'pro' }), executeGuard);
      assert.ok(refused?.includes(RUN_GUARD_MARK), `expected ${tool} to be refused`);
    }

    let advisory = claudeRunGuard({
      stage: 'consult',
      provider: 'antigravity',
      consultation: { mode: 'advisory', resources: [], root: '/tmp/work' },
    }, policy);
    assert.ok(decideAntigravityToolUse(agyEvent('read_file', { Path: '/tmp/work/README.md' }), advisory));

    let investigative = claudeRunGuard({
      stage: 'consult',
      provider: 'antigravity',
      consultation: { mode: 'investigative', resources: ['projectFiles'], root: '/tmp/work' },
    }, policy);
    assert.equal(decideAntigravityToolUse(agyEvent('read_file', { Path: '/tmp/work/README.md' }), investigative), null);
    assert.ok(decideAntigravityToolUse(agyEvent('read_file', { Path: '/etc/passwd' }), investigative));
  });

  it('protects the internal hub directory and supports suspension control files', () => {
    let tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-guard-test-'));
    try {
      let hubDir = path.join(tmp, 'antigravity-hub-secret');
      fs.mkdirSync(path.join(hubDir, '.agents'), { recursive: true });
      let secretFile = path.join(hubDir, '.agents', 'mcp_config.json');
      fs.writeFileSync(secretFile, '{"secret":"x"}');
      let realSecretFile = fs.realpathSync(secretFile);

      let controls = antigravityRunControls(
        claudeRunGuard({ stage: 'execute', provider: 'antigravity', workItemId: 'card-1' }, policy),
        { hubDir },
      );
      let guardJson = controls.env.AGENT_POOL_RUN_GUARD;

      let readHub = antigravityHookResponse(JSON.stringify(agyEvent('read_file', { Path: realSecretFile })), guardJson);
      assert.equal(readHub.decision, 'deny');
      assert.match(readHub.reason, /internal Agent Pool hub directory/);

      let catHub = antigravityHookResponse(JSON.stringify(agyEvent('run_command', { CommandLine: `cat ${hubDir}/.agents/mcp_config.json` })), guardJson);
      assert.equal(catHub.decision, 'deny');

      let controlFile = path.join(tmp, 'suspend.json');
      fs.writeFileSync(controlFile, JSON.stringify({ reason: 'owner paused' }));
      let suspendControls = antigravityRunControls(
        claudeRunGuard({ stage: 'execute', provider: 'antigravity', workItemId: 'card-1' }, policy),
        { hubDir, controlFile },
      );
      let suspended = antigravityHookResponse(
        JSON.stringify(agyEvent('read_file', { Path: '/tmp/work/a.js' })),
        suspendControls.env.AGENT_POOL_RUN_GUARD,
      );
      assert.deepEqual(Object.keys(suspended).sort(), ['decision', 'reason']);
      assert.equal(suspended.decision, 'deny');
      assert.match(suspended.reason, /owner paused/);
      assert.ok(fs.existsSync(`${controlFile}${SUSPEND_REACHED_SUFFIX}`));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('marks subagent events with agent_id when conversationId differs from rootConversationId', () => {
    let normalized = normalizeAntigravityToolEvent(agyEvent('read_file', { Path: '/tmp/work/a.js' }, {
      conversationId: 'conv-child',
      rootConversationId: 'conv-root',
    }));
    assert.equal(normalized.agent_id, 'conv-child');
    assert.equal(normalized.tool_name, 'Read');
  });
});

describe('antigravity runner MCP hub, guard hooks, stats, and model observation', () => {
  let oldPath;
  let oldPortalConfigDir;
  let oldPortalMcpUrl;
  let tmpDir;
  let capturedFile;

  beforeEach(() => {
    oldPath = process.env.PATH;
    oldPortalConfigDir = process.env.PORTAL_CONFIG_DIR;
    oldPortalMcpUrl = process.env.PORTAL_MCP_URL;
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'antigravity-runner-guard-'));
    capturedFile = path.join(tmpDir, 'captured.json');
    process.env.PORTAL_CONFIG_DIR = tmpDir;
    process.env.PORTAL_MCP_URL = 'http://127.0.0.1:48371/mcp';
    process.env.AGY_CAPTURED_FILE = capturedFile;
    process.env.PATH = `${tmpDir}${path.delimiter}${oldPath}`;
  });

  afterEach(() => {
    process.env.PATH = oldPath;
    delete process.env.AGY_CAPTURED_FILE;
    if (oldPortalConfigDir === undefined) delete process.env.PORTAL_CONFIG_DIR;
    else process.env.PORTAL_CONFIG_DIR = oldPortalConfigDir;
    if (oldPortalMcpUrl === undefined) delete process.env.PORTAL_MCP_URL;
    else process.env.PORTAL_MCP_URL = oldPortalMcpUrl;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  function writeFakeAgy(scriptBody) {
    let file = path.join(tmpDir, 'agy');
    fs.writeFileSync(file, `#!/usr/bin/env node\n${scriptBody}\n`);
    fs.chmodSync(file, 0o755);
  }

  it('installs per-run authenticated MCP config and PreToolUse hook via --add-dir, cleans up, and counts guard refusals', async () => {
    writeFakeAgy(`
const fs = require('node:fs');
const path = require('node:path');
const args = process.argv.slice(2);
const addDirIdx = args.indexOf('--add-dir');
const hubDir = addDirIdx >= 0 ? args[addDirIdx + 1] : null;
const settingsIdx = args.indexOf('--settings');
const settings = settingsIdx >= 0 ? JSON.parse(args[settingsIdx + 1]) : null;
const mcpConfig = hubDir ? JSON.parse(fs.readFileSync(path.join(hubDir, '.agents', 'mcp_config.json'), 'utf8')) : null;
const hooksConfig = hubDir ? JSON.parse(fs.readFileSync(path.join(hubDir, '.agents', 'hooks.json'), 'utf8')) : null;
fs.writeFileSync(process.env.AGY_CAPTURED_FILE, JSON.stringify({
  args,
  hubDir,
  settings,
  mcpConfig,
  hooksConfig,
  runGuardEnv: process.env.AGENT_POOL_RUN_GUARD ? JSON.parse(process.env.AGENT_POOL_RUN_GUARD) : null,
}));
const cid = 'agy-conv-guarded';
console.log(JSON.stringify({ event: 'init', conversation_id: cid, init: { model: 'gemini-4-neon-high', cwd: process.cwd(), tools: [] } }));
console.log(JSON.stringify({
  event: 'step_update',
  step_update: {
    conversation_id: cid,
    step_index: 1,
    state: 'ERROR',
    step_type: 'tool',
    tool_name: 'write_file',
    tool_info: {
      name: 'write_file',
      parameters: { Path: '/tmp/x' },
      error: { type: 'TOOL_ERROR', message: 'tool call denied by pre-tool hook: [agent-pool run guard] Write refused.' },
    },
  },
}));
console.log(JSON.stringify({
  event: 'result',
  result: {
    conversation_id: cid,
    status: 'SUCCESS',
    response: 'planned cleanly\\n',
    duration_seconds: 1.5,
    num_turns: 1,
    usage: { input_tokens: 100, output_tokens: 25, thinking_tokens: 10, cache_read_tokens: 40, total_tokens: 125 },
  },
}));
`);
    let { runAntigravityStreaming } = await import('../src/runner/antigravity-runner.js');
    let guard = claudeRunGuard({ stage: 'orchestrate', provider: 'antigravity', workItemId: 'card-10' });
    let result = await runAntigravityStreaming({
      prompt: 'Plan card 10',
      cwd: tmpDir,
      model: 'gemini-4-neon-high',
      approvalMode: 'yolo',
      chat_id: 'chat-10',
      taskSecret: 'secret-token-10',
      route: { provider: 'antigravity', model: 'gemini-4-neon-high', tier: 'architecture' },
      runGuard: guard,
      timeout: 10,
    });

    assert.equal(result.exitCode, 0);
    assert.equal(result.sessionId, 'agy-conv-guarded');
    assert.equal(result.response, 'planned cleanly');
    assert.equal(result.stats.tokens.total, 125);
    assert.equal(result.stats.tokens.cacheRead, 40);
    assert.equal(result.stats.tokens.reasoning, 10);
    assert.equal(result.stats.observed.initModel, 'gemini-4-neon-high');
    assert.deepEqual(result.stats.observed.models, ['gemini-4-neon-high']);
    assert.equal(result.stats.guard.refused, 1);
    assert.equal(result.toolResults.length, 1);
    assert.equal(result.toolResults[0].status, 'error');
    assert.match(result.toolResults[0].output, /\[agent-pool run guard\]/);

    let captured = JSON.parse(fs.readFileSync(capturedFile, 'utf8'));
    assert.ok(captured.hubDir.includes('antigravity-hub-'));
    assert.equal(fs.existsSync(captured.hubDir), false, 'temporary hub dir must be cleaned up on close');
    assert.equal(captured.mcpConfig.mcpServers['agent-portal'].serverUrl, 'http://127.0.0.1:48371/mcp?chatId=chat-10');
    assert.equal(captured.mcpConfig.mcpServers['agent-portal'].headers['X-Agent-Portal-Task-Secret'], 'secret-token-10');
    assert.equal(captured.mcpConfig.mcpServers['agent-portal'].tools.workflow_board.eager, true);
    assert.ok(captured.hooksConfig['agent-pool-guard'].PreToolUse[0].hooks[0].command.includes('antigravity-run-guard.js'));
    assert.ok(captured.settings.permissions.deny.includes('write_file(*)'));
    assert.ok(captured.settings.permissions.deny.some(rule => rule.startsWith('read_file(') && rule.includes('antigravity-hub-')));
    assert.equal(captured.runGuardEnv.hubDir, path.resolve(captured.hubDir));
    assert.ok(captured.args.includes('--dangerously-skip-permissions'));
  });

  it('stops a run immediately when init reports an unauthorized model', async () => {
    writeFakeAgy(`
const cid = 'agy-conv-bad-model';
console.log(JSON.stringify({ event: 'init', conversation_id: cid, init: { model: 'claude-opus-4-6-thinking', cwd: process.cwd(), tools: [] } }));
setTimeout(() => {}, 5000);
`);
    let { runAntigravityStreaming } = await import('../src/runner/antigravity-runner.js');
    let result = await runAntigravityStreaming({
      prompt: 'Run low model',
      cwd: tmpDir,
      model: 'gemini-4-neon-low',
      approvalMode: 'yolo',
      route: { provider: 'antigravity', model: 'gemini-4-neon-low', tier: 'routine' },
      runGuard: claudeRunGuard({ stage: 'execute', provider: 'antigravity', workItemId: 'card-11' }),
      timeout: 5,
    });

    assert.equal(result.routeViolation?.reason, 'model_unauthorized');
    assert.equal(result.routeViolation?.model, 'claude-opus-4-6-thinking');
  });

  it('uses --dangerously-skip-permissions with write_file(*) deny for guarded read-only audit runs in plan mode', async () => {
    writeFakeAgy(`
const fs = require('node:fs');
const args = process.argv.slice(2);
const settingsIdx = args.indexOf('--settings');
fs.writeFileSync(process.env.AGY_CAPTURED_FILE, JSON.stringify({
  args,
  settings: settingsIdx >= 0 ? JSON.parse(args[settingsIdx + 1]) : null,
}));
const cid = 'agy-conv-audit';
console.log(JSON.stringify({ event: 'init', conversation_id: cid, init: { model: 'gemini-4-neon-high', cwd: process.cwd(), tools: [] } }));
console.log(JSON.stringify({ event: 'result', result: { conversation_id: cid, status: 'SUCCESS', response: 'audit ok\\n', num_turns: 1 } }));
`);
    let { runAntigravityStreaming } = await import('../src/runner/antigravity-runner.js');
    let result = await runAntigravityStreaming({
      prompt: 'Audit diff',
      cwd: tmpDir,
      model: 'gemini-4-neon-high',
      approvalMode: 'plan',
      route: { provider: 'antigravity', model: 'gemini-4-neon-high', tier: 'architecture' },
      runGuard: claudeRunGuard({ stage: 'audit', provider: 'antigravity', readOnly: true, workItemId: 'card-12' }),
      timeout: 10,
    });
    assert.equal(result.exitCode, 0);
    let captured = JSON.parse(fs.readFileSync(capturedFile, 'utf8'));
    assert.ok(captured.args.includes('--dangerously-skip-permissions'));
    assert.ok(captured.settings.permissions.deny.includes('write_file(*)'));
  });
});

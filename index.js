#!/usr/bin/env node

/**
 * Agent Pool MCP Server — Entry Point
 *
 * Multi-agent task delegation and orchestration via Antigravity CLI.
 * Supports CLI modes: --check, --init, --version, --help.
 *
 * @module agent-pool
 */

import { handleCli, PACKAGE_JSON, validateStartup } from './src/cli.js';

// CLI mode: --check, --init, --version, --help
if (handleCli(process.argv)) {
  // CLI command handled, don't start MCP server
} else {
  // MCP server mode
  startServer();
}

async function startServer() {
  // Warn if prerequisites are missing (don't exit — let the agent handle it)
  validateStartup();

  // Installation profile: keep this worker's CLI homes and portal state apart.
  const { applyInstallationProfile } = await import('./src/runner/installation-profile.js');
  const profile = applyInstallationProfile(process.env);
  if (profile.root) console.error(`[agent-pool] installation profile ${profile.root}`);

  // Import MCP deps only when starting server
  const { StdioServerTransport } = await import('@modelcontextprotocol/sdk/server/stdio.js');
  const { createServer } = await import('./src/server.js');

  let { addShutdownHook, killAll } = await import('./src/runner/process-manager.js');
  let { getBoardStore, sweepOwnedBoards } = await import('./src/tools/board-store.js');
  let finishBoards = reason => {
    try {
      sweepOwnedBoards(`server shutdown: ${reason}`);
      return true;
    } catch (error) {
      console.error('[agent-pool] Failed to close delegation boards:', error);
      return false;
    }
  };
  addShutdownHook(finishBoards);
  getBoardStore(process.cwd());

  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[agent-pool] MCP server v${PACKAGE_JSON.version} started`);

  let shutdown = reason => {
    killAll();
    process.exit(finishBoards(reason) ? 0 : 1);
  };
  process.stdin.once('close', () => shutdown('stdin closed'));
  process.once('SIGHUP', () => shutdown('SIGHUP'));
}

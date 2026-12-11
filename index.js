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

  // Register SIGTERM/SIGINT handlers for process cleanup; they also fail this
  // process's own running board nodes.
  const { addShutdownHook } = await import('./src/runner/process-manager.js');
  const boardStore = await import('./src/tools/board-store.js');
  addShutdownHook((signal) => {
    boardStore.sweepStaleRunning(process.cwd(), `server shutdown: ${signal}`, { scope: 'self' });
  });

  // Recover stale running nodes from a previous process before accepting work.
  try {
    const { sweepStaleRunning } = await import('./src/tools/board-store.js');
    const swept = sweepStaleRunning(process.cwd());
    if (swept > 0) console.error(`[agent-pool] recovered ${swept} stale running task(s)`);
  } catch (error) {
    console.error('[agent-pool] stale sweep failed:', error.message);
  }

  const server = createServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`[agent-pool] MCP server v${PACKAGE_JSON.version} started`);

  let shuttingDown = false;
  async function shutdown(reason) {
    if (shuttingDown) return;
    shuttingDown = true;
    console.error(`[agent-pool] shutting down: ${reason}`);
    try {
      const { killAll } = await import('./src/runner/process-manager.js');
      killAll();
    } catch {}
    try {
      const { sweepStaleRunning } = await import('./src/tools/board-store.js');
      sweepStaleRunning(process.cwd(), `server shutdown: ${reason}`, { scope: 'self' });
    } catch {}
    process.exit(0);
  }

  process.stdin.on('close', () => { shutdown('stdin closed'); });
  process.on('SIGHUP', () => { shutdown('SIGHUP'); });
}

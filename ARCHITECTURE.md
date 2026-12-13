## Architecture

```
index.js                    ← Entry point (stdio transport)
bench/                      ← Shturman Phase-0 benchmark harness
policies/                   ← Tool restriction policies (YAML)
├── read-only.yaml
└── safe-edit.yaml
skills/                     ← Built-in agent skills (Markdown)
├── code-reviewer.md
├── doc-fixer.md
├── orchestrator.md
└── test-writer.md
src/
├── cli.js                  ← CLI commands (--check, --init, --help)
├── server.js               ← MCP server setup + tool routing
├── tool-definitions.js     ← Tool schemas (JSON Schema)
├── tools/
│   ├── consult.js          ← Peer review via Antigravity CLI
│   ├── results.js          ← Task store + result formatting (TTL cleanup, ring buffer)
│   └── skills.js           ← 3-tier skill management (project/global/built-in)
├── runner/
│   ├── antigravity-runner.js   ← Spawns the Antigravity (agy) CLI, streams output
│   ├── claude-runner.js        ← Spawns Claude Code CLI with MCP config
│   ├── codex-runner.js         ← Spawns Codex CLI, normalizes its JSON events
│   ├── config.js               ← Config loader (local/SSH runners, limits, defaults)
│   ├── history-cleanup.js      ← Deletes old OpenCode sessions at startup
│   ├── installation-profile.js ← Separate CLI home folders per installation
│   ├── kimi-runner.js          ← Spawns Kimi CLI, normalizes thinking effort
│   ├── model-pool-provider.js  ← Model-pool gateway exposed to OpenCode as provider
│   ├── opencode-runner.js      ← Spawns OpenCode CLI, normalizes its events
│   ├── process-error.js        ← Bounded, ANSI-stripped error text from stderr
│   ├── process-manager.js      ← PID tracking, system load awareness, group kill
│   ├── provider-config.js      ← Per-provider temp config and env overrides
│   ├── provider-registry.js    ← Valid provider allow-list and CLI binaries
│   ├── slot-ledger.js          ← Cross-process spawn capacity ledger with leases
│   ├── ssh.js                  ← Shell escaping, remote PID tracking
│   ├── task-secret-store.js    ← Hashed per-task secret to verified slug map
│   ├── timeout-manager.js      ← Soft and hard timeout watchdog for spawned processes
│   └── url-resolver.js         ← Finds the portal MCP URL (env, gateway, fallback)
└── scheduler/
    ├── cron.js             ← Minimal cron expression parser (zero-dependency)
    ├── daemon.js           ← Detached daemon: schedule ticks + pipeline lifecycle
    ├── pipeline.js         ← Pipeline CRUD, run state, signals, bounce-back
    └── scheduler.js        ← Schedule management + daemon spawning
```

### Bench Harness

`bench/` contains the Shturman Phase-0 experiment runner. It is standalone from MCP tool routing:
OpenRouter requests are made directly from the CLI, unit tests use a mock transport, and raw run output
defaults to `~/.agent-portal/bench/shturman/`.

### Process Management
- **Detached Spawn**: Workers are spawned in their own process groups.
- **TTL Cleanup**: Completed task results are purged from memory after 10 minutes.
- **Live Events**: Progress polling uses a ring buffer to show the latest activity without overwhelming context.
- **Depth Tracking**: Nested orchestration support with optional `AGENT_POOL_MAX_DEPTH` limit.
- **Adaptive Polling**: Pipeline daemon uses 3s intervals when active, 30s when idle.
- **File-Based Communication**: Pipeline agents communicate through `.agent-portal/runs/` JSON files — each Antigravity process has its own MCP server instance but shares state via filesystem.

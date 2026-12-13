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
│   ├── config.js           ← Runner config loader (local/SSH)
│   ├── antigravity-runner.js ← Process spawning (stdout/JSON, depth tracking)
│   ├── process-manager.js  ← PID tracking, system load awareness, group kill
│   └── ssh.js              ← Shell escaping, remote PID tracking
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

### Resource policy and launch checks
- **Policy source**: `runner/model-routing.js` defines and reads the resource policy (`agentPortal.modelRouting` over built-in defaults) on every call; no cached copy.
- **One decision point**: the Portal resolves the layered policy and sends the resolved route. Agent Pool enforces it mechanically (`runner/execution-route.js`): enabled provider, exact model of the declared tier, ceilings and authorization, tool ceiling, hard limit, consultations. Pool-direct launches (`consult_peer`, schedules, pipeline steps, MCP callers without a route) take the global stage entry of the same policy and pass the same check.
- **Every attempt**: `runner/launch-preflight.js` runs before each launch, fallback attempt, retry and resume, together with the provider availability record (`runner/provider-availability.js`: API-key login, paid overage, rejected usage window). Host admission refuses the same records.
- **Observed model**: after each Claude Code run the reported models are compared with the route (`stats.routeCheck`); `observedModel.onMismatch` decides between recording an alert and failing the run.

### Process Management
- **Detached Spawn**: Workers are spawned in their own process groups.
- **TTL Cleanup**: Completed task results are purged from memory after 10 minutes.
- **Live Events**: Progress polling uses a ring buffer to show the latest activity without overwhelming context.
- **Depth Tracking**: Nested orchestration support with optional `AGENT_POOL_MAX_DEPTH` limit.
- **Adaptive Polling**: Pipeline daemon uses 3s intervals when active, 30s when idle.
- **File-Based Communication**: Pipeline agents communicate through `.agent-portal/runs/` JSON files — each Antigravity process has its own MCP server instance but shares state via filesystem.

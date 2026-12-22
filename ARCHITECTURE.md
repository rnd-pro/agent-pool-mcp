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
│   ├── consult.js          ← Peer consultation: advisory, investigative or review (read-only)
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
- **Observed model**: `runner/model-watch.js` judges every model a Claude Code run reports as it appears, on every launch path (delegate, consult, schedules, pipeline steps). An unauthorized model (premium, above the route's tier, unknown, or any other model with `observedModel.deviations: 'none'`) stops the run at once and fails the task without a fallback profile. An allowed deviation (a known model at or below the route's tier, or one in `observedModel.allowedModels`) takes `observedModel.onMismatch`: record an alert or fail. The check, with the requested and actual models, is kept as `routeCheck` on the result, the schedule result and the pipeline step.
- **Timeouts**: the soft and hard limits count from the process start. A wait for capacity before it is not part of them. A waiting `consult_peer` (and the Portal's `request_consultation`) waits for its verdict up to the ceiling plus a margin. The soft limit is an inactivity limit: the caller gets the partial answer and the run goes on. The hard limit is an inactivity limit too: a process with no stdout for `min(soft × hardTimeoutMultiplier, hard)` seconds is stopped, and so is one that reaches the ceiling `hard × hardTimeoutMultiplier`, whichever comes first. Each output chunk resets the inactivity limit, so a run that still progresses is not stopped before the ceiling. The stop is recorded as `stopped` on the run's result and on the task in `list_tasks` (`reason` `inactivity` or `ceiling`, `limitSeconds`, `elapsedSeconds`), and the task's error names it (`runner/timeout-manager.js`, shared by every runner). Every runner caps its hard limit at the route's hard limit (`withRouteHardLimit`, `runner/config.js`), so the ceiling the watchdog enforces is the one the route records.
- **Delegation limits**: `runner/delegation-limits.js` holds the defaults and merge of `modelRouting.delegation` (a project only lowers them) and marks each limit enforced or enforced at launch only. `consult_peer` with `parent_task_id` runs as a child of the initiator's task, adds its API-equivalent estimate there, and is refused from a consultation, past `maxConsultations` per initiator or past `maxSpendUsd` of their recorded estimate; with `wait` it returns the verdict to the caller.
- **Consultation modes**: `runner/consultation-modes.js` resolves the mode and readable resources of one consultation from `modelRouting.consultations`: global, project, role and stage layers, then the initiator's task scope (`consultation` of its work item), then the request. Each layer only narrows the modes and resources; `enabled: false` on any layer turns consultations off. `advisory` (default) runs without tools; `investigative` and `review` read `teamMemory` (hub reads within the initiator's task scope), `projectFiles` (under the checkout), `projectGraph` and `git`. The run guard enforces the grant at the tool boundary (`runner/consultation-guard.js`, `--tools` and the PreToolUse hook): no writes, no writing shell commands, no tracker or board control, no reads outside the granted resources. The verdict, the mode and the route the peer ran on return to the initiator, which decides.
- **Reported USD figures**: a run's `cost` is the CLI's `total_cost_usd`, an API-equivalent estimate, not a charge. The run summary writes it as `- API-equivalent estimate: $X`, and the Portal reads that line.
- **Native sub-agents or a managed child**: the run guard hook admits a native sub-agent call only when it keeps the run's guarantees (`runner/subagent-routing.js`): an allowed agent type, a model within the `nativeSubagents` tier, at most `maxPerRun` starts per run (atomic slot files in a per-run temporary folder, removed when the run ends). Other calls are refused with the hint to delegate a managed Claude Code child through the Portal. The run's stats report each sub-agent call as a node (`subagentItems` in `runner/claude-usage.js`: agent type, task description and tokens, at most 20).

### Admission queue
- **One durable queue**: `delegate_task` and `consult_peer` ask `runner/admission-queue.js`, which reserves a slot in the slot ledger (`runner/slot-ledger.js`, a cross-process lock and `slots.json`) atomically against the actual host load and the configured limit. The pipeline daemon counts the ledger's slots in its own admission. No worker resource estimate is needed.
- **Order and fairness**: waiters are ordered by priority, then by the running count of their project (the project with fewer running agents goes first), then by arrival. A quota wait (provider cooldown) does not hold a place.
- **Who keeps the wait**: a caller with its own durable queue (the Portal board, which passes `admission_id`, `admission_project` and `admission_priority`) gets a structured refusal and retries; its waiter entry expires unless refreshed. A direct caller's task waits in Agent Pool: its launch spec is kept in `waiting-tasks/` beside the ledger and adopted again after a restart.
- **Waking**: a released slot wakes the waiters in this process at once; host recovery is caught by a periodic recheck. No model call is made while waiting.
- **Results**: a finished task's result is written to `results/` beside the ledger before the caller is notified (`runner/result-store.js`) and is answered after a restart.
- **Boundary**: Agent Pool owns the capacity queue, process lifecycle and slots. The Portal owns workflow order (dependencies, priority inheritance, board modes) and its gates; it never starts a second admission path.

### Operation leases
- **One authority**: the heavy work of agents and scripts (tests, builds, installs, browsers, renders, dev servers) asks for an operation lease in the same slot ledger and lock as agent slots (`operations/`). `agent-pool op run|status|cancel|attach` is the shell entry; it has no model in its loop.
- **Resource vectors**: a lease asks for CPU cores (internal parallelism included), memory, a GPU share, disk writes and exclusive keys (`browser:shared` for the one shared browser). Profiles (light-test, heavy-test, build, browser, install, render, dev-server) and the host budget (reserve, light lane, aging) come from `agentPortal.hostResources`, edited in the Portal's resource editor.
- **Admission**: all or nothing in one ledger step against measured load, memory, pressure, swap, GPU and disk (`operations/host-signals.js`). A missing signal falls back to reservation accounting and is named in the wait (`metric_unknown:<dimension>`). There is no fixed count of heavy operations. Order: nested work, then priority raised by waiting (aging), then the project with the smaller share, then age; a head waiter past the aging limit blocks backfill that would take what it needs. Light operations use a bounded light lane.
- **Durability**: a request is a durable waiter with an idempotency key; a repeat waits for or returns the same operation, and a waiter whose process ended is kept for adoption by the same key. The holder heartbeats. A holder that is gone (PID, start time and program name, never the PID alone) or silent for three heartbeats releases its lease, unless its process tree still runs: the lease is then `orphaned` and keeps its resources until that tree ends or an explicit cancel stops it.
- **Clocks and cleanup**: queue, execution and cleanup are timed apart; the execution limit counts from the process start. On exit, timeout or cancel, only the owned tree is signalled (its process group and the descendants seen while it ran, each checked by start identity). A shared service (`--share`) is stopped only after its last consumer and, for a `task` lifetime, an idle timeout; a `manual` one never automatically.
- **History**: a bounded history beside the ledger records queue, execution and cleanup times, exit reason, peak RSS and CPU and sampling gaps, with a short label and the program name, never a command line or environment.
- **Host budget** applies the [manual share](GUIDE.md#capacity) to both operation lanes after reserves and to the agent limit derived from the measured CPU and memory headroom (`agentPortal.hostResources.agentAdmission`: `memory` by default, `cpu` also caps it at half the CPUs). The scheduler reads changes at admission. An oversized operation can take the whole share when physical headroom permits. Disk accounting covers expected writes and free space. Existing grants and reservations remain in the shared ledger until release.
- **Claude Code runs**: with `agentPortal.hostResources.shellOperations: "require"` the run guard hook refuses unwrapped heavy shell commands with the `op run` command to use. The hook sees the command text only; a script that starts a browser or a build inside itself is not recognized.

### Team instructions and run context
- **Source**: the Portal prepares the role prompt (`system_prompt`), the team instructions (`team_instructions`) and the run context (`run_context`) from Team Memory and the current policy at every intake, including a resumed session. Agent Pool passes them through unchanged. Claude Code receives them as `--append-system-prompt` with `--system-prompt-snapshot off`. Otherwise it would replay the system prompt recorded at the conversation's first request on every resume. With the snapshot off, each invocation, `--resume` included, sends the current text, and the conversation history cannot replace it. Other CLIs get them as a prompt prefix.
- **Local fallback**: without `team_instructions`, a run falls back to `context/team/team-rules.md` in the Portal settings folder. The prompt marks this text as `[LOCAL FALLBACK, not from Team Memory]`.
- **Read-only guard**: `read_only` on a launch, or a stage listed in `modelRouting.readOnlyStages` (empty by default), runs Claude Code without the editing tools. The hook refuses edits, MCP writes and shell commands that are neither reads nor checks (`runner/read-only-shell.js`: tests, lint, type checks, git reads, Project Graph reads; no redirections). An audit's shell is open, so it can build, test, probe a browser and write temporary files, and it may use Write outside the checkout; it starts in the highest permission mode its tool ceilings allow, whatever mode the card or group asks for. A command can still write to the checkout: the Portal's worktree check is the backstop. The route records `readOnly`.
- **Process protection** (`runner/process-guard.js`): every guarded run refuses a `kill` of the Portal's desktop app, a backend, their children or another run, a `kill` whose target is looked up by port or name, and `pkill`, `killall` and `fuser -k`. OpenCode gets the same rules as launch-time permission patterns in its execute and read-only runs. Only the command text is judged: a script that signals by itself, a PID read from a file, and a provider without the hook (Kimi) are not covered.
- **Google access**: with the Portal's agent scope on, every run refuses shell commands that reach Google directly (API hosts, client libraries, Google CLIs) and any shell command or MCP call naming a denied file, the task trackers included, and starts without the profile's Google credentials (`runner/agent-access.js`). A script on disk that calls Google itself is not recognized: measured only.
- **Suspension**: `suspend_task` asks a running task to stop at its next safe checkpoint. The hook refuses the next tool call before it starts and ends the turn, so no tool is cut off and the session stays resumable; the result carries `suspended`. A request can be withdrawn (`release`) until it is reached (`runner/run-controls.js`).
- **Live wakes**: `wake_task` delivers a message to a running task's main agent with its next allowed tool call: the hook adds it as `additionalContext` and marks it delivered; a sub-agent call never takes it. Repeating a `wake_id` reports delivery without sending twice, and wakes not taken when the run ends are cleared (`runner/run-wakes.js`).
- **Stage guard**: orchestrate stages may still read Team Memory through the hub's read-only Google tools (`google_docs_*`, `google_drive_*`, `google_sheets_*`). The hook refuses their write tools like every other write.
- **Git history guard**: a workflow worker (an execute or audit stage, or any run on a workflow card) refuses shell git commands that write history (commit, push, merge, rebase, reset, revert, tag, pull, am, cherry-pick, update-ref), so a commit goes through the Portal's commit gate only (`runner/read-only-shell.js`, `gitHistoryWrite`). The guard sets `workerRun`, and the Bash hook is installed for those runs only. Claude Code and Codex runs carry this hook: Claude through its `--settings`, Codex through its hook configuration (`runner/codex-run-guard.js`, the same rules; the invocation passes `--dangerously-bypass-hook-trust` because the hook command is Agent Pool's own, verified with Codex CLI 0.177.1). OpenCode uses process-local permission rules to deny Git history writes. Agent Pool installs no pre-tool hook for the Kimi and Antigravity runners, so it refuses them for the execute stage of a card before a process starts (`runner/worker-guard.js`, refusal reason `unguarded_worker`, the card waits for a provider decision). Their audit runs are not refused and are not covered by this hook. The project orchestrator's `commit_review` and `commit_card` pass the run guard only for the card named by the task scope's `commitDecisionCardId`, which is set while that card waits for its commit decision (`isCommitDecisionCall`). The orchestrator's `workflow_board` `transition` of its own run card passes too (`isOwnCardTransitionCall`), except with `force`, which would skip the card's active-run check.

### Session reporting
- **Launch**: a resumed run reports its session id when it spawns; a new run reports the id its stream names (Claude Code: the preset id at spawn, then its init event; Codex: the thread id). Kimi, OpenCode and Antigravity report the id the stream carries. Each id is sent to its task when it differs from the id last reported (`tools/results.js`, `setTaskSessionId`).
- **Missing transcript**: a Claude Code, Codex or Antigravity resume whose session has no transcript starts one fresh session under a new id and records a `[RECOVER]` event (`runner/missing-session.js`). The fresh run sends `fallback_prompt` when the caller gives one, otherwise `prompt`; the Portal sends the full brief there, because a resume sends only a delta. A provider switch that drops the session sends the same brief. Kimi and OpenCode have no such fallback: their CLIs are not installed on the verification host, so no missing-session signal was measured.

### Process Management
- **Detached Spawn**: Workers are spawned in their own process groups.
- **TTL Cleanup**: Completed task results are purged from memory after 10 minutes.
- **Live Events**: Progress polling uses a ring buffer to show the latest activity without overwhelming context.
- **Depth Tracking**: Nested orchestration support with optional `AGENT_POOL_MAX_DEPTH` limit.
- **Adaptive Polling**: Pipeline daemon uses 3s intervals when active, 30s when idle.
- **File-Based Communication**: Pipeline agents communicate through `.agent-portal/runs/` JSON files — each Antigravity process has its own MCP server instance but shares state via filesystem.

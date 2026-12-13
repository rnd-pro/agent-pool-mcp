# Agent Pool MCP Usage Guide
A comprehensive, LLM-optimized guide to using agent-pool tools effectively for parallel work, pipelines, scheduling, and more.

## Delegation
Delegate tasks through resource groups. Use `delegate_task` for code changes, `delegate_task_readonly` for analysis. Both return task_id immediately — poll with `get_task_result`.

**Example:**
delegate_task({ resource_group: "implementation", prompt: "Add JSDoc to all functions in src/", cwd: "/project", timeout: 300 })
// Returns: { task_id: "abc-123" }
// Check: get_task_result({ task_id: "abc-123" })

## Capacity
Every agent start passes one host admission (`src/runner/host-admission.js`): the provider's 429 cooldown, `limits.maxConcurrent`, host memory and CPU (1-minute load per CPU from 1.5 refuses), and an agent limit derived from the load (half the CPUs on an idle host, down to 1 as the load per CPU rises from 1.0 to 1.5). A refused start is a wait, not a failure: `delegate_task` still returns the task id and the task starts by itself when the host admits it (its events say why it waits). Callers that keep their own queue pass `wait_for_capacity: false` (or a board `admission_id`) and get `structuredContent.admission` with `reason` and, for a cooldown, `until`. `consult_peer`, pipeline steps and scheduled runs wait the same way. `AGENT_POOL_ADMISSION=off` disables the host checks.

## Providers and models
Only enabled providers run: `agentPortal.providers = { enabled: [...], default }` in the Portal config (`agent-portal.json`), or `AGENT_POOL_PROVIDERS` (comma list, first is the default). Built in: Claude Code only. A disabled provider is refused on every path (delegate, groups and their fallback profiles, `consult_peer`, schedules, pipeline steps, host admission) and is never a fallback. The default provider is always an enabled one.

Every run gets an exact model from the routing policy (`src/runner/model-routing.js`): the `stage` (orchestrate, execute, audit, publish, context, consult, schedule, pipeline; default delegate) or the agent role names a tier (routine, planning, architecture), `complexity` (low, normal, high) moves it one step, and `models[provider][tier]` names the model (Claude: Haiku routine, Sonnet planning and architecture). `model` overrides it; `escalation: { steps | tier, reason }` raises it with a recorded reason. The tier guard refuses a model above `maxTier` without an authorization record, and a premium model (Opus) unless the installation sets `allowPremium` and the task carries `{ approvedBy, reason }`. Deterministic operations (close, classify, commit, merge, ...) run no model. Override the policy with `agentPortal.modelRouting` or `AGENT_POOL_MODEL_ROUTING` (JSON). The decision (`provider`, `model`, `tier`, `source`, `reason`) is on the task and in `structuredContent.routing`; a refusal is a hard error (`structuredContent.routing.refused`), not a capacity wait.

Inside a Claude Code run the same policy governs Claude Code's own delegation and tools (`src/runner/claude-run-guard.js`), through per-run flags and environment only (the user's Claude Code settings are not touched):
- Native sub-agents (the Agent tool, built-in Explore and Plan included) stay allowed. They run on the exact model of `nativeSubagents.tier` (default routine, never above `maxTier`; `CLAUDE_CODE_SUBAGENT_MODEL` with `CLAUDE_CODE_SUBAGENT_MODEL_FORCE`, so no agent definition or Agent call can pick another model), at most `nativeSubagents.maxConcurrent` at once (default 2), and a PreToolUse hook refuses a new one while the host is constrained (`nativeSubagents.admission`). Claude Code's helper model is that model too. Their tokens are in the run's `stats.subagents`, with the policy model.
- Stages in `orchestrateOnlyStages` (default orchestrate and scope) plan and delegate: the file-writing tools are removed from the run, and the hook refuses them and any shell command that is not read-only, also inside sub-agents. The refusal tells the agent to answer with a plan or decompose. `stats.guard.refused` counts the refused calls.
- `stage_skills` adds skills of the stage, by name from the skill catalog, after the agent role's own skills; a missing skill refuses the run.

## Pipelines
Create multi-step pipelines with `create_pipeline`. Run them with `run_pipeline`. Steps are executed sequentially.

**Example:**
create_pipeline({ name: "Code Review", steps: [{ name: "Review", prompt: "Review code", skill: "code-reviewer" }] })
run_pipeline({ pipeline_id: "pipe-456" })

## Scheduling
Schedule tasks using cron expressions with `schedule_task`. Results are saved and can be checked with `get_scheduled_results`.

**Example:**
schedule_task({ prompt: "Daily backup", cron: "0 0 * * *", cwd: "/project" })
// Check: get_scheduled_results({ schedule_id: "sch-789" })

## Skills
Skills define the agent's role and rules. Use `list_skills` to see available skills. Activate a skill when delegating a task or creating a pipeline.

**Example:**
list_skills({ cwd: "/project" })
// Returns: ["code-reviewer", "test-writer"]
delegate_task({ resource_group: "review", prompt: "Review PR", skill: "code-reviewer", cwd: "/project" })

## Peer-Review
`consult_peer` runs a peer on an enabled provider (the default one unless `provider` names another enabled one) at the routing policy's `consult` tier and returns a structured verdict. For a group-based review, use `delegate_task_readonly` with `resource_group: "review"`.

**Example:**
delegate_task_readonly({
  resource_group: "review",
  cwd: "/project",
  prompt: "Context: Adding Redis cache. Proposal: Use ioredis library. Return verdict, risks, and suggested changes."
})
// Returns: { task_id: "peer-abc" }
// Check: get_task_result({ task_id: "peer-abc" })

## Sessions
Manage provider sessions. Use `session_id` with `delegate_task` when a provider supports resuming.

**Example:**
list_sessions({ cwd: "/project" })
delegate_task({ resource_group: "implementation", prompt: "Continue refactoring", session_id: "sess-xyz", cwd: "/project" })

## Groups
Create named agent groups with shared config. Groups are reusable presets — define runner, skill, and policy once, then delegate to the group by name. Use `count` to spawn multiple agents in parallel (fractal orchestration).

**Example:**
```
create_group({ name: "backend-team", profiles: [{ provider: "codex", model: "default", reasoningEffort: "high", serviceTier: "priority" }], runner: "remote", skill: "node-dev", policy: "safe-edit", max_agents: 3 })
create_group({ name: "qa-team", policy: "read-only", skill: "test-writer" })

// Spawn 2 agents from backend-team
delegate_to_group({ group: "backend-team", prompt: "Refactor auth module", count: 2 })
// Returns: [task_id_1, task_id_2]

// List groups
list_groups()
```

Groups persist to `.agent-portal/groups.json` and survive IDE restarts.
Codex profiles, direct delegations, schedules, and pipeline steps accept
`reasoningEffort` and `serviceTier`. Values are forwarded to the installed Codex
CLI, which remains the authority for model-specific validity.

## Messaging
Send structured data between agents or pipeline steps using `send_message` and `get_messages`. Messages are persisted as JSONL files in `.agent-portal/messages/`.

**Channel conventions:**
- `{run_id}` — broadcast to all steps in a pipeline run
- `{run_id}:{step_name}` — targeted to a specific step
- Any string — ad-hoc channel for custom messaging

**Example:**
```
// Step 1 sends analysis results to step 2
send_message({ channel: "abc123:review", payload: { issues: ["missing error handling", "no tests"] }, from: "analyzer" })

// Step 2 reads the results
get_messages({ channel: "abc123:review" })
// Returns: { messages: [...], count: 1 }

// Read and clear (consume mode)
get_messages({ channel: "abc123:review", clear: true })
```

Messages survive restarts. Concurrent writes are safe (JSONL + appendFile).

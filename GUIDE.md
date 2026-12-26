# Agent Pool MCP Usage Guide
A comprehensive, LLM-optimized guide to using agent-pool tools effectively for parallel work, pipelines, scheduling, and more.

## Delegation
Delegate tasks through resource groups. Use `delegate_task` for code changes, `delegate_task_readonly` for analysis. Both return task_id immediately — poll with `get_task_result`.

**Example:**
delegate_task({ resource_group: "implementation", prompt: "Add JSDoc to all functions in src/", cwd: "/project", timeout: 300 })
// Returns: { task_id: "abc-123" }
// Check: get_task_result({ task_id: "abc-123" })

By default, `get_task_result` returns the text report. Pass `format: "portal-session/v1"` to read `structuredContent` with `schema`, `taskId`, `status` and `result`. Only `done` and `error` carry settled result fields. Missing tasks report `unknown`. Treat responses and tool output as private content.

## Capacity
Every agent start passes host admission (`src/runner/host-admission.js`). It checks the provider's limits, `limits.maxConcurrent`, memory, CPU and the host budget. There is no fixed number of agents: the limit is what the measured CPU and memory headroom holds beyond the running agents, so it grows on an idle host. It drops toward one as the one-minute load per CPU rises from 1.0 to 1.5; at 1.5 new starts wait. An agent that just started is counted as one busy CPU and its expected memory for a minute, until the measurements show it, so a burst starts in waves. Set `agentPortal.hostResources.agentAdmission` to `cpu` to cap agents at half the CPUs as well.

Set `agentPortal.hostResources.budgetPercent` to a whole number from 0 to 100. Zero holds new agent starts and operation grants. Quiet (1–10%) allows one agent and one independent operation when resources permit. Above 10% the agent limit scales with safe host capacity, rounded down with a minimum of one when capacity exists. Full (100%, the default) uses the available headroom. Lowering the budget lets running work finish. `AGENT_POOL_ADMISSION=off` skips automatic agent host checks only at Full.

Provider waits are shared across workers using the same state directory and kept in `provider-availability.json` there. A limit the provider reports itself (a Claude Code `rate_limit_event`, the error event that ended a Codex, OpenCode, Antigravity or Kimi run) waits until the reset it names; without one it waits 5 minutes, up to an hour. A reset further away than the longest quota window is taken as unknown. Error text (stderr, quoted logs) only starts a short wait: its retry hint, 60 seconds without one, never more than 15 minutes (`AGENT_POOL_RATE_LIMIT_MAX_MS`), and the provider's next `allowed` report ends it. An overload (529) without a hint waits 1 minute and doubles with each repeat up to 15. A source line numbered 429 does not block work.

To end a wait by hand, remove the provider's entry from `provider-availability.json`. Waiting tasks start within a minute, waiting board cards within 15 minutes.

When capacity runs out, `delegate_task` returns the task id. The task starts automatically when capacity returns. Callers that keep their own queue pass `wait_for_capacity: false` or a board `admission_id` and get `structuredContent.admission` with `reason` and, for a cooldown, `until`. `consult_peer`, pipeline steps and scheduled runs wait the same way.

A missing provider CLI is refused at once with the reason `cli_missing`, before the host is asked, and leaves no task or waiter. A group is refused only when none of its profiles has a CLI. Agent Pool does not wait for the CLI in any tool, `consult_peer` included: the caller tries again, and each call looks the CLI up anew.

While a board admission is active, a repeat delegation with the same `admission_id` and project returns the existing task id. A different project cannot take over that reservation.

## Providers and models
Only enabled providers run: `agentPortal.providers = { enabled: [...], default }` in the Portal config (`agent-portal.json`), or `AGENT_POOL_PROVIDERS` (comma list, first is the default). Built in: Claude Code only. A run that may not write (audit, read-only, orchestrate-only, or approval mode `plan`) and the execute stage of a card start only on a provider that enforces it: Claude Code, Codex, OpenCode or Antigravity, not Kimi. Such a run skips other fallback profiles and waits for the reset instead. A disabled provider is refused on every path (delegate, groups and their fallback profiles, `consult_peer`, schedules, pipeline steps, host admission) and is never a fallback. The default provider is always an enabled one.

Every run gets an exact model from the resource policy (`src/runner/model-routing.js`, overridden by `agentPortal.modelRouting` or `AGENT_POOL_MODEL_ROUTING` as JSON, read on every launch). It is layered: global, project (`projects[id]`), role, stage and task, and a later layer overrides an earlier one only inside the ceilings (a project may lower `maxTier` or the tool ceiling, never raise them). The stage or role names a tier (routine, planning, architecture), complexity moves it one step, `models[provider][tier]` names the model (Claude: Haiku routine, Sonnet planning and architecture), and `overrides.stages` / `overrides.roles` pin a model. The policy also holds `toolCeilings` (highest approval mode), `limits` (soft and hard seconds per stage), `escalation.maxSteps`, `consultations.enabled`, `observedModel.onMismatch` (`alert` or `fail`) and `auth.claude` (subscription login, extra usage refused; see [Paid usage](#paid-usage)). Deterministic operations (close, classify, commit, merge, ...) run no model.

The Portal resolves the policy and passes the resolved route as `route` (with the layer of each value in `route.sources`); Agent Pool does not decide again, it enforces the route on every launch, fallback attempt, retry and resume (`src/runner/execution-route.js`, `src/runner/launch-preflight.js`): enabled provider, exact model of the declared tier (no alias), tier ceiling and authorization (`route.authorization: { approvedBy, reason }`, which the Portal's board sets from the card; a field of the call itself approves nothing; a premium model also needs `allowPremium`; without a record the standing approvals `premiumRoles` and `premiumStages` of the policy apply, a role only through `route.approvalRole`), tool ceiling, hard limit and consultations. Without a Portal route (direct MCP callers, schedules, pipeline steps) a run takes the global entry of its `stage` (default delegate) and passes the same check. A refusal is a hard error (`structuredContent.routing.refused`), not a capacity wait; the route is on the task and in `structuredContent.routing`.

Claude Code reports its login and usage window in its stream (`src/runner/provider-availability.js`): an API-key login or extra usage stops the run and refuses the next launches of that provider, see [Paid usage](#paid-usage). A rejected usage window makes launches wait until it resets. After each run the models Claude Code reported (main thread and sub-agents) are compared with the route; a mismatch is recorded in `stats.routeCheck` and fails the run when `observedModel.onMismatch` is `fail`.

Inside a Claude Code run the same policy governs Claude Code's own delegation and tools (`src/runner/claude-run-guard.js`), through per-run flags and environment only (the user's Claude Code settings are not touched):
- Native sub-agents (the Agent tool, built-in Explore and Plan included) stay allowed. They run on the exact model of `nativeSubagents.tier` (default routine, never above `maxTier`; `CLAUDE_CODE_SUBAGENT_MODEL` with `CLAUDE_CODE_SUBAGENT_MODEL_FORCE`, so no agent definition or Agent call can pick another model), at most `nativeSubagents.maxConcurrent` at once (default 2), and a PreToolUse hook refuses a new one while the host is constrained (`nativeSubagents.admission`). Claude Code's helper model is that model too. Their tokens are in the run's `stats.subagents`, with the policy model.
- Stages in `orchestrateOnlyStages` (default orchestrate and scope) plan and delegate: the file-writing tools are removed from the run, and the hook refuses them and any shell command that is not read-only, also inside sub-agents. The refusal tells the agent to answer with a plan or decompose. `stats.guard.refused` counts the refused calls.
- A pipeline step on an ssh runner has neither the tool-guard hooks nor these sub-agent limits; only its login, usage and models are watched.
- `stage_skills` adds skills of the stage, by name from the skill catalog, after the agent role's own skills; a missing skill refuses the run.

## Paid usage
This is the one description of the paid usage rules; other documents link here.

The default policy:
- Claude Code runs use the subscription login only. API keys, other endpoints, cloud providers, extra usage (usage credits) and fast mode are not authorized. A premium model needs its own authorization.
- `auth.claude` in the global layer of the resource policy holds this rule. Projects, roles, stages and tasks have no such setting. Changing it is the owner's decision, never an agent's.
- Variables that lead away from the subscription login are removed from the run's environment, and fast mode is switched off there (`createClaudeDirectEnv` in `src/runner/provider-config.js`). A pipeline step on an ssh runner gets the same in its remote command. An `env` block or `apiKeyHelper` in Claude Code settings, and a profile in the default Anthropic configuration folder, are outside this filter.

At an ordinary limit, a run uses an authorized fallback or waits, and starts again by itself after the reset.

When a run reports an API-key login or extra usage:
- The run is stopped at the report. The request that caused the report was already sent. A fallback profile of the same provider is refused; one of another enabled provider may still run.
- After an API-key login, launches of that provider are refused until the owner fixes the login and removes the provider's entry from `provider-availability.json` in the state home.
- After extra usage, launches are refused until the reported window resets. Without a reported reset, they are refused until the entry is removed.
- In both cases a newer report without the violation, for example from a run that was still active, replaces the entry and ends the refusal earlier.
- A step on an ssh runner is watched in the same way. At such a report its ssh connection is closed and its remote process is told to stop, which can fail: the step's error then says that the process may still run, and it must be checked on that host. A confirmed stop covers that process only: processes it started are signalled with it only when it leads its own group and the host has `ps`, and may otherwise go on. The host may use another account, so its reports are kept under `claude@<host>` in the same file: they refuse, or at a used-up window hold back, steps on that host only. A refusal of the local login also holds back remote steps.
- On the board, a card whose orchestrator start was refused waits for a person or for new input, also after the refusal has ended. A card refused at another stage, such as an audit, returns to its orchestrator: if that start is refused too, the card waits in the same way; if the refusal has ended by then, the orchestrator starts by itself and decides how to go on.

How to read the reports:
- Such a stop is a diagnostic, not proof of a charge. Only the provider's billing page shows charges; without it the charge is unknown.
- Billing is `subscription` only when the run reported no API key, a subscription usage window and no extra usage. It is `api` for an API key and `unknown` otherwise.
- Dollar figures from the CLI are API-equivalent estimates, not charges. They stop work only at these limits, all off by default: `delegation.maxSpendUsd` in the resource policy, a lower `limits.maxSpendUsd` that a caller passes to `consult_peer` for its consultations, and `maxCostUsd` (7 unless changed) of an assignment when the Portal's checklist loop is enabled.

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
`consult_peer` runs a peer on an enabled provider with enforceable tool grants (Claude Code or Codex) at the routing policy's `consult` tier and returns a structured verdict. Its `mode` is `advisory` (default: no tools, answers from the context), `investigative` (reads the granted resources and returns an Evidence section) or `review` (an independent review against `acceptance` and `artifacts`). `modelRouting.consultations` sets the default `mode`, the allowed `modes` and `resources` (`teamMemory`, `projectFiles`, `projectGraph`, `git`) and `enabled`, with `roles` and `stages` layers, the same fields in `projects[id].consultations`, and a task layer in the task scope (`consultation`); each layer only narrows the lists before it (`src/runner/consultation-modes.js`). Every mode runs read-only in its own session: the run guard refuses writes, checks, the board, sub-agents, web access, paths outside the checkout and resources the grant leaves out (`src/runner/consultation-guard.js`). With no explicit target, the active group’s `consult` role supplies the provider, model and supported effort when configured. The project policy still applies. Otherwise the routing policy supplies the default.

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

Each request attempts the specified conversation once. A failed resume can
return `result.resumeFailure` with the provider, requested `sessionId` and
evidence. `missing_reported` means the provider reported that exact session
missing before work began. `archive_error` means the saved conversation could
not be restored. `uncertain` requires investigation. Check the prior transcript,
work and artifacts before deciding how to continue. The pool never starts a
replacement conversation.

A resumed run can also succeed under another session id. Its answer and status
stay, and `result.sessionChange` names the provider, `requestedSessionId`,
`actualSessionId` and evidence. `other_session` means the CLI keeps the id of a
conversation it continues, so the run answered in another one and may lack the
earlier context. `uncertain` means the pool cannot tell whether this CLI gives a
continued conversation a new id. `result.warnings` says the same without the ids.

A task without `session_id` may move to the next profile of its group only when
its run did nothing: no output, no tool and no exit by a signal or a limit. A
provider that answers with its own limit text also counts as such a run, also when
its account has no credits left.

`result.providerLimit` is the limit the provider reported for a failed run.
`until` is when it ends. With `kind: 'credits'` no wait ends it (`until` is null):
a person must act if no profile of the group could take the work. The limit of an
attempt that another profile followed is in its `provider_fallback` event.

A board recovery attempt permits one provider start. A retry of the original
session must still match the current resource group and permissions. Read-only
diagnostic turns may inspect the board and return their decision.

**Example:**
list_sessions({ cwd: "/project" })
delegate_task({ resource_group: "implementation", prompt: "Continue refactoring", session_id: "sess-xyz", cwd: "/project" })

## Groups

`create_group` preserves `reasoningEffort` on the group, each role and individual profiles. Portal uses the matching workflow column when configured, otherwise the stage role. Each route in that binding needs an explicit provider and model. An empty binding stops a Portal launch before any quota is used.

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

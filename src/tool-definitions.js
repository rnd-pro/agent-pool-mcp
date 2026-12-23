/**
 * MCP tool definitions — schema for all available tools.
 * Separated from server.js for clarity.
 *
 * @module agent-pool/tool-definitions
 */
/**
 * Build model description string for tool schema.
 * @param {string[]} models
 * @returns {string}
 */
function modelDescription(models) {
  if (!models || models.length === 0) {
    return 'Model to use in provider/model format (e.g. deepseek/deepseek-v4-pro). Leave empty for default.';
  }
  let sample = models.slice(0, 10).join(', ');
  let suffix = models.length > 10 ? ` ... and ${models.length - 10} more` : '';
  return `Model to use. Available: ${sample}${suffix}. Leave empty for default.`;
}

const DELEGATE_CONTEXT_PROPERTIES = {
  context_mode: {
    type: 'string',
    enum: ['auto', 'off'],
    description: 'Context package mode for delegated agents. auto injects the metadata-first resolved context package. off disables injection. Default: auto.',
  },
  files: {
    type: 'array',
    items: { type: 'string' },
    description: 'Known relevant file paths used as structured focus hints for context resolution. May include paths attached in the UI.',
  },
  focus_graph: {
    type: 'object',
    description: 'Portal-provided compact project-graph focus context for files[], including symbols, imports, dependencies, and web component summaries when present. Usually injected automatically; direct callers should prefer files[].',
  },
  team_instructions: {
    type: 'string',
    description: 'Durable team instructions the Portal resolved from Team Memory for this run. Without them the local context/team/team-rules.md applies, marked as a local fallback.',
  },
  run_context: {
    type: 'string',
    description: 'Run context the Portal rebuilt for this run (roles, project, permissions, focus, task, acceptance, skills). Claude Code receives it and the team instructions on the system channel of every invocation, a resumed session included.',
  },
};

const DELEGATE_ADMISSION_PROPERTY = {
  wait_for_capacity: {
    type: 'boolean',
    description: 'When the host cannot start another agent now (provider cooldown, concurrency limit, CPU, memory or agent limit): true (default) returns the task id at once and the task waits in the durable admission queue, without polling, and starts when its turn comes (also after an Agent Pool restart); false returns a structured "not started" refusal (structuredContent.admission) for callers that keep their own queue.',
  },
  admission_project: {
    type: 'string',
    description: 'Project of the run for fair admission: free slots go to higher priority first, then to the project with fewer running agents.',
  },
  admission_priority: {
    type: 'string',
    description: 'Admission priority: low, normal, high or critical (default normal).',
  },
};

const PROVIDER_DEFAULT_NOTE = 'Only providers enabled on this installation run (agentPortal.providers; Claude Code by default); a disabled one is refused, never used as a fallback. Default: the installation default provider.';

const ROUTING_PROPERTIES = {
  stage: {
    type: 'string',
    description: 'Work stage (for example orchestrate, execute, audit, publish, context). Default: delegate. Without `route` the model is the global stage model of the resource policy unless `model` overrides it; models above the approved tier are refused.',
  },
  route: {
    type: 'object',
    description: 'Route resolved by the Agent Portal from its layered resource policy (provider, model, tier, stage, ceiling, limits, sources). Agent Pool checks it against the same policy (enabled provider, exact allowed model and tier, tool ceiling, limits, login and quota) and never re-resolves it; a route that does not pass is refused.',
  },
  model_authorization: {
    type: 'object',
    description: 'Owner authorization record {approvedBy, reason} for a model above the approved tier (premium also needs allowPremium in the policy).',
  },
  read_only: {
    type: 'boolean',
    description: 'Run read-only whatever the stage (an independent audit): edit and MCP write tools are refused, the shell stays. The policy\'s readOnlyStages make stages read-only by default.',
  },
  access_scope: {
    type: 'object',
    description: 'The task\'s resolved access scope from the Agent Portal (schema task-scope/v1: role, stage, project, allowed and denied Google files, write grants). The run guard denies its files, the per-task secret carries it to the Portal hub, and a consultation of this task inherits it read-only.',
  },
  stage_skills: {
    type: 'array',
    items: { type: 'string' },
    description: 'Skills of the stage, by name from the skill catalog, added to the agent role context after its own skills. A missing skill refuses the run. Ignored with system_prompt (the caller assembled it).',
  },
  selected_skills: {
    type: 'array',
    items: { type: 'string' },
    description: 'Optional skills or workflows the orchestrator selected for this run, by the names its run context lists. Through the Agent Portal, their bodies are added to the role context, and the run records them. A missing one parks the run. Agent Pool alone ignores them.',
  },
};

const PROVIDER_REASONING_EFFORT_PROPERTY = {
  reasoningEffort: {
    type: 'string',
    description: 'Provider reasoning effort. Codex accepts the selected model value and maps it to model_reasoning_effort. Claude Code accepts low, medium, high, xhigh, or max and maps it to --effort, capped by the stage\'s modelRouting.reasoningEffort.',
  },
};

const PROVIDER_SERVICE_TIER_PROPERTY = {
  serviceTier: {
    type: 'string',
    description: 'Service tier for Codex. Codex maps to service_tier.',
  },
};

const CONTEXT_FILE_HINT_PROPERTY = {
  files: {
    type: 'array',
    items: { type: 'string' },
    description: 'Known relevant file paths used to activate workspace context when loading this item.',
  },
};

export const TRANSPORT_ONLY_TOOLS = new Set([
  'delegate_task',
  'delegate_task_readonly',
  'get_task_result',
  'cancel_task',
  'list_tasks',
  'release_slot',
  'finish_task',
  'suspend_task',
  'wake_task',
  'track_files',
  'untrack_files',
  'get_tracked_files',
]);

export function isTransportOnlyMode(env = process.env) {
  return env.AGENT_POOL_TRANSPORT_ONLY === '1' || env.AGENT_POOL_TRANSPORT_ONLY === 'true';
}

function filterToolDefinitions(tools, env = process.env) {
  if (!isTransportOnlyMode(env)) return tools;
  return tools.filter((tool) => TRANSPORT_ONLY_TOOLS.has(tool.name));
}

/**
 * Generate tool definitions with dynamic model context.
 * @param {object} [ctx]
 * @returns {Array}
 */
export function getToolDefinitions(ctx = {}) {
  let ocModels = ctx.openCodeModels || [];
  let modelDesc = modelDescription(ocModels);

  const tools = [
  {
    name: 'get_usage_guide',
    description: [
      'Get the comprehensive usage guide for agent-pool with examples and best practices.',
      'Call this FIRST when planning how to use agent-pool tools for parallel work, pipelines, or scheduling.',
      'Returns practical examples for each feature area.',
      '',
      'Available topics: delegation, pipelines, scheduling, skills, peer-review, sessions.',
      'Omit topic to get the full guide.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        topic: {
          type: 'string',
          description: 'Optional topic filter: delegation, pipelines, scheduling, skills, peer-review, sessions',
        },
      },
    },
  },
  {
    name: 'delegate_task',
    description: [
      'Delegate a coding task to a CLI agent running in headless mode.',
      'The agent is sandboxed to `cwd` directory only. Use `include_dirs` to grant access to additional directories.',
      'Use this for parallel work: code review, testing, refactoring, analysis, or any dev task.',
      '',
      'Returns a task_id immediately (non-blocking). Use get_task_result to check status and retrieve the result.',
      '',
      'IMPORTANT: CLI providers can take ~15-20s before the agent begins working. Set timeout to at least 60s for simple tasks, 300s+ for complex analysis.',
      'WORKSPACE: The agent can only use file tools within `cwd` and `include_dirs`. For other paths it can use shell commands (cat, find, ls).',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'The task description for the CLI agent. Be specific and detailed.' },
        provider: { type: 'string', enum: ['codex', 'antigravity', 'opencode', 'claude'], description: `CLI provider to use. codex = Codex CLI, antigravity = Antigravity CLI, opencode = OpenCode CLI, claude = Claude Code CLI. ${PROVIDER_DEFAULT_NOTE}` },
        cwd: { type: 'string', description: 'Working directory for the agent. Defaults to current working directory.' },
        model: { type: 'string', description: modelDesc },
        ...PROVIDER_REASONING_EFFORT_PROPERTY,
        ...PROVIDER_SERVICE_TIER_PROPERTY,
        approval_mode: {
          type: 'string',
          enum: ['yolo', 'auto_edit', 'plan'],
          description: 'Approval mode: yolo (auto-approve all), auto_edit (auto-approve edits only), plan (read-only). Default: yolo.',
        },
        timeout: { type: 'number', description: 'Timeout in seconds. Default: 600 (10 minutes).' },
        session_id: { type: 'string', description: 'Resume an existing provider session/thread by ID. Supported by Antigravity, Codex, OpenCode, and Claude Code where available. Use list_sessions for Antigravity sessions.' },
        fallback_prompt: { type: 'string', description: 'Full brief sent instead of prompt when the run starts a fresh session: a resumed session with no transcript, or a switch to another provider. Defaults to prompt.' },
        skill: { type: 'string', description: 'Activate a global or active workspace skill by name before executing the task. Use list_skills to see available skills.' },
        runner: { type: 'string', description: 'Runner ID from agent-pool.config.json. Default: "local". Use SSH runners for remote execution.' },
        policy: { type: 'string', description: 'Policy file for tool restrictions. Use built-in template name (e.g. "read-only", "safe-edit") or absolute path to .yaml policy file.' },
        on_wait_hint: { type: 'string', description: 'Custom coaching message shown when polling for results. Guides the calling agent on what to do while waiting.' },
        include_dirs: { type: 'array', items: { type: 'string' }, description: 'Additional directories to include in the agent workspace scope. By default the agent only has access to cwd. Use this to grant access to other project dirs, config dirs, etc.' },
        read_dirs: { type: 'array', items: { type: 'string' }, description: 'Absolute directories the run may read besides cwd. Unlike include_dirs, this grants no write permission and loads no skills, commands or agents from them. Claude Code runs only; other providers ignore it and the result says so.' },
        allowed_tools: { type: 'array', items: { type: 'string' }, description: 'Provider tool allowlist passed to compatible runners. For Claude, entries map to --allowedTools, e.g. "Bash(node --check *)".' },
        agent_slug: { type: 'string', description: 'Agent identity slug (e.g. "backend-engineer"). Auto-resolves prompt from team-memory agents/{slug}.md with composed skills. Takes priority over legacy "skill" parameter.' },
        resource_group: { type: 'string', description: 'Existing resource group from local portal configuration. Overrides the agent frontmatter resource_group.' },
        system_prompt: { type: 'string', description: 'Pre-resolved system prompt to prepend to the task. Overrides agent_slug resolution. Used by portal for portal-level agent injection.' },
        ...DELEGATE_CONTEXT_PROPERTIES,
        ...DELEGATE_ADMISSION_PROPERTY,
        ...ROUTING_PROPERTIES,
        parent_chat_id: { type: 'string', description: 'The parent chat or task ID that initiated this delegation. Used for hierarchy. Optional.' },
        chat_id: { type: 'string', description: 'Chat ID to bind this task to in the UI. Optional.' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'delegate_task_readonly',
    description: [
      'Delegate a read-only analysis task to a CLI agent.',
      'The agent is sandboxed to `cwd` directory only. Use `include_dirs` to grant access to additional directories.',
      'It is semantically identical to delegate_task but signals that the task is primarily for analysis.',
      'Use this for code review, architecture analysis, finding bugs, writing reports, etc.',
      '',
      'Returns a task_id immediately (non-blocking). Use get_task_result to check status and retrieve the result.',
      '',
      'IMPORTANT: CLI providers can take ~15-20s before the agent begins working. Set timeout to at least 60s for simple tasks, 300s+ for complex analysis.',
      'WORKSPACE: The agent can only use file tools within `cwd` and `include_dirs`. For other paths it can use shell commands (cat, find, ls).',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'The analysis task for the CLI agent.' },
        cwd: { type: 'string', description: 'Working directory. Defaults to current working directory.' },
        provider: { type: 'string', enum: ['codex', 'antigravity', 'opencode', 'claude'], description: `CLI provider to use. codex = Codex CLI, antigravity = Antigravity CLI, opencode = OpenCode CLI, claude = Claude Code CLI. ${PROVIDER_DEFAULT_NOTE}` },
        model: { type: 'string', description: modelDesc },
        ...PROVIDER_REASONING_EFFORT_PROPERTY,
        ...PROVIDER_SERVICE_TIER_PROPERTY,
        timeout: { type: 'number', description: 'Timeout in seconds. Default: 600 (10 minutes).' },
        session_id: { type: 'string', description: 'Resume an existing provider session/thread by ID. Supported by Antigravity, Codex, OpenCode, and Claude Code where available. Use list_sessions for Antigravity sessions.' },
        runner: { type: 'string', description: 'Runner ID from agent-pool.config.json. Default: "local". Use SSH runners for remote execution.' },
        on_wait_hint: { type: 'string', description: 'Custom coaching message shown when polling for results.' },
        include_dirs: { type: 'array', items: { type: 'string' }, description: 'Additional directories to include in the agent workspace scope. By default the agent only has access to cwd.' },
        agent_slug: { type: 'string', description: 'Agent identity slug (e.g. "code-reviewer"). Auto-resolves prompt from team-memory agents/{slug}.md.' },
        resource_group: { type: 'string', description: 'Existing resource group from local portal configuration. Overrides the agent frontmatter resource_group.' },
        system_prompt: { type: 'string', description: 'Pre-resolved system prompt to prepend to the task. Overrides agent_slug resolution.' },
        ...DELEGATE_CONTEXT_PROPERTIES,
        ...DELEGATE_ADMISSION_PROPERTY,
        ...ROUTING_PROPERTIES,
        parent_chat_id: { type: 'string', description: 'The parent chat or task ID that initiated this delegation. Used for hierarchy. Optional.' },
        chat_id: { type: 'string', description: 'The chat ID created for this task via create_chat. Optional.' },
      },
      required: ['prompt'],
    },
  },
  {
    name: 'consult_peer',
    description: [
      'Read-only peer consultation at the consult stage. With no explicit target, uses the active group consult binding when configured.',
      'Use during PLANNING phase to validate proposals before implementation.',
      'Supports iterative rounds: send proposal, get feedback, revise, resend until AGREE.',
      'The peer responds with a structured verdict: AGREE, SUGGEST_CHANGES, or DISAGREE.',
      '',
      'Returns a task_id immediately; use get_task_result to check the verdict. With wait: true, returns the verdict when the peer settles.',
      'The peer runs within a time limit (the run time limit by default). Progress is visible via get_task_result.',
      'Pass parent_task_id to make it a child of the initiating task: its usage and cost are added to that task, and the delegation limits apply (no consultation from a consultation, at most delegation.maxConsultations per initiator, delegation.maxSpendUsd of their cost).',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        context: { type: 'string', description: 'Project context: what are we working on, constraints, requirements.' },
        proposal: { type: 'string', description: 'Your technical proposal or architectural decision to review.' },
        previous_rounds: { type: 'string', description: 'Summary of previous discussion rounds (if iterating toward consensus).' },
        cwd: { type: 'string', description: 'Working directory for file access. Defaults to current working directory.' },
        provider: { type: 'string', enum: ['codex', 'claude'], description: 'Enabled peer provider with consultation tool grants.' },
        model: { type: 'string', description: 'Model override. Default: the routing policy model for the consult stage.' },
        timeout: { type: 'number', description: 'Run time in seconds, at most the hard limit. Default: the run time limit.' },
        parent_task_id: { type: 'string', description: 'Task id of the initiator; the consultation becomes its child and its cost is added to it.' },
        project_id: { type: 'string', description: 'Project of the initiator, for its delegation limits.' },
        limits: {
          type: 'object',
          description: 'Lower limits for this initiator: maxConsultations, maxSpendUsd. They never raise the policy.',
          properties: {
            maxConsultations: { type: 'number' },
            maxSpendUsd: { type: 'number' },
          },
        },
        wait: { type: 'boolean', description: 'Return the verdict when the peer settles, within its time limit, instead of the task id now.' },
        mode: { type: 'string', enum: ['advisory', 'investigative', 'review'], description: 'advisory: answers from the context, no tools. investigative: reads the granted resources and returns its evidence. review: independent review of an artifact against its acceptance criteria. Default and allowed modes come from the resource policy (modelRouting.consultations); every mode is read-only.' },
        resources: { type: 'array', items: { type: 'string', enum: ['teamMemory', 'projectFiles', 'projectGraph', 'git'] }, description: 'Resources a reading mode may use, within those the policy grants. Default: every granted one.' },
        acceptance: { type: 'string', description: 'Acceptance criteria of the artifact (review).' },
        artifacts: { type: 'string', description: 'Artifact paths and revisions to review (review).' },
      },
      required: ['context', 'proposal'],
    },
  },
  {
    name: 'get_task_result',
    description: 'Check the status and result of a background task started with delegate_task, delegate_task_readonly, or consult_peer. Completed results remain available until TTL cleanup, so multiple callers can retrieve the full report.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Task ID returned by delegate_task, delegate_task_readonly, or consult_peer.' },
        format: {
          type: 'string',
          enum: ['portal-session/v1'],
          description: 'Return status and settled task effects in structuredContent. Omit for the usual text report.',
        },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'cancel_task',
    description: 'Cancel a running task and kill its process. Use when a task is stuck or no longer needed.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Task ID to cancel.' },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'suspend_task',
    description: 'Suspend a running Claude Code task at its next safe checkpoint (an owner pause): the next tool call is refused before it starts and the turn ends, so no tool is cut off and the session can be resumed. `release: true` withdraws a request the task has not reached yet.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Task ID to suspend.' },
        reason: { type: 'string', description: 'Why the task is suspended; shown to the agent at the checkpoint.' },
        release: { type: 'boolean', description: 'Withdraw the request instead. Defaults to false.' },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'wake_task',
    description: 'Deliver a message to a running Claude Code task: the main agent receives it with its next tool call. Repeating the same `wake_id` never sends it twice; `delivered` reports whether it has reached the task yet. A task that is not running reports `requested: false`.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Task ID to wake.' },
        wake_id: { type: 'string', description: 'Caller-chosen id of this message; repeat it to check delivery.' },
        message: { type: 'string', description: 'The text the agent receives.' },
      },
      required: ['task_id', 'wake_id', 'message'],
    },
  },
  {
    name: 'finish_task',
    description: 'Close a task lifecycle and clean up tracked child processes. Running tasks are cancelled by default; completed tasks keep their result unless remove_from_memory is true.',
    inputSchema: {
      type: 'object',
      properties: {
        task_id: { type: 'string', description: 'Task ID to finish and clean up.' },
        kill_process: { type: 'boolean', description: 'Kill tracked child processes for this task. Defaults to true.' },
        recursive: { type: 'boolean', description: 'Also finish child tasks whose parentId matches this task. Defaults to true.' },
        remove_from_memory: { type: 'boolean', description: 'Delete task entries from in-memory result store after cleanup. Defaults to false so reports remain readable.' },
      },
      required: ['task_id'],
    },
  },
  {
    name: 'release_slot',
    description: [
      'Release a capacity slot in the cross-process slot ledger for a given admission_id.',
      'Best-effort and idempotent: an unknown or already-released admission returns released:false with ok:true.',
      'The board calls this when a workflow step closes so the slot frees immediately instead of waiting for the dead-pid sweep.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        admission_id: { type: 'string', description: 'The board-minted admission id whose ledger slot should be released.' },
      },
      required: ['admission_id'],
    },
  },
  {
    name: 'list_sessions',
    description: 'List available Antigravity CLI conversations for a project directory when the CLI exposes them. Use session_id with delegate_task to resume.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Project directory to list sessions for. Defaults to current working directory.' },
      },
    },
  },
  {
    name: 'list_tasks',
    description: 'List all background tasks currently running or recently completed in the agent pool memory.',
    inputSchema: {
      type: 'object',
      properties: {},
    },
  },
  {
    name: 'resolve_context',
    description: 'Return a compact dynamic context plan for a task. Classifies zones, recommends tool profile, and returns matching skill/workflow indexes without loading full markdown.',
    inputSchema: {
      type: 'object',
      properties: {
        task: { type: 'string', description: 'Task or prompt to classify.' },
        prompt: { type: 'string', description: 'Alias for task.' },
        agent_slug: { type: 'string', description: 'Optional agent role slug whose metadata should influence context selection.' },
        files: { type: 'array', items: { type: 'string' }, description: 'Known relevant file paths for higher-confidence zone matching.' },
        cwd: { type: 'string', description: 'Project directory. Defaults to current working directory.' },
        mode: { type: 'string', enum: ['plan', 'items', 'both'], description: 'Return shape. plan = compact plan, items = atomic load list, both = plan plus items. Default: plan.' },
        max_skills: { type: 'number', description: 'Maximum skill index entries to return. Default: 8.' },
        max_workflows: { type: 'number', description: 'Maximum workflow index entries to return. Default: 8.' },
      },
    },
  },
  {
    name: 'list_skills',
    description: 'List global CLI skills plus skills from the active team-memory workspace/<project>/skills directory.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Project directory. Defaults to current working directory.' },
        ...CONTEXT_FILE_HINT_PROPERTY,
        json: { type: 'boolean', description: 'Return pure JSON string instead of Markdown format.' },
      },
    },
  },
  {
    name: 'get_skill_content',
    description: 'Return one global or active workspace skill with metadata and markdown content. Use after resolve_context returns a skill item that needs atomic loading.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Skill name returned by list_skills or resolve_context items.' },
        skill_name: { type: 'string', description: 'Alias for name.' },
        cwd: { type: 'string', description: 'Project directory. Defaults to current working directory.' },
        ...CONTEXT_FILE_HINT_PROPERTY,
      },
    },
  },
  {
    name: 'create_skill',
    description: 'Create or update an active workspace CLI skill under team-memory workspace/<project>/skills/.',
    inputSchema: {
      type: 'object',
      properties: {
        skill_name: { type: 'string', description: 'Skill name (used as filename, e.g. "code-reviewer").' },
        description: { type: 'string', description: 'Short description of what the skill does.' },
        instructions: { type: 'string', description: 'Full markdown instructions for the skill. Define the agent role, rules, and output format.' },
        scope: { type: 'string', enum: ['project'], description: 'Only "project" is currently supported; skills are saved under the active workspace.' },
        cwd: { type: 'string', description: 'Project directory. Defaults to current working directory.' },
        json: { type: 'boolean', description: 'Return pure JSON string instead of Markdown format.' },
      },
      required: ['skill_name', 'description', 'instructions'],
    },
  },
  {
    name: 'delete_skill',
    description: 'Delete an active workspace CLI skill by name from team-memory workspace/<project>/skills/.',
    inputSchema: {
      type: 'object',
      properties: {
        skill_name: { type: 'string', description: 'Skill name to delete.' },
        scope: { type: 'string', enum: ['project'], description: 'Only "project" is currently supported.' },
        cwd: { type: 'string', description: 'Project directory. Defaults to current working directory.' },
        json: { type: 'boolean', description: 'Return pure JSON string instead of Markdown format.' },
      },
      required: ['skill_name'],
    },
  },
  {
    name: 'install_skill',
    description: 'Reserved for future external skill installation. Workspace skills are managed in team-memory workspace/<project>/skills/ or through the Agent Portal UI.',
    inputSchema: {
      type: 'object',
      properties: {
        skill_name: { type: 'string', description: 'Skill name to install (e.g. "code-reviewer").' },
        cwd: { type: 'string', description: 'Project directory. Defaults to current working directory.' },
        json: { type: 'boolean', description: 'Return pure JSON string instead of Markdown format.' },
      },
      required: ['skill_name'],
    },
  },
  // ─── Scheduler Tools ────────────────────────────────────
  {
    name: 'schedule_task',
    description: [
      'Schedule a CLI agent to run on a cron schedule or as a delayed one-shot. Default provider: Codex CLI.',
      'Spawns a persistent daemon that survives IDE/CLI restarts.',
      'Results are saved in local portal project state and can be retrieved with get_scheduled_results.',
      '',
      'Cron format: standard 5-field (minute hour day month weekday).',
      'Examples: "*/30 * * * *" (every 30 min), "0 9 * * MON-FRI" (9am weekdays), "0 */2 * * *" (every 2 hours).',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        prompt: { type: 'string', description: 'Task prompt for the CLI agent.' },
        cron: { type: 'string', description: 'Cron expression (5-field). E.g. "0 9 * * *" for daily at 9am.' },
        provider: { type: 'string', enum: ['codex', 'antigravity', 'claude'], description: `CLI provider for scheduled runs. ${PROVIDER_DEFAULT_NOTE}` },
        model: { type: 'string', description: 'Model override. Leave empty for the routing policy model of the schedule stage.' },
        ...PROVIDER_REASONING_EFFORT_PROPERTY,
        ...PROVIDER_SERVICE_TIER_PROPERTY,
        cwd: { type: 'string', description: 'Working directory for the scheduled task. Defaults to current directory.' },
        skill: { type: 'string', description: 'Skill to activate for each run.' },
        approval_mode: {
          type: 'string',
          enum: ['yolo', 'auto_edit', 'plan'],
          description: 'Approval mode for scheduled runs. Default: yolo.',
        },
        catchup: { type: 'boolean', description: 'If true, run missed schedules on daemon restart. Default: false (skip missed).' },
      },
      required: ['prompt', 'cron'],
    },
  },
  {
    name: 'list_schedules',
    description: 'List all scheduled tasks with their cron expressions, next run times, and daemon status.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Project directory. Defaults to current working directory.' },
        json: { type: 'boolean', description: 'Return pure JSON string instead of Markdown format.' },
      },
    },
  },
  {
    name: 'cancel_schedule',
    description: 'Cancel a scheduled task by ID. Removes it from the schedule. The daemon will auto-exit when no schedules remain.',
    inputSchema: {
      type: 'object',
      properties: {
        schedule_id: { type: 'string', description: 'Schedule ID to cancel.' },
        cwd: { type: 'string', description: 'Project directory. Defaults to current working directory.' },
        json: { type: 'boolean', description: 'Return pure JSON string instead of Markdown format.' },
      },
      required: ['schedule_id'],
    },
  },
  {
    name: 'get_scheduled_results',
    description: 'Get results from scheduled task executions. Returns the last 20 results, newest first.',
    inputSchema: {
      type: 'object',
      properties: {
        schedule_id: { type: 'string', description: 'Filter results by schedule ID. Omit to get all.' },
        cwd: { type: 'string', description: 'Project directory. Defaults to current working directory.' },
        json: { type: 'boolean', description: 'Return pure JSON string instead of Markdown format.' },
      },
    },
  },
  // ─── Pipeline Tools ────────────────────────────────────
  {
    name: 'create_pipeline',
    description: 'Create a pipeline definition with sequential steps.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Pipeline name.' },
        steps: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              name: { type: 'string', description: 'Step name.' },
              prompt: { type: 'string', description: 'Step prompt.' },
              provider: { type: 'string', enum: ['codex', 'antigravity', 'claude'], description: `CLI provider for this step. ${PROVIDER_DEFAULT_NOTE}` },
              model: { type: 'string', description: 'Model override. Leave empty for the routing policy model of the pipeline stage.' },
                    ...PROVIDER_REASONING_EFFORT_PROPERTY,
              ...PROVIDER_SERVICE_TIER_PROPERTY,
              trigger: { type: 'string', description: 'Trigger condition.' },
              skill: { type: 'string', description: 'Skill to use.' },
              approval_mode: { type: 'string', description: 'Approval mode.' },
              timeout: { type: 'number', description: 'Timeout in seconds.' },
              max_bounces: { type: 'number', description: 'Maximum bounces allowed.' },
              expected_output: { type: 'string', description: 'Expected output description.' },
            },
            required: ['name', 'prompt'],
          },
          description: 'Array of pipeline steps.',
        },
        on_error: { type: 'string', enum: ['stop', 'skip'], description: 'What to do on error. Default is stop.' },
        cwd: { type: 'string', description: 'Project directory. Defaults to current working directory.' },
        json: { type: 'boolean', description: 'Return pure JSON string instead of Markdown format.' },
      },
      required: ['name', 'steps'],
    },
  },
  {
    name: 'run_pipeline',
    description: 'Start executing a pipeline.',
    inputSchema: {
      type: 'object',
      properties: {
        pipeline_id: { type: 'string', description: 'Pipeline ID to run.' },
        cwd: { type: 'string', description: 'Project directory. Defaults to current working directory.' },
        json: { type: 'boolean', description: 'Return pure JSON string instead of Markdown format.' },
      },
      required: ['pipeline_id'],
    },
  },
  {
    name: 'list_pipelines',
    description: 'List all pipeline definitions.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Project directory. Defaults to current working directory.' },
        json: { type: 'boolean', description: 'Return pure JSON string instead of Markdown format.' },
      },
    },
  },
  {
    name: 'get_pipeline_status',
    description: 'Get status of a pipeline run.',
    inputSchema: {
      type: 'object',
      properties: {
        run_id: { type: 'string', description: 'Pipeline run ID.' },
        cwd: { type: 'string', description: 'Project directory. Defaults to current working directory.' },
        json: { type: 'boolean', description: 'Return pure JSON string instead of Markdown format.' },
      },
      required: ['run_id'],
    },
  },
  {
    name: 'cancel_pipeline',
    description: 'Cancel a running pipeline.',
    inputSchema: {
      type: 'object',
      properties: {
        run_id: { type: 'string', description: 'Pipeline run ID to cancel.' },
        cwd: { type: 'string', description: 'Project directory. Defaults to current working directory.' },
        json: { type: 'boolean', description: 'Return pure JSON string instead of Markdown format.' },
      },
      required: ['run_id'],
    },
  },
  {
    name: 'signal_step_complete',
    description: 'Signal that a pipeline step is complete (called BY agents running inside pipeline steps).',
    inputSchema: {
      type: 'object',
      properties: {
        step_name: { type: 'string', description: 'Name of the completed step.' },
        run_id: { type: 'string', description: 'Pipeline run ID for precise targeting. Provided in the task prompt.' },
        output: { type: 'string', description: 'Optional output message or result.' },
        cwd: { type: 'string', description: 'Project directory. Defaults to current working directory.' },
        json: { type: 'boolean', description: 'Return pure JSON string instead of Markdown format.' },
      },
      required: ['step_name'],
    },
  },
  {
    name: 'bounce_back',
    description: 'Return task to a previous pipeline step with feedback about missing/insufficient data.',
    inputSchema: {
      type: 'object',
      properties: {
        step_name: { type: 'string', description: 'Name of the step to return to.' },
        reason: { type: 'string', description: 'Feedback about missing/insufficient data.' },
        run_id: { type: 'string', description: 'Pipeline run ID for precise targeting. Provided in the task prompt.' },
        cwd: { type: 'string', description: 'Project directory. Defaults to current working directory.' },
        json: { type: 'boolean', description: 'Return pure JSON string instead of Markdown format.' },
      },
      required: ['step_name', 'reason'],
    },
  },
  // ─── Group Tools ────────────────────────────────────────
  {
    name: 'create_group',
    description: 'Create a named agent group with shared runtime config. Groups are reusable presets for fractal orchestration.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Group name (e.g. "backend-team", "qa-group").' },
        provider: { type: 'string', enum: ['codex', 'antigravity', 'opencode', 'claude'], description: `Default CLI provider for agents in this group. ${PROVIDER_DEFAULT_NOTE}` },
        model: { type: 'string', description: 'Default model for agents in this group. Use "default" for provider default.' },
        ...PROVIDER_REASONING_EFFORT_PROPERTY,
        profiles: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              provider: { type: 'string', enum: ['codex', 'antigravity', 'opencode', 'claude'] },
              model: { type: 'string' },
              ...PROVIDER_REASONING_EFFORT_PROPERTY,
              ...PROVIDER_SERVICE_TIER_PROPERTY,
              allowed_tools: { type: 'array', items: { type: 'string' } },
            },
          },
          description: 'Ordered provider/model profiles for this resource group. First profile is used by default; round_robin rotates.',
        },
        roles: {
          type: 'object',
          additionalProperties: {
            type: 'object',
            properties: {
              provider: { type: 'string', enum: ['codex', 'antigravity', 'opencode', 'claude'] },
              model: { type: 'string' },
              ...PROVIDER_REASONING_EFFORT_PROPERTY,
              profiles: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    provider: { type: 'string', enum: ['codex', 'antigravity', 'opencode', 'claude'] },
                    model: { type: 'string' },
                    ...PROVIDER_REASONING_EFFORT_PROPERTY,
                    ...PROVIDER_SERVICE_TIER_PROPERTY,
                    allowed_tools: { type: 'array', items: { type: 'string' } },
                  },
                },
              },
              approval_mode: { type: 'string', enum: ['yolo', 'auto_edit', 'plan'] },
              max_agents: { type: 'number' },
              timeout: { type: 'number' },
              rotation_mode: { type: 'string', enum: ['error_fallback', 'round_robin'] },
              tolerances: { type: 'object', description: 'Tolerances of this role (positive integers).' },
            },
          },
          description: 'Per-role provider/model/fallback bindings inside this resource group (e.g. main, orchestrate, execute, audit, consult).',
        },
        runner: { type: 'string', description: 'Default runner for agents in this group.' },
        skill: { type: 'string', description: 'Default skill activated for all agents in this group.' },
        policy: { type: 'string', description: 'Default policy restricting agent permissions.' },
        approval_mode: { type: 'string', enum: ['yolo', 'auto_edit', 'plan'], description: 'Default access mode for agents in this group.' },
        max_agents: { type: 'number', description: 'Max concurrent agents allowed in this group.' },
        timeout: { type: 'number', description: 'Default timeout in seconds for tasks in this group.' },
        include_dirs: { type: 'array', items: { type: 'string' }, description: 'Additional directories agents in this group can access.' },
        allowed_tools: { type: 'array', items: { type: 'string' }, description: 'Provider tool allowlist for compatible runners. For Claude, entries are passed to --allowedTools.' },
        tolerances: { type: 'object', description: 'Tolerances of the work run on this group: maxAttempts, environmentFailureLimit, backoffMs, maxBackoffMs, orchestratorReturnCap, auditStartRetries, auditStartRetryMs, lostTaskResumeLimit, runStaleMs, heartbeatFreshnessMs, columnStaleAgeMs (positive integers; unset keeps the host default).' },
        rotation_mode: { type: 'string', enum: ['error_fallback', 'round_robin'], description: 'Profile rotation strategy. Default: error_fallback.' },
        model_tier: { type: 'string', description: 'Logical tier label for UI/docs, e.g. fast, standard, advanced.' },
        opencode_catalog_override: { type: 'boolean', description: 'Explicitly declare the selected model in the process-local OpenCode catalog. Use only for an exact provider/model route owned by this group.' },
        cwd: { type: 'string', description: 'Project directory. Defaults to current working directory.' },
        json: { type: 'boolean', description: 'Return pure JSON string instead of Markdown format.' },
      },
      required: ['name'],
    },
  },
  {
    name: 'list_groups',
    description: 'List all registered agent groups with their config.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Project directory. Defaults to current working directory.' },
        json: { type: 'boolean', description: 'Return pure JSON string instead of Markdown format.' },
      },
    },
  },
  {
    name: 'delete_group',
    description: 'Delete a named agent resource group.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Group name to delete.' },
        cwd: { type: 'string', description: 'Project directory. Defaults to current working directory.' },
      },
      required: ['name'],
    },
  },
  {
    name: 'delegate_to_group',
    description: [
      'Delegate a task to a named agent group. Spawns agents with the group\'s shared config (runner, skill, policy).',
      'Use `count` to launch multiple agents in parallel (fractal orchestration).',
      '',
      'Returns array of task_ids immediately (non-blocking). Use get_task_result to check each.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        group: { type: 'string', description: 'Group name to delegate to.' },
        prompt: { type: 'string', description: 'Task description for the agents.' },
        provider: { type: 'string', enum: ['codex', 'antigravity', 'opencode', 'claude'], description: `CLI provider override for this group delegation. Default: the group provider. ${PROVIDER_DEFAULT_NOTE}` },
        model: { type: 'string', description: 'Model override for this group delegation. Default: group profile/model.' },
        ...PROVIDER_REASONING_EFFORT_PROPERTY,
        ...PROVIDER_SERVICE_TIER_PROPERTY,
        approval_mode: { type: 'string', enum: ['yolo', 'auto_edit', 'plan'], description: 'Access mode override passed to child tasks.' },
        agent_slug: { type: 'string', description: 'Agent role slug passed to child tasks.' },
        chat_id: { type: 'string', description: 'Existing chat ID to bind child tasks to.' },
        parent_chat_id: { type: 'string', description: 'Parent chat ID used to create/bind child task chats.' },
        session_id: { type: 'string', description: 'Provider session/thread ID passed through for resumed tasks.' },
        include_dirs: { type: 'array', items: { type: 'string' }, description: 'Scope directories override for child tasks. Default: group include_dirs.' },
        allowed_tools: { type: 'array', items: { type: 'string' }, description: 'Provider tool allowlist override for compatible runners.' },
        ...DELEGATE_CONTEXT_PROPERTIES,
        ...DELEGATE_ADMISSION_PROPERTY,
        ...ROUTING_PROPERTIES,
        on_wait_hint: { type: 'string', description: 'Optional wait hint shown while the task runs.' },
        count: { type: 'number', description: 'Number of agents to spawn. Default: 1.' },
        cwd: { type: 'string', description: 'Working directory. Defaults to current working directory.' },
        timeout: { type: 'number', description: 'Timeout in seconds. Overrides group default.' },
      },
      required: ['group', 'prompt'],
    },
  },
  {
    name: 'send_message',
    description: [
      'Send a message to a channel for inter-agent communication.',
      'Use this to pass structured data between pipeline steps or between any agents.',
      '',
      'Channel conventions:',
      '  - {run_id} — broadcast to all steps in a pipeline run',
      '  - {run_id}:{step_name} — targeted to a specific step',
      '  - any string — ad-hoc channel for custom messaging',
      '',
      'Messages are persisted to disk (survives restarts). Uses JSONL format for concurrent-write safety.',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'Target channel. Use run_id for broadcast, run_id:step_name for targeted.' },
        payload: { description: 'Message payload (any JSON-serializable value).' },
        from: { type: 'string', description: 'Sender identifier (e.g., step name or task description).' },
        cwd: { type: 'string', description: 'Working directory. Defaults to current working directory.' },
      },
      required: ['channel', 'payload'],
    },
  },
  {
    name: 'get_messages',
    description: [
      'Read messages from a channel. Returns all messages in chronological order.',
      '',
      'Channel conventions:',
      '  - {run_id} — read broadcast messages for a pipeline run',
      '  - {run_id}:{step_name} — read messages targeted to a specific step',
      '',
      'Use clear=true to consume messages (delete after reading).',
    ].join('\n'),
    inputSchema: {
      type: 'object',
      properties: {
        channel: { type: 'string', description: 'Channel to read messages from.' },
        clear: { type: 'boolean', description: 'If true, clear the channel after reading (consume mode). Default: false.' },
        cwd: { type: 'string', description: 'Working directory. Defaults to current working directory.' },
      },
      required: ['channel'],
    },
  },
  {
    name: 'save_script',
    description: 'Save a local automation script to the team-memory scripts/ directory. This is useful for zero-token execution nodes.',
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'Name of the script without extension (e.g. "build-checker").' },
        code: { type: 'string', description: 'The raw script code.' },
        ext: { type: 'string', description: 'File extension. Default: "js".' },
        cwd: { type: 'string', description: 'Working directory. Defaults to current working directory.' },
      },
      required: ['name', 'code'],
    },
  },
  {
    name: 'list_scripts',
    description: 'List all locally saved automation scripts.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Working directory. Defaults to current working directory.' },
      },
    },
  },
  {
    name: 'track_files',
    description: 'Track active files in local portal project state. Useful to persist file context between pipeline steps.',
    inputSchema: {
      type: 'object',
      properties: {
        files: { type: 'array', items: { type: 'string' }, description: 'Array of file paths to track.' },
        cwd: { type: 'string', description: 'Working directory. Defaults to current working directory.' },
      },
      required: ['files'],
    },
  },
  {
    name: 'untrack_files',
    description: 'Remove files from the active tracking context.',
    inputSchema: {
      type: 'object',
      properties: {
        files: { type: 'array', items: { type: 'string' }, description: 'Array of file paths to untrack. If empty, clears all.' },
        cwd: { type: 'string', description: 'Working directory. Defaults to current working directory.' },
      },
    },
  },
  {
    name: 'get_tracked_files',
    description: 'Return active files tracked in the current project context.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Working directory. Defaults to current working directory.' },
      },
    },
  },
  {
    name: 'list_workflows',
    description: 'List global workflows plus workflows from the active team-memory workspace/<project>/workflows directory.',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Working directory. Defaults to current working directory.' },
        ...CONTEXT_FILE_HINT_PROPERTY,
      },
    },
  },
  {
    name: 'search_by_tags',
    description: 'Find workflow steps matching all tags. Returns full content for one match and a lightweight list for multiple matches.',
    inputSchema: {
      type: 'object',
      properties: {
        tags: { type: 'array', items: { type: 'string' }, description: 'Tags to match with AND semantics.' },
        cwd: { type: 'string', description: 'Working directory. Defaults to current working directory.' },
        ...CONTEXT_FILE_HINT_PROPERTY,
      },
      required: ['tags'],
    },
  },
  {
    name: 'get_workflow_content',
    description: 'Return markdown content and transition metadata for one workflow step node.',
    inputSchema: {
      type: 'object',
      properties: {
        nodeId: { type: 'string', description: 'Workflow node id, usually a path relative to workflows without .md, optionally prefixed by workspace name.' },
        cwd: { type: 'string', description: 'Working directory. Defaults to current working directory.' },
        ...CONTEXT_FILE_HINT_PROPERTY,
      },
      required: ['nodeId'],
    },
  },
  {
    name: 'get_board_state',
    description: 'Get the current state of the Agent Board (tasks and delegation tree).',
    inputSchema: {
      type: 'object',
      properties: {
        cwd: { type: 'string', description: 'Working directory. Defaults to current working directory.' },
      },
    },
  }
];
  return filterToolDefinitions(tools);
}

/** Backward compat: static export using default context */
export const TOOL_DEFINITIONS = getToolDefinitions();

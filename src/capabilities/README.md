# Capability invocation

A workflow step names a capability (`image.generate`, `speech.transcribe`, `vision.analyze`, `custom.<ns>.<name>`), not a tool or a provider. This folder resolves the capability to an authorized resource, admits the call through the host's operation leases, runs the resource's adapter and returns content-addressed artifact references with an invocation record. Domain rules (framing, voices, acceptance checks) stay in the workflow's skills and repositories.

## Parts

- `contract.js`: the capability vocabulary and input schemas (capability/v1), artifact references, cost classes (free, subscription, paid) and the error set with its classes (terminal, decision, wait).
- `policy.js`: reads and validates `agentPortal.capabilities` in agent-portal.json. Portal owns and edits this policy. Credentials are secret-store references only (`secret-store.js`), one per media provider.
- `resolve.js`: the layered route (global, project, workflow, step, run). Selections take the most specific layer, ceilings and grants only narrow, and pins are kept unless an override record replaces them. Fallback comes only from the selecting layer, and a paid resource needs its own authorization. Portal's preview and the invocation core use this same function.
- `invoke.js`, `attempts.js`, `admission.js`: the invocation core. It checks the contract and the route before dispatch and claims an idempotency key. It reserves quota and holds one operation lease per attempt, so queue time and execution time are measured separately. Cancellation works from any process, and outputs are published only on success.
- `adapters/`: mock, local code (`png-inspect`), agent-native vision, CLI routes (`codex-image-cli`, `browser-capture`) and a stub-only paid HTTP speech adapter. Each adapter checks availability without a paid call.
- `records.js`, `artifacts.js`, `usage.js`: invocation records, artifact manifests and day counters. They live beside the slot ledger.
- `cli.js`: the shell door (`run`, `import`, `preview`, `availability`, `records`, `cancel`).
- `grant.js`, `grant-check.js`: capability grants (capability-grant/v1), resolved per task at intake and checked before every dispatch.
- `requests.js`: approval and reassignment requests (capability-request/v1) that an agent proposes and a human or a higher authority decides.
- `extensions.js`: capabilities that plug in through a descriptor and an adapter, without a change to this folder.

## Grants

An agent invokes a capability only through a grant its task received at intake. The Portal resolves it beside the task's role, skills and context and puts it into the task scope (task-scope/v1 `capabilities`). Agent Pool binds that scope to the per-task secret on the server, so the agent holds the secret and never the grant.

- Authority: only an explicit role grant (`roleGrants.<role>.grant` in the policy) or a decided approval authorizes a capability. Naming one in a layer or a request never does. A capability the workflow or the request names but the role does not hold is listed as denied, with its source and reason.
- Grant view: each granted capability carries its source (`role` or `approval:<id>`), the selected resource and the isolation its operation profile requires and gets on this host. The grant also lists what was requested and what was denied.
- Narrowing only: when the workflow (its defaults and the step) or the task request names capabilities, the role grant keeps only those. Role, effect, allow and cost ceilings of the global and project layers apply as in `resolve.js`, to role grants and approvals alike. A read-only task and a consultation keep read capabilities only. A delegated task never holds more than the task that delegated it. A grant keeps its resources and cost class even when the policy changes later.
- Enforcement (`grantRefusal`, called by `invokeCapability` when the door passes `grant`): no grant, a capability outside it, another project, workflow or step than the grant, run settings other than `resource` and `quality`, or door arguments outside the tool contract (a claimed grant, task or scope) are refused as `permission_denied`. The reason is in `error.details.reason`. Every refusal is recorded before any lease or dispatch. The grant's resources and cost class then become run-layer ceilings.
- Requests: an agent may propose an `approval` (use a capability its grant lacks) or a `reassignment` (give the work to a role that holds it). A human decides by name, or an agent whose role grant lists the capability under `decide`. A task never decides its own request, nor does a task it delegated. A refused decision is kept in the request. An approval is checked against the limits when decided and again when used, and it joins the grant at invocation (`grantWithApprovals`). A reassignment is a recorded decision only.
- Isolation: every attempt and its lease history entry record the isolation it got. An in-process adapter runs in its process's mode, and a profile that requires more is refused before its lease (`isolation_blocked`).
- Operator doors (this CLI, scripts) pass no grant and keep the policy-only behaviour. An agent's own shell can run this CLI too: that path is not covered by grants. Only OS isolation (a sandbox profile) closes it.

## Extensions

A descriptor (capability-extension/v1) declares `custom.<id>.<name>` contracts, the adapters that perform them and the sha256 of every file it ships. The policy lists descriptor paths in `extensions` (absolute paths). Its resources name the extension adapter like a built-in one, so cost, limits, pins, grants and admission apply unchanged.

- A file whose digest differs, a module outside the descriptor's folder (also through a symlink) or an adapter name that shadows another one is refused, and the whole descriptor is skipped. The module is imported only after its digest matched again.
- Process adapters run their child under an operation lease. In an isolated run (`src/isolation`) a child whose environment would leave isolation is not started (`childEnvProblems`).
- Example: `examples/capability-extensions/clay-forest/` renders a scene soundscape offline (forest bed, wind, spatial birds, fern rustle, a wing flap only at a wing gesture, ducking under speech) into a WAV artifact and a cue sheet. It uses code only: no samples, network or playback.

## Decisions

- Capability policy is kept apart from executor capabilities, which are runner guarantees. A CLI can be enabled as a capability resource while its agent provider stays disabled. For example, the Codex image route is a capability resource while Codex stays disabled as an agent provider.
- Admission reuses the operation leases unchanged. A resource concurrency of N is expressed as N exclusive keys `capability:<resource>:<n>`.
- Paid calls are never retried automatically. A paid request whose holder vanished after dispatch is refused as `outcome_unknown` instead of being replayed. Speech adapters reach only loopback stub endpoints in this release.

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

## Decisions

- Capability policy is kept apart from executor capabilities, which are runner guarantees. A CLI can be enabled as a capability resource while its agent provider stays disabled. For example, the Codex image route is a capability resource while Codex stays disabled as an agent provider.
- Admission reuses the operation leases unchanged. A resource concurrency of N is expressed as N exclusive keys `capability:<resource>:<n>`.
- Paid calls are never retried automatically. A paid request whose holder vanished after dispatch is refused as `outcome_unknown` instead of being replayed. Speech adapters reach only loopback stub endpoints in this release.

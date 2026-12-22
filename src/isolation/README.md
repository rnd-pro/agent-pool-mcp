# Isolation: configuration protection and isolated test runs

Product-neutral modules (Node.js built-ins plus the pool's own lease and ledger primitives) that keep tests, demos and review scripts away from real user profiles, and make settings writes recoverable. Any project can use them by naming its own profile folders; Agent Pool and Agent Portal pass `HARNESS_PROFILES` from `src/runtime/paths.js`.

## Modules

- `path-guard.js`: decides whether a resolved destination may be written. In isolation mode it refuses a real profile (also through a symlink), an unsafe isolation root, and a destination in an account home outside the isolation root and the system temp folder (the fallback to the real home). A `base` option keeps a destination inside its own folder (path escapes and symlink aliases) in every mode. It also builds and checks child environments.
- `write-guard.js`: the same profile check on every mutating `node:fs` call of the process (sync, callback, promise and named ESM imports). It covers test code that writes with raw `fs`, which no store-level check can see.
- `safe-json-file.js`: schema check before write, invalid files never replaced silently, atomic replace (temp file, fsync, rename) under a lock with a revision check, private bounded backups, a redacted history (key paths only) and a two-step rollback (preview with a confirmation token, then confirm).
- `test-env-registry.js`: test environments with owner, run identity, paths and consumers (process start identities and operation leases). Cleanup removes only verified disposable paths after the last consumer, also after a killed run, and preserves shared, external or uncertain paths for review.
- `isolated-run.js`: one call for a preload or script (`startIsolatedRun`), or for one child command (`prepareIsolatedChild`): private root, HOME and XDG inside it, isolation variables for children, a refusing `security` first on PATH, write and Keychain guards, registration and cleanup.
- `keychain-guard.js`: no login Keychain access in isolation mode. Product code calls `assertKeychainAllowed` before a Keychain store is used; every `node:child_process` launch of `security` (by path, by name or inside a shell line) is refused before the spawn; isolated children get a refusing `security` shim first on PATH.
- `isolation-modes.js`: Standard, Isolated and Sandbox, the required mode of a run (configured mode, test minimum Isolated, Sandbox for real external CLIs in tests and for risky runs, an explicit request that can only raise it) and the admission check before launch. `availableModes` is the single switch: Sandbox is available while the OS sandbox backend's host probe passes.
- `sandbox/`: the replaceable OS sandbox behind the Sandbox mode (see below).
- `state-file.js`: `readStateJson` reads a missing state file as empty and refuses a damaged one (`CorruptStateError`) without writing, so no writer starts from an empty state over it.

## Isolation modes

- Standard: ordinary work on the real profile.
- Isolated: everything above. Automatic minimum for test profiles and for any run started inside an isolated run.
- Sandbox: OS isolation on top of Isolated, required for end-to-end runs with real external CLIs and for risky operations. It needs a working OS sandbox backend; without one such runs are refused before launch (`sandbox_unavailable`), never downgraded.

The admission fails closed. It refuses a run whose required mode is unavailable, whose path variables are ambiguous (relative or `~`), point into a real profile or lose the isolation markers, or whose PATH lacks the refusing `security` shim (`ambiguous_path`, `real_profile`, `child_env`, `login_keychain`), and a Sandbox run the backend refuses (`sandbox_refused` with the backend's reason). Agent Pool's `op run` records the required and effective mode on the lease and in the history, including refusals (`refused_isolation`).

## Sandbox backend

Orchestration only sees `sandbox/sandbox-backend.js`: `probe()` (cached host check) and `prepareRun()` (the profile of one run, its canary, and the wrapped launch, or a refusal). OS details stay in the backend; other platforms report `platform-unsupported`, and `AGENT_POOL_SANDBOX_BACKEND=none` switches the backend off.

The first backend is macOS Seatbelt: `/usr/bin/sandbox-exec` by absolute path with a profile generated per run (`seatbelt-profile.js`), allow by default plus explicit denies:

- writes only to the run's `home`, `tmp` and named work folders;
- no reads in the account home except the run's inputs (the policy's read paths, the program it starts, the Node.js runtime), no reads of the shared temp folders except the run root;
- no access to credential folders, harness profiles and keychains, also through an input;
- no keychain service lookups, LaunchServices launches, Apple Events or launchd jobs, and no exec of `security`, `open`, `osascript` and `launchctl`;
- network `offline`, or `local`: loopback on the run's leased ports only; unix sockets only inside the run root;
- `node` on PATH is one the run can read: when PATH leads to another installation in the account home, a link in the run's `bin` folder points to the Node.js runtime already granted. It adds no read, write or network access;
- an allowlisted environment (`sandbox-policy.js`); secret-like and MCP variables only when the profile's policy allows them and the caller names them.

Admission, before anything starts:

- the host probe (`seatbelt-probe.js`): macOS, a root-owned `sandbox-exec`, not already inside a sandbox (`already-sandboxed`), the generated profile compiles;
- launch conflicts (`sandbox-compat.js`): a nested sandbox, Chrome (it keeps its own sandbox, which cannot start inside this one) and flags that turn off a CLI's own safeguards are refused;
- the run root, read paths, ports, environment and working folder are checked;
- a canary (`sandbox-canary.js`) under the exact launch tries escaping writes, home, temp and keychain reads, a denied launch, a non-leased port and an outside socket, and checks the environment. One failed probe refuses the run;
- the profile's hash and required blocks are checked again right before the spawn (`profile-tampered`).

The profile of an operation (`profiles.<name>.sandbox`) sets network, read paths, write folders, MCP, secrets, lifetime and cleanup; the run root is registered and removed after the last consumer like an Isolated root.

Limits: Seatbelt is deprecated and its profile language undocumented (the probe and canary turn changes into refusals); allow by default leaves unlisted services and paths outside the home reachable; it is not a boundary against deliberately hostile code; descriptors inherited from the parent bypass path rules; a sandbox cannot nest, so a CLI's own Seatbelt sandbox (Codex tool commands, Claude Code's sandboxed Bash) fails closed inside it; Chrome cannot run inside it with its own sandbox. Linux, Windows, containers, VMs and outbound allowlists are not covered yet.

## Isolation mode

On when any of these holds; children inherit it through the environment:

- `NODE_TEST_CONTEXT` (every `node --test` process);
- `TEST_ISOLATION_MARKER=1` or `TEST_ISOLATION_ROOT=<dir>`;
- `--test` in the Node.js flags, or an entry script named `*.test.js` or `*.spec.js`.

Other variables: `TEST_ISOLATION_RUN_ID` (run identity), `TEST_ISOLATION_REGISTRY_DIR` (registry folder, default `<system temp>/test-isolation-registry-<uid>`), `TEST_ISOLATION_PROTECT` (extra homes treated like the account home, for proofs with synthetic sentinel homes; it only adds protection).

The account home comes from the operating system account (`os.userInfo()`), not from HOME, so moving HOME never lifts the protection.

## Limits

The guard is in-process prevention. It does not cover:

- processes that never load these modules: other runtimes and CLIs (git, a provider CLI, a shell script), native addons, and direct system calls;
- a child started with a scrubbed environment: it loses the markers, and with HOME unset Node.js falls back to the account home (`childEnvProblems` reports this before a spawn);
- a non-Node child that runs `/usr/bin/security` by absolute path or calls the Security framework directly (the shim only catches lookups on PATH);
- worker threads that do not import a module that installs the guard;
- a test that imports nothing from the product before writing (it is still caught when run through a suite preload, or by its file name only if it loads the guard itself).

Where those matter (third-party CLIs in end-to-end runs, untrusted scripts), use the Sandbox mode (OS isolation; macOS Seatbelt today), or for untrusted code a disposable VM. Integrity checks (hashing real files before and after a run) supplement prevention; they detect a change after the fact and do not prevent it.

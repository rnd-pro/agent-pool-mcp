# Isolation: configuration protection and isolated test runs

Product-neutral modules (Node.js built-ins plus the pool's own lease and ledger primitives) that keep tests, demos and review scripts away from real user profiles, and make settings writes recoverable. Any project can use them by naming its own profile folders; Agent Pool and Agent Portal pass `HARNESS_PROFILES` from `src/runtime/paths.js`.

## Modules

- `path-guard.js`: decides whether a resolved destination may be written. In isolation mode it refuses a real profile (also through a symlink), an unsafe isolation root, and a destination in an account home outside the isolation root and the system temp folder (the fallback to the real home). A `base` option keeps a destination inside its own folder (path escapes and symlink aliases) in every mode. It also builds and checks child environments.
- `write-guard.js`: the same profile check on every mutating `node:fs` call of the process (sync, callback, promise and named ESM imports). It covers test code that writes with raw `fs`, which no store-level check can see.
- `safe-json-file.js`: schema check before write, invalid files never replaced silently, atomic replace (temp file, fsync, rename) under a lock with a revision check, private bounded backups, a redacted history (key paths only) and a two-step rollback (preview with a confirmation token, then confirm).
- `test-env-registry.js`: test environments with owner, run identity, paths and consumers (process start identities and operation leases). Cleanup removes only verified disposable paths after the last consumer, also after a killed run, and preserves shared, external or uncertain paths for review.
- `isolated-run.js`: one call for a preload or script (`startIsolatedRun`), or for one child command (`prepareIsolatedChild`): private root, HOME and XDG inside it, isolation variables for children, a refusing `security` first on PATH, write and Keychain guards, registration and cleanup.
- `keychain-guard.js`: no login Keychain access in isolation mode. Product code calls `assertKeychainAllowed` before a Keychain store is used; every `node:child_process` launch of `security` (by path, by name or inside a shell line) is refused before the spawn; isolated children get a refusing `security` shim first on PATH.
- `isolation-modes.js`: Standard, Isolated and Sandbox, the required mode of a run (configured mode, test minimum Isolated, Sandbox for real external CLIs in tests and for risky runs, an explicit request that can only raise it) and the admission check before launch.
- `state-file.js`: `readStateJson` reads a missing state file as empty and refuses a damaged one (`CorruptStateError`) without writing, so no writer starts from an empty state over it.

## Isolation modes

- Standard: ordinary work on the real profile.
- Isolated: everything above. Automatic minimum for test profiles and for any run started inside an isolated run.
- Sandbox: OS isolation on top of Isolated, required for end-to-end runs with real external CLIs and for risky operations. No backend is installed yet, so such runs are refused before launch with the reason `sandbox_unavailable`.

The admission fails closed. It refuses a run whose required mode is unavailable, whose path variables are ambiguous (relative or `~`), point into a real profile or lose the isolation markers, or whose PATH lacks the refusing `security` shim (`ambiguous_path`, `real_profile`, `child_env`, `login_keychain`). Agent Pool's `op run` records the required and effective mode on the lease and in the history, including refusals (`refused_isolation`).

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

Where those matter (third-party CLIs in end-to-end runs, untrusted scripts), use OS isolation: a separate macOS or Linux account, a sandbox profile (`sandbox-exec` on macOS, bubblewrap or a container on Linux) that denies writes to the profile folders, or a disposable VM. Integrity checks (hashing real files before and after a run) supplement prevention; they detect a change after the fact and do not prevent it.

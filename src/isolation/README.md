# Isolation: configuration protection and isolated test runs

Product-neutral modules (Node.js built-ins plus the pool's own lease and ledger primitives) that keep tests, demos and review scripts away from real user profiles, and make settings writes recoverable. Any project can use them by naming its own profile folders; Agent Pool and Agent Portal pass `HARNESS_PROFILES` from `src/runtime/paths.js`.

## Modules

- `path-guard.js`: decides whether a resolved destination may be written. In isolation mode it refuses a real profile (also through a symlink), an unsafe isolation root, and a destination in an account home outside the isolation root and the system temp folder (the fallback to the real home). A `base` option keeps a destination inside its own folder (path escapes and symlink aliases) in every mode. It also builds and checks child environments.
- `write-guard.js`: the same profile check on every mutating `node:fs` call of the process (sync, callback, promise and named ESM imports). It covers test code that writes with raw `fs`, which no store-level check can see.
- `safe-json-file.js`: schema check before write, invalid files never replaced silently, atomic replace (temp file, fsync, rename) under a lock with a revision check, private bounded backups, a redacted history (key paths only) and a two-step rollback (preview with a confirmation token, then confirm).
- `test-env-registry.js`: test environments with owner, run identity, paths and consumers (process start identities and operation leases). Cleanup removes only verified disposable paths after the last consumer, also after a killed run, and preserves shared, external or uncertain paths for review.
- `isolated-run.js`: one call for a preload or script: private root, HOME and XDG inside it, isolation variables for children, write guard, registration and cleanup.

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
- worker threads that do not import a module that installs the guard;
- a test that imports nothing from the product before writing (it is still caught when run through a suite preload, or by its file name only if it loads the guard itself).

Where those matter (third-party CLIs in end-to-end runs, untrusted scripts), use OS isolation: a separate macOS or Linux account, a sandbox profile (`sandbox-exec` on macOS, bubblewrap or a container on Linux) that denies writes to the profile folders, or a disposable VM. Integrity checks (hashing real files before and after a run) supplement prevention; they detect a change after the fact and do not prevent it.

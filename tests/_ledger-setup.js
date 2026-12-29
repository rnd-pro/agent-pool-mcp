// Test-suite preload (via `node --import`): every test process runs in its own isolated run
// (src/isolation/isolated-run.js): a private root in the system temp folder with HOME, XDG and the isolation
// variables inside it, so the suite never reads or writes the real ~/.agent-portal (settings, state,
// per-project folders, the slot ledger, session usage, provider availability) or a provider CLI home. Writes
// into a real profile and login Keychain access are refused in-process, children inherit the isolation through
// the environment (and a refusing `security` first on PATH), and the root is registered and removed after the
// run, or by the next host sweep when this one was killed.
// Running a test file directly (`node --test tests/x.test.js`) without this preload is still guarded: the
// path helpers (runtime/paths.js) install the same guards under the test runner.
import { startIsolatedRun } from '../src/isolation/isolated-run.js';
import { assertDestination } from '../src/isolation/path-guard.js';

const { HARNESS_CLEAR_VARIABLES, HARNESS_PROFILES, harnessIsolatedEnv } = await import('../src/runtime/harness-isolation.js');
const { getGlobalConfigPath, getPortalConfigPath, getPortalStatePath } = await import('../src/runtime/paths.js');

const { home } = await startIsolatedRun({
  owner: 'agent-pool-tests',
  processOwned: true,
  profiles: [...HARNESS_PROFILES],
  prefix: 'agent-pool-test-home',
  clearEnv: [...HARNESS_CLEAR_VARIABLES],
  productEnv: harnessIsolatedEnv,
});

for (let resolved of [home, getGlobalConfigPath(), getPortalConfigPath(), getPortalStatePath()]) {
  assertDestination(resolved, { profiles: [...HARNESS_PROFILES] });
}

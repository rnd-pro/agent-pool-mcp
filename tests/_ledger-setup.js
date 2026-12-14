// Test-suite preload (via `node --import`): every test process runs in its own isolated run
// (src/isolation/isolated-run.js): a private root in the system temp folder with HOME, XDG and the isolation
// variables inside it, so the suite never reads or writes the real ~/.agent-portal (settings, state,
// per-project folders, the slot ledger, session usage, provider availability) or a provider CLI home. Writes
// into a real profile are refused in-process, children inherit the isolation through the environment, and
// the root is registered and removed after the run, or by the next run when this one was killed.
// Running a test file directly (`node --test tests/x.test.js`) without this preload is still guarded: the
// path helpers (runtime/paths.js) install the same write guard under the test runner.
import path from 'node:path';

import { startIsolatedRun } from '../src/isolation/isolated-run.js';
import { assertDestination } from '../src/isolation/path-guard.js';

const { HARNESS_PROFILES, getGlobalConfigPath, getPortalConfigPath, getPortalStatePath } = await import('../src/runtime/paths.js');

// Inherited path variables could point anywhere (also into a real profile): the defaults under the isolated
// HOME apply instead.
let clearEnv = [
  'AGENT_PORTAL_CONFIG_DIR',
  'PORTAL_STATE_DIR',
  'PORTAL_CONFIG_PATH',
  'PORTAL_CONFIG_DIR',
  'PORTAL_LOCAL_GATEWAY_DIR',
  'AGENT_POOL_COOLDOWN_FILE',
  'AGENT_POOL_PROFILE_DIR',
  'AGENT_PORTAL_MEMORY_ROOT',
  'AGENT_PORTAL_SKILLS_ROOT',
  'KIMI_CODE_HOME',
  'CLAUDE_CONFIG_DIR',
  'CODEX_HOME',
];

const { home } = await startIsolatedRun({
  owner: 'agent-pool-tests',
  profiles: [...HARNESS_PROFILES],
  prefix: 'agent-pool-test-home',
  clearEnv,
  productEnv: home => ({
    AGENT_POOL_LEDGER_DIR: path.join(home, 'agent-pool-ledger'),
    AGENT_POOL_SESSION_USAGE_DIR: path.join(home, 'agent-pool-session-usage'),
    AGENT_POOL_AVAILABILITY_FILE: path.join(home, 'agent-pool-availability.json'),
    PORTAL_LOCAL_GATEWAY: 'off',
  }),
});

for (let resolved of [home, getGlobalConfigPath(), getPortalConfigPath(), getPortalStatePath()]) {
  assertDestination(resolved, { profiles: [...HARNESS_PROFILES] });
}

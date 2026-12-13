// Test-suite preload (via `node --import`): every test process runs against its own temporary home, so the
// suite never reads or writes the real ~/.agent-portal (settings, state, per-project folders, the slot
// ledger, session usage, provider availability). HOME moves too, because code that falls back to
// `os.homedir()` would otherwise reach the real home. The paths module refuses the real home under the test
// runner (runtime/paths.js), and this preload checks the resolved paths before any test runs.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const realPortalHome = path.join(os.userInfo().homedir, '.agent-portal');
const testHome = fs.mkdtempSync(path.join(os.tmpdir(), `agent-pool-test-home-${process.pid}-`));

process.env.HOME = testHome;
process.env.USERPROFILE = testHome;
// Overrides that point elsewhere are dropped: the defaults under the temporary HOME apply.
let pathOverrides = [
  'AGENT_PORTAL_CONFIG_DIR',
  'PORTAL_STATE_DIR',
  'PORTAL_CONFIG_PATH',
  'PORTAL_CONFIG_DIR',
];
for (let name of pathOverrides) delete process.env[name];
process.env.AGENT_POOL_LEDGER_DIR = path.join(testHome, 'agent-pool-ledger');
process.env.AGENT_POOL_SESSION_USAGE_DIR = path.join(testHome, 'agent-pool-session-usage');
process.env.AGENT_POOL_AVAILABILITY_FILE = path.join(testHome, 'agent-pool-availability.json');

const { getGlobalConfigPath, getPortalConfigPath, getPortalStatePath } = await import('../src/runtime/paths.js');
let resolvedPaths = [
  os.homedir(),
  getGlobalConfigPath(),
  getPortalConfigPath(),
  getPortalStatePath(),
];
for (let resolved of resolvedPaths) {
  let relative = path.relative(realPortalHome, resolved);
  if (!relative.startsWith('..') && !path.isAbsolute(relative)) {
    throw new Error(`Test isolation: ${resolved} is inside the real ${realPortalHome}.`);
  }
}

process.on('exit', () => {
  fs.rmSync(testHome, {
    recursive: true,
    force: true,
  });
});

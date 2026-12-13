// Test-suite preload (via `node --import`): isolate the slot ledger so the
// suite never writes to the real ~/.agent-portal and tests do not share
// capacity state with a live install. One dir per test process. The same for
// the Claude session usage store.
import os from 'node:os';
import path from 'node:path';

if (!process.env.AGENT_POOL_LEDGER_DIR) {
  process.env.AGENT_POOL_LEDGER_DIR = path.join(
    os.tmpdir(),
    `agent-pool-ledger-test-${process.pid}-${Date.now()}`,
  );
}
if (!process.env.AGENT_POOL_SESSION_USAGE_DIR) {
  process.env.AGENT_POOL_SESSION_USAGE_DIR = path.join(
    os.tmpdir(),
    `agent-pool-session-usage-test-${process.pid}-${Date.now()}`,
  );
}
if (!process.env.AGENT_POOL_AVAILABILITY_FILE) {
  process.env.AGENT_POOL_AVAILABILITY_FILE = path.join(
    os.tmpdir(),
    `agent-pool-availability-test-${process.pid}-${Date.now()}.json`,
  );
}

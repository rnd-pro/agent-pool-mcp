import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// These tests exercise providers that are disabled by default (src/runner/provider-policy.js).
process.env.AGENT_POOL_PROVIDERS = 'claude,codex,antigravity,opencode,kimi';

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'host-admission-test-'));
const MIB = 1024 * 1024;

describe('host admission', () => {
  let admission;
  let processManager;
  let previousCooldownFile;
  let previousAdmission;

  before(async () => {
    previousCooldownFile = process.env.AGENT_POOL_COOLDOWN_FILE;
    previousAdmission = process.env.AGENT_POOL_ADMISSION;
    process.env.AGENT_POOL_COOLDOWN_FILE = path.join(TMP, 'cooldown.json');
    delete process.env.AGENT_POOL_ADMISSION;
    admission = await import('../src/runner/host-admission.js');
    processManager = await import('../src/runner/process-manager.js');
  });

  after(() => {
    processManager.clearRateLimitCooldown();
    if (previousCooldownFile === undefined) delete process.env.AGENT_POOL_COOLDOWN_FILE;
    else process.env.AGENT_POOL_COOLDOWN_FILE = previousCooldownFile;
    if (previousAdmission === undefined) delete process.env.AGENT_POOL_ADMISSION;
    else process.env.AGENT_POOL_ADMISSION = previousAdmission;
    fs.rmSync(TMP, { recursive: true, force: true });
  });

  // A host snapshot in the getSystemLoad shape, built by the real capacity calculation.
  function hostLoad({ cpuCount = 14, loadRatio1m = 0.2, availableMemoryBytes = 8192 * MIB, runningTaskCount = 0 } = {}) {
    let capacity = processManager.calculateCapacity({
      cpuCount,
      loadRatio1m,
      availableMemoryBytes,
      external: 0,
      trackedChildren: runningTaskCount,
      runningTaskCount,
      estimatedNewTaskBytes: 512 * MIB,
      memoryReserveBytes: 512 * MIB,
    });
    return {
      cpu: { count: cpuCount, loadRatio1m },
      memory: { availableBytes: availableMemoryBytes },
      capacity,
    };
  }

  it('admits on an idle host', () => {
    let decision = admission.evaluateHostAdmission({ readLoad: () => hostLoad() });
    assert.equal(decision.admitted, true);
    assert.equal(decision.load.parallelLimit, 15, 'the agents that fit in the available memory');
  });

  it('applies manual reductions to new starts and reports the same limit to the admission queue', () => {
    let decide = (budgetPercent, runningTaskCount) => admission.evaluateHostAdmission({
      budgetPercent,
      runningTaskCount,
      // Memory for seven agents in all; each running one holds its share.
      readLoad: () => hostLoad({ runningTaskCount, availableMemoryBytes: (8 - runningTaskCount) * 512 * MIB }),
    });
    assert.equal(decide(0, 0).reason, 'host_processes');
    assert.equal(decide(1, 0).admitted, true);
    assert.equal(decide(10, 1).admitted, false);
    assert.equal(decide(50, 2).load.parallelLimit, 3);
    assert.equal(decide(50, 3).admitted, false);
    assert.equal(decide(100, 3).admitted, true);
    assert.deepEqual(admission.hostAgentBudget({
      percent: 10,
      running: 3,
      capacity: hostLoad().capacity,
    }), {
      percent: 10,
      mode: 'quiet',
      running: 3,
      limit: 1,
      available: 0,
      draining: true,
    });
  });

  it('refuses with a reason and the load snapshot when the CPU or memory is constrained', () => {
    let cpu = admission.evaluateHostAdmission({ readLoad: () => hostLoad({ loadRatio1m: 1.8 }) });
    assert.equal(cpu.admitted, false);
    assert.equal(cpu.reason, 'host_cpu');
    assert.equal(cpu.notStarted, true);
    assert.equal(cpu.retryAfterMs, null);
    assert.equal(cpu.load.loadRatio1m, 1.8);
    assert.match(cpu.message, /Host is constrained \(cpu: load 1\.8 per CPU\)\. Task not started/);
    assert.doesNotMatch(cpu.message, /Recommended parallel tasks/);

    let memory = admission.evaluateHostAdmission({ readLoad: () => hostLoad({ availableMemoryBytes: 600 * MIB }) });
    assert.equal(memory.reason, 'host_memory');
  });

  it('derives the agent limit from the load: a busy host admits fewer agents', () => {
    let idle = hostLoad({ loadRatio1m: 0.5, runningTaskCount: 3 });
    assert.equal(idle.capacity.recommendedMaxParallelTasks, 18);
    assert.equal(admission.evaluateHostAdmission({ runningTaskCount: 3, readLoad: () => idle }).admitted, true);

    let busy = hostLoad({ loadRatio1m: 1.4, runningTaskCount: 3 });
    assert.equal(busy.capacity.recommendedMaxParallelTasks, 3);
    let refused = admission.evaluateHostAdmission({ runningTaskCount: 3, readLoad: () => busy });
    assert.equal(refused.admitted, false);
    assert.equal(refused.reason, 'host_processes');
    assert.equal(refused.load.parallelLimit, 3);

    let nearlyConstrained = hostLoad({ loadRatio1m: 1.45 });
    assert.equal(nearlyConstrained.capacity.recommendedMaxParallelTasks, 1);
    assert.equal(admission.evaluateHostAdmission({ runningTaskCount: 0, readLoad: () => nearlyConstrained }).admitted, true);
    assert.equal(admission.evaluateHostAdmission({ runningTaskCount: 1, readLoad: () => nearlyConstrained }).reason, 'host_processes');
  });

  it('refuses a cooling provider until the window ends, and the concurrency limit', () => {
    let until = processManager.recordRateLimit({ provider: 'claude', waitMs: 30_000 });
    let cooling = admission.evaluateHostAdmission({ provider: 'claude', readLoad: () => hostLoad() });
    assert.equal(cooling.reason, 'cooldown');
    assert.equal(cooling.until, until);
    assert.ok(cooling.retryAfterMs > 0 && cooling.retryAfterMs <= 30_000);
    assert.equal(admission.evaluateHostAdmission({ provider: 'codex', readLoad: () => hostLoad() }).admitted, true);
    processManager.clearRateLimitCooldown();

    let limited = admission.evaluateHostAdmission({ runningTaskCount: 4, maxConcurrent: 4, readLoad: () => hostLoad() });
    assert.equal(limited.reason, 'concurrency');
  });

  it('skips the host checks with AGENT_POOL_ADMISSION=off', () => {
    process.env.AGENT_POOL_ADMISSION = 'off';
    try {
      assert.equal(admission.evaluateHostAdmission({ readLoad: () => hostLoad({ loadRatio1m: 3 }) }).admitted, true);
    } finally {
      delete process.env.AGENT_POOL_ADMISSION;
    }
  });

  it('returns the refusal as a structured MCP result', () => {
    let refusal = admission.evaluateHostAdmission({ readLoad: () => hostLoad({ loadRatio1m: 2 }) });
    let result = admission.admissionRefusalResult(refusal);
    assert.equal(result.isError, true);
    assert.equal(result.content[0].text, refusal.message);
    assert.equal(result.structuredContent.admission.reason, 'host_cpu');
    assert.equal('admitted' in result.structuredContent.admission, false);
  });

  it('waits without model calls until the host admits, reporting each new reason once', async () => {
    let decisions = [
      { admitted: false, reason: 'host_cpu', message: 'cpu', retryAfterMs: null },
      { admitted: false, reason: 'host_cpu', message: 'cpu', retryAfterMs: null },
      { admitted: false, reason: 'host_processes', message: 'processes', retryAfterMs: null },
      { admitted: true },
    ];
    let reported = [];
    let slept = [];
    let waited = await admission.waitForHostAdmission(() => decisions.shift(), {
      onWait: refusal => reported.push(refusal.reason),
      sleep: async ms => { slept.push(ms); },
    });
    assert.equal(waited.admitted, true);
    assert.deepEqual(reported, ['host_cpu', 'host_processes']);
    assert.deepEqual(slept, [admission.ADMISSION_RECHECK_MS, admission.ADMISSION_RECHECK_MS, admission.ADMISSION_RECHECK_MS]);
  });

  it('wakes at the end of a cooldown and stops when the task is cancelled', async () => {
    let slept = [];
    let cancelled = false;
    let waited = await admission.waitForHostAdmission(
      () => ({ admitted: false, reason: 'cooldown', message: 'cooldown', retryAfterMs: 20_000 }),
      {
        isCancelled: () => cancelled,
        sleep: async ms => { slept.push(ms); cancelled = true; },
      },
    );
    assert.deepEqual(slept, [20_000]);
    assert.equal(waited.admitted, false);
    assert.equal(waited.cancelled, true);
  });

  it('reads a nearly full macOS swap file as memory pressure only when the kernel reports pressure', async () => {
    let { injectedSignals } = await import('../src/operations/host-signals.js');
    let stateAt = pressureLevel => processManager.getSystemLoad({
      agentAdmission: 'memory',
      scanAgents: false,
      runningTaskCount: 0,
      signals: injectedSignals({
        cpuCount: 14,
        load1m: 1,
        totalMb: 24576,
        availableMb: 8192,
        pressureLevel,
        swapTotalMb: 3072,
        swapUsedMb: 3000,
      }),
    }).capacity.state;
    assert.equal(stateAt(1), 'available');
    assert.equal(stateAt(2), 'constrained');
    assert.equal(stateAt(null), 'constrained', 'without a pressure signal swap still counts');
  });
});

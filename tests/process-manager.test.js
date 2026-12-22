import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { setTimeout as delay } from 'node:timers/promises';

import {
  calculateCapacity,
  killGroup,
  parseDarwinVmStatAvailableBytes,
} from '../src/runner/process-manager.js';

function isAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('process manager', () => {
  it('parses reclaimable macOS memory from vm_stat', () => {
    const available = parseDarwinVmStatAvailableBytes(`
Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                     4.
Pages active:                                  10.
Pages inactive:                                5.
Pages speculative:                              3.
Pages wired down:                              20.
`);

    assert.equal(available, (4 + 5 + 3) * 16384);
  });

  it('counts already running children as already allocated memory capacity', () => {
    const capacity = calculateCapacity({
      cpuCount: 8,
      loadRatio1m: 0.2,
      availableMemoryBytes: 512 * 1024 * 1024,
      external: 0,
      trackedChildren: 1,
      runningTaskCount: 1,
      estimatedNewTaskBytes: 512 * 1024 * 1024,
      memoryReserveBytes: 512 * 1024 * 1024,
    });

    assert.equal(capacity.estimatedAdditionalTaskSlots, 0);
    assert.equal(capacity.recommendedMaxParallelTasks, 1);
    assert.equal(capacity.state, 'constrained');
    assert.equal(capacity.reason, 'memory');
  });

  it('shrinks the parallel limit with the host load instead of admitting any number below the gate', () => {
    const limitAt = (loadRatio1m, mode) => calculateCapacity({
      mode,
      cpuCount: 14,
      loadRatio1m,
      availableMemoryBytes: 64 * 1024 * 1024 * 1024,
      external: 0,
      trackedChildren: 0,
      runningTaskCount: 0,
      estimatedNewTaskBytes: 512 * 1024 * 1024,
      memoryReserveBytes: 512 * 1024 * 1024,
    }).recommendedMaxParallelTasks;
    assert.deepEqual([0.5, 1, 1.25, 1.4].map(ratio => limitAt(ratio)), [127, 127, 63, 25], 'the memory headroom, no count of its own');
    assert.deepEqual([0.5, 1, 1.25, 1.4].map(ratio => limitAt(ratio, 'cpu')), [7, 7, 3, 1], 'the explicit cpu mode');
  });

  it('counts launches the measurement does not show yet, so a burst stops at the free cores or memory', () => {
    // Every launch of the burst sees the same idle snapshot, as within the first minute.
    const burst = (input) => {
      let running = 0;
      while (running < 500) {
        const { recommendedMaxParallelTasks } = calculateCapacity({
          cpuCount: 14,
          loadRatio1m: 0.1,
          external: 0,
          trackedChildren: running,
          runningTaskCount: running,
          launchingTaskCount: running,
          estimatedNewTaskBytes: 512 * 1024 * 1024,
          memoryReserveBytes: 512 * 1024 * 1024,
          ...input,
        });
        if (running >= recommendedMaxParallelTasks) break;
        running += 1;
      }
      return running;
    };
    assert.equal(burst({ availableMemoryBytes: 5 * 1024 ** 3 }), 9, 'memory for nine agents');
    const byCpu = burst({ availableMemoryBytes: 64 * 1024 ** 3 });
    assert.ok(byCpu >= 12 && byCpu <= 21, `${byCpu} launches on 14 idle cores`);
    const settled = calculateCapacity({
      cpuCount: 14,
      loadRatio1m: 0.3,
      availableMemoryBytes: 56 * 1024 ** 3,
      external: 0,
      trackedChildren: byCpu,
      runningTaskCount: byCpu,
      launchingTaskCount: 0,
      estimatedNewTaskBytes: 512 * 1024 * 1024,
      memoryReserveBytes: 512 * 1024 * 1024,
    });
    assert.ok(settled.recommendedMaxParallelTasks > byCpu, 'once measured, the next ones may start');
  });

  it('reports no new task capacity when memory is below the per-task estimate', () => {
    const capacity = calculateCapacity({
      cpuCount: 8,
      loadRatio1m: 0.2,
      availableMemoryBytes: 512 * 1024 * 1024,
      external: 0,
      trackedChildren: 0,
      runningTaskCount: 0,
      estimatedNewTaskBytes: 512 * 1024 * 1024,
      memoryReserveBytes: 512 * 1024 * 1024,
    });

    assert.equal(capacity.estimatedAdditionalTaskSlots, 0);
    assert.equal(capacity.recommendedMaxParallelTasks, 0);
    assert.equal(capacity.deficitForNextTaskBytes, 512 * 1024 * 1024);
  });

  it('escalates cleanup for a process group that ignores SIGTERM', async () => {
    let child = spawn(process.execPath, ['-e', `
      process.on('SIGTERM', () => {});
      setInterval(() => {}, 1000);
    `], {
      detached: true,
      stdio: 'ignore',
    });
    child.unref();

    try {
      assert.equal(isAlive(child.pid), true);
      assert.equal(killGroup(child.pid), true);
      await delay(900);
      assert.equal(isAlive(child.pid), false);
    } finally {
      try { process.kill(-child.pid, 'SIGKILL'); } catch {}
      try { process.kill(child.pid, 'SIGKILL'); } catch {}
    }
  });
});

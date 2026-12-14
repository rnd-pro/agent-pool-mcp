import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  SwapOutRate,
  injectedSignals,
  parseDarwinSwapUsage,
  parseDarwinVmStatCounters,
  parseIoregGpuUtilization,
  readHostSignals,
} from '../src/operations/host-signals.js';

const VM_STAT = `Mach Virtual Memory Statistics: (page size of 16384 bytes)
Pages free:                                    98101.
Pages active:                                 337431.
Pages inactive:                               405704.
Pages speculative:                               468.
Pages occupied by compressor:                 513708.
Swapouts:                                     657373.
`;

function darwinRunner({ fail = [] } = {}) {
  return (command, args) => {
    if (fail.includes(command) || fail.includes(args.join(' '))) throw Object.assign(new Error('nope'), { code: 'ENOENT' });
    if (command === 'vm_stat') return VM_STAT;
    if (args.includes('kern.memorystatus_vm_pressure_level')) return '1\n';
    if (args.includes('vm.swapusage')) return 'total = 7168.00M  used = 6048.75M  free = 1119.25M  (encrypted)\n';
    if (command === 'ioreg') return '"PerformanceStatistics" = {"Device Utilization %"=29,"Renderer Utilization %"=29}';
    throw new Error(`unexpected ${command}`);
  };
}

const fixed = {
  platform: 'darwin',
  loadavg: () => [7, 6, 5],
  cpuCount: () => 14,
  totalMemory: () => 24 * 1024 * 1024 * 1024,
  freeMemory: () => 1024 * 1024 * 1024,
  statfs: () => ({ bavail: 1000, blocks: 4000, bsize: 1024 * 1024 }),
};

describe('host signals', () => {
  it('parses swap usage, compressor, swap-outs and GPU utilization', () => {
    assert.deepEqual(parseDarwinSwapUsage('total = 7168.00M  used = 6048.75M  free = 1119.25M'), {
      totalMb: 7168,
      usedMb: 6048.75,
    });
    let counters = parseDarwinVmStatCounters(VM_STAT);
    assert.equal(Math.round(counters.compressorMb), Math.round((513708 * 16384) / 1048576));
    assert.equal(counters.swapOuts, 657373);
    assert.equal(parseIoregGpuUtilization('"Device Utilization %"=12 x "Device Utilization %"=40'), 40);
    assert.equal(parseIoregGpuUtilization('nothing here'), null);
  });

  it('reads every signal on macOS with its source', () => {
    let signals = readHostSignals({
      ...fixed,
      run: darwinRunner(),
      swapOutRate: new SwapOutRate(),
      now: 1000,
    });
    assert.equal(signals.cpu.load1m.value, 7);
    assert.equal(signals.cpu.loadRatio1m.value, 0.5);
    assert.equal(signals.memory.pressureLevel.value, 1);
    assert.equal(signals.swap.usedMb.value, 6048.75);
    assert.ok(signals.swap.usedRatio.value > 0.84 && signals.swap.usedRatio.value < 0.85);
    assert.equal(signals.gpu.utilizationPct.value, 29);
    assert.equal(signals.disk.freeMb.value, 1000);
    assert.ok(signals.memory.availableMb.value > 7000);
    // The swap-out rate needs two samples: the first is missing, with the reason.
    assert.equal(signals.swap.swapOutsPerSec.value, null);
    assert.match(signals.swap.swapOutsPerSec.missing, /first sample/);
    assert.deepEqual(signals.missing, ['swap.swapOutsPerSec']);
  });

  it('marks a failing source as missing instead of zero', () => {
    let signals = readHostSignals({
      ...fixed,
      run: darwinRunner({ fail: ['ioreg', '-n vm.swapusage'] }),
      statfs: () => {
        throw Object.assign(new Error('denied'), { code: 'EACCES' });
      },
      swapOutRate: new SwapOutRate(),
    });
    assert.equal(signals.gpu.utilizationPct.value, null);
    assert.match(signals.gpu.utilizationPct.missing, /ioreg failed/);
    assert.equal(signals.swap.usedRatio.value, null);
    assert.equal(signals.disk.freeMb.value, null);
    assert.match(signals.disk.freeMb.missing, /EACCES/);
    assert.ok(signals.missing.includes('gpu.utilizationPct'));
    assert.ok(signals.missing.includes('disk.freeMb'));
    assert.equal(signals.memory.pressureLevel.value, 1);
  });

  it('computes the swap-out rate from two samples', () => {
    let rate = new SwapOutRate();
    rate.next(100, 0);
    let second = rate.next(160, 2000);
    assert.equal(second.value, 30);
    assert.equal(second.missing, null);
  });

  it('builds injected signals where an omitted value is missing', () => {
    let signals = injectedSignals({
      cpuCount: 8,
      load1m: 4,
      totalMb: 16384,
      availableMb: 8000,
    });
    assert.equal(signals.cpu.loadRatio1m.value, 0.5);
    assert.equal(signals.gpu.utilizationPct.value, null);
    assert.ok(signals.missing.includes('gpu.utilizationPct'));
    assert.ok(signals.missing.includes('memory.pressureLevel'));
  });
});

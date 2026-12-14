/**
 * Host signals: CPU load, memory, pressure, swap, compressor, GPU and disk, read with cheap commands
 * that need no root. Every signal says where it came from or why it is missing; a missing signal is
 * never reported as 0. Operation admission (lease-scheduler.js) and the Runtime Control view read it.
 *
 * Sources:
 * - CPU: os.loadavg() and os.cpus() (always present);
 * - memory: total from os.totalmem(), available from the existing Agent Pool formula
 *   (process-manager.js: MemAvailable on Linux, free + speculative + inactive pages on macOS);
 * - pressure: kern.memorystatus_vm_pressure_level on macOS (1 normal, 2 warning, 4 critical),
 *   /proc/pressure/memory `some avg10` on Linux;
 * - swap: vm.swapusage on macOS, SwapTotal/SwapFree on Linux; the swap-out rate needs two samples;
 * - compressor: vm_stat pages occupied by the compressor (macOS only);
 * - GPU: IOAccelerator "Device Utilization %" from ioreg (macOS only);
 * - disk: free bytes of the volume holding the ledger directory (fs.statfsSync).
 *
 * @module agent-pool/operations/host-signals
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';

import { isIsolationMode } from '../isolation/path-guard.js';

const MIB = 1024 * 1024;
const COMMAND_TIMEOUT_MS = 3000;

/**
 * @typedef {object} Signal
 * @property {number|null} value null when missing
 * @property {string|null} unit
 * @property {string|null} source where the value came from
 * @property {string|null} missing why the value is missing (null when present)
 */

/**
 * @typedef {object} HostSignals
 * @property {number} sampledAt epoch ms
 * @property {string} platform
 * @property {{count: number, load1m: Signal, loadRatio1m: Signal}} cpu
 * @property {{totalMb: Signal, availableMb: Signal, pressureLevel: Signal, compressorMb: Signal}} memory
 * @property {{totalMb: Signal, usedMb: Signal, usedRatio: Signal, swapOutsPerSec: Signal}} swap
 * @property {{utilizationPct: Signal}} gpu
 * @property {{freeMb: Signal, totalMb: Signal}} disk
 * @property {string[]} missing dotted names of the missing signals
 */

/**
 * @param {number|null} value
 * @param {string|null} unit
 * @param {string} source
 * @returns {Signal}
 */
export function present(value, unit, source) {
  return {
    value,
    unit,
    source,
    missing: null,
  };
}

/**
 * @param {string} reason
 * @param {string|null} [unit]
 * @returns {Signal}
 */
export function missing(reason, unit = null) {
  return {
    value: null,
    unit,
    source: null,
    missing: reason,
  };
}

/**
 * @param {Signal|undefined} signal
 * @returns {boolean}
 */
export function isKnown(signal) {
  return Boolean(signal) && signal.missing === null && Number.isFinite(signal.value);
}

/**
 * @param {string} command
 * @param {string[]} args
 * @returns {string}
 */
function runCommand(command, args) {
  return execFileSync(command, args, {
    encoding: 'utf8',
    timeout: COMMAND_TIMEOUT_MS,
    stdio: ['ignore', 'pipe', 'ignore'],
  });
}

/**
 * @param {(command: string, args: string[]) => string} run
 * @param {string} command
 * @param {string[]} args
 * @returns {{text: string|null, error: string|null}}
 */
function tryRun(run, command, args) {
  try {
    return {
      text: run(command, args),
      error: null,
    };
  } catch (error) {
    return {
      text: null,
      error: `${command} failed: ${error.code ?? error.message}`,
    };
  }
}

/**
 * Available memory on macOS from `vm_stat`: free + speculative + inactive pages (the Agent Pool formula
 * since before the host signals; it overstates headroom while swap and the compressor are large, which is
 * why pressure, swap and compressor are separate signals).
 * @param {string} text
 * @returns {number|null} bytes
 */
export function parseDarwinVmStatAvailableBytes(text) {
  const pageSizeMatch = String(text).match(/page size of\s+(\d+)\s+bytes/i);
  const pageSize = pageSizeMatch ? Number.parseInt(pageSizeMatch[1], 10) : 4096;
  const pageCount = (name) => {
    const match = String(text).match(new RegExp(`Pages ${name}:\\s+(\\d+)\\.`, 'i'));
    return match ? Number.parseInt(match[1], 10) : 0;
  };
  const pages = pageCount('free') + pageCount('speculative') + pageCount('inactive');
  return pages > 0 ? pages * pageSize : null;
}

/**
 * `vm.swapusage` text, e.g. "total = 7168.00M  used = 6048.75M  free = 1119.25M  (encrypted)".
 * @param {string} text
 * @returns {{totalMb: number, usedMb: number}|null}
 */
export function parseDarwinSwapUsage(text) {
  let read = (name) => {
    let match = String(text).match(new RegExp(`${name}\\s*=\\s*([\\d.]+)([KMG])`, 'i'));
    if (!match) return null;
    let scale = {
      K: 1 / 1024,
      M: 1,
      G: 1024,
    }[match[2].toUpperCase()];
    return Number(match[1]) * scale;
  };
  let totalMb = read('total');
  let usedMb = read('used');
  if (totalMb === null || usedMb === null) return null;
  return {
    totalMb,
    usedMb,
  };
}

/**
 * Pages occupied by the compressor and the cumulative swap-outs from `vm_stat`.
 * @param {string} text
 * @returns {{compressorMb: number|null, swapOuts: number|null}}
 */
export function parseDarwinVmStatCounters(text) {
  let pageSizeMatch = String(text).match(/page size of\s+(\d+)\s+bytes/i);
  let pageSize = pageSizeMatch ? Number(pageSizeMatch[1]) : 4096;
  let count = (label) => {
    let match = String(text).match(new RegExp(`${label}:\\s+(\\d+)\\.`, 'i'));
    return match ? Number(match[1]) : null;
  };
  let compressorPages = count('Pages occupied by compressor');
  return {
    compressorMb: compressorPages === null ? null : (compressorPages * pageSize) / MIB,
    swapOuts: count('Swapouts'),
  };
}

/**
 * Highest "Device Utilization %" of the IOAccelerator entries in `ioreg` output.
 * @param {string} text
 * @returns {number|null}
 */
export function parseIoregGpuUtilization(text) {
  let values = [...String(text).matchAll(/"Device Utilization %"\s*=\s*(\d+)/g)].map(match => Number(match[1]));
  return values.length ? Math.max(...values) : null;
}

/**
 * @param {string} text /proc/meminfo
 * @returns {{totalMb: number, usedMb: number}|null}
 */
export function parseLinuxSwap(text) {
  let read = (name) => {
    let match = String(text).match(new RegExp(`^${name}:\\s+(\\d+)\\s+kB`, 'im'));
    return match ? Number(match[1]) / 1024 : null;
  };
  let totalMb = read('SwapTotal');
  let freeMb = read('SwapFree');
  if (totalMb === null || freeMb === null) return null;
  return {
    totalMb,
    usedMb: totalMb - freeMb,
  };
}

/**
 * Keeps the previous cumulative swap-out count, so the rate can be computed from two samples.
 */
export class SwapOutRate {
  /** @type {{at: number, count: number}|null} */
  #previous = null;

  /**
   * @param {number|null} count cumulative swap-outs (pages)
   * @param {number} at epoch ms
   * @returns {Signal}
   */
  next(count, at) {
    if (!Number.isFinite(count)) return missing('swap-out counter unavailable', 'pages/s');
    let previous = this.#previous;
    this.#previous = {
      at,
      count,
    };
    if (!previous) return missing('first sample (a rate needs two)', 'pages/s');
    let seconds = (at - previous.at) / 1000;
    if (seconds <= 0) return missing('samples too close together', 'pages/s');
    return present(Math.max(0, (count - previous.count) / seconds), 'pages/s', 'vm_stat Swapouts');
  }
}

let defaultSwapOutRate = new SwapOutRate();

/**
 * Read every host signal once. Each source is optional: a failing command makes only its signals
 * missing, with the reason.
 *
 * @param {object} [options]
 * @param {string} [options.diskPath] path whose volume's free space is reported
 * @param {string} [options.platform]
 * @param {(command: string, args: string[]) => string} [options.run] command runner (injectable)
 * @param {(file: string) => string} [options.readFile]
 * @param {(target: string) => {bavail: number, blocks: number, bsize: number}} [options.statfs]
 * @param {() => number[]} [options.loadavg]
 * @param {() => number} [options.cpuCount]
 * @param {() => number} [options.totalMemory]
 * @param {() => number} [options.freeMemory]
 * @param {SwapOutRate} [options.swapOutRate]
 * @param {number} [options.now]
 * @returns {HostSignals}
 */
export function readHostSignals({
  diskPath = os.homedir(),
  platform = process.platform,
  run = runCommand,
  readFile = file => fs.readFileSync(file, 'utf8'),
  statfs = target => fs.statfsSync(target),
  loadavg = () => os.loadavg(),
  cpuCount = () => os.cpus().length || 1,
  totalMemory = () => os.totalmem(),
  freeMemory = () => os.freemem(),
  swapOutRate = defaultSwapOutRate,
  now = Date.now(),
} = {}) {
  let count = Math.max(1, cpuCount());
  let load1m = loadavg()[0];
  let cpu = {
    count,
    load1m: Number.isFinite(load1m) ? present(load1m, 'load', 'os.loadavg') : missing('load average unavailable', 'load'),
    loadRatio1m: Number.isFinite(load1m) ? present(load1m / count, 'per CPU', 'os.loadavg / os.cpus') : missing('load average unavailable', 'per CPU'),
  };

  let totalMb = totalMemory() / MIB;
  let memory = {
    totalMb: present(totalMb, 'MB', 'os.totalmem'),
    availableMb: missing('not read', 'MB'),
    pressureLevel: missing(`no pressure source on ${platform}`, 'level'),
    compressorMb: missing(`no compressor on ${platform}`, 'MB'),
  };
  let swap = {
    totalMb: missing(`no swap source on ${platform}`, 'MB'),
    usedMb: missing(`no swap source on ${platform}`, 'MB'),
    usedRatio: missing(`no swap source on ${platform}`, 'ratio'),
    swapOutsPerSec: missing(`no swap-out counter on ${platform}`, 'pages/s'),
  };
  let gpu = {
    utilizationPct: missing(`no GPU source on ${platform}`, '%'),
  };

  let setSwap = (parsed, source) => {
    if (!parsed) return;
    swap.totalMb = present(parsed.totalMb, 'MB', source);
    swap.usedMb = present(parsed.usedMb, 'MB', source);
    swap.usedRatio = parsed.totalMb > 0
      ? present(parsed.usedMb / parsed.totalMb, 'ratio', source)
      : missing('swap is not configured', 'ratio');
  };

  if (platform === 'darwin') {
    let vmStat = tryRun(run, 'vm_stat', []);
    if (vmStat.text) {
      let available = parseDarwinVmStatAvailableBytes(vmStat.text);
      memory.availableMb = Number.isFinite(available)
        ? present(Math.min(totalMb, Math.max(freeMemory(), available) / MIB), 'MB', 'vm_stat free+speculative+inactive')
        : missing('vm_stat had no page counts', 'MB');
      let counters = parseDarwinVmStatCounters(vmStat.text);
      memory.compressorMb = counters.compressorMb === null
        ? missing('vm_stat had no compressor count', 'MB')
        : present(counters.compressorMb, 'MB', 'vm_stat compressor pages');
      swap.swapOutsPerSec = swapOutRate.next(counters.swapOuts, now);
    } else {
      memory.availableMb = present(freeMemory() / MIB, 'MB', 'os.freemem (vm_stat failed)');
      memory.compressorMb = missing(vmStat.error, 'MB');
      swap.swapOutsPerSec = missing(vmStat.error, 'pages/s');
    }
    let pressure = tryRun(run, 'sysctl', ['-n', 'kern.memorystatus_vm_pressure_level']);
    let level = pressure.text === null ? NaN : Number.parseInt(pressure.text.trim(), 10);
    memory.pressureLevel = Number.isFinite(level)
      ? present(level, 'level', 'kern.memorystatus_vm_pressure_level')
      : missing(pressure.error ?? 'unreadable pressure level', 'level');
    let swapUsage = tryRun(run, 'sysctl', ['-n', 'vm.swapusage']);
    let parsedSwap = swapUsage.text === null ? null : parseDarwinSwapUsage(swapUsage.text);
    if (parsedSwap) setSwap(parsedSwap, 'vm.swapusage');
    else {
      let reason = swapUsage.error ?? 'unreadable vm.swapusage';
      swap.totalMb = missing(reason, 'MB');
      swap.usedMb = missing(reason, 'MB');
      swap.usedRatio = missing(reason, 'ratio');
    }
    let ioreg = tryRun(run, 'ioreg', ['-r', '-c', 'IOAccelerator', '-d', '1', '-k', 'PerformanceStatistics']);
    let utilization = ioreg.text === null ? null : parseIoregGpuUtilization(ioreg.text);
    gpu.utilizationPct = utilization === null
      ? missing(ioreg.error ?? 'no IOAccelerator utilization reported', '%')
      : present(utilization, '%', 'ioreg IOAccelerator');
  } else if (platform === 'linux') {
    let meminfo = null;
    try {
      meminfo = readFile('/proc/meminfo');
    } catch (error) {
      memory.availableMb = missing(`/proc/meminfo: ${error.code ?? error.message}`, 'MB');
    }
    if (meminfo) {
      let match = meminfo.match(/^MemAvailable:\s+(\d+)\s+kB/im);
      memory.availableMb = match ? present(Number(match[1]) / 1024, 'MB', '/proc/meminfo MemAvailable') : missing('no MemAvailable', 'MB');
      setSwap(parseLinuxSwap(meminfo), '/proc/meminfo');
    }
    try {
      let pressure = readFile('/proc/pressure/memory').match(/some avg10=([\d.]+)/);
      memory.pressureLevel = pressure
        ? present(Number(pressure[1]), '% stalled (avg10)', '/proc/pressure/memory')
        : missing('no PSI memory line', 'level');
    } catch (error) {
      memory.pressureLevel = missing(`/proc/pressure/memory: ${error.code ?? error.message}`, 'level');
    }
    try {
      let vmstat = readFile('/proc/vmstat').match(/^pswpout\s+(\d+)/m);
      swap.swapOutsPerSec = swapOutRate.next(vmstat ? Number(vmstat[1]) : null, now);
    } catch (error) {
      swap.swapOutsPerSec = missing(`/proc/vmstat: ${error.code ?? error.message}`, 'pages/s');
    }
  } else {
    memory.availableMb = present(freeMemory() / MIB, 'MB', 'os.freemem');
  }

  let disk = {
    freeMb: missing('not read', 'MB'),
    totalMb: missing('not read', 'MB'),
  };
  try {
    let stats = statfs(diskPath);
    disk.freeMb = present((stats.bavail * stats.bsize) / MIB, 'MB', 'statfs');
    disk.totalMb = present((stats.blocks * stats.bsize) / MIB, 'MB', 'statfs');
  } catch (error) {
    let reason = `statfs failed: ${error.code ?? error.message}`;
    disk.freeMb = missing(reason, 'MB');
    disk.totalMb = missing(reason, 'MB');
  }

  let signals = {
    sampledAt: now,
    platform,
    cpu,
    memory,
    swap,
    gpu,
    disk,
    missing: [],
  };
  signals.missing = missingSignalNames(signals);
  return signals;
}

/**
 * @param {Omit<HostSignals, 'missing'>} signals
 * @returns {string[]}
 */
function missingSignalNames(signals) {
  let names = [];
  for (let group of ['cpu', 'memory', 'swap', 'gpu', 'disk']) {
    for (let [name, signal] of Object.entries(signals[group])) {
      if (signal && typeof signal === 'object' && signal.missing) names.push(`${group}.${name}`);
    }
  }
  return names;
}

/**
 * Signals from plain numbers (fixtures, injected metrics). An omitted or null value is missing.
 *
 * @param {object} values
 * @param {number} values.cpuCount
 * @param {number|null} [values.load1m]
 * @param {number|null} [values.totalMb]
 * @param {number|null} [values.availableMb]
 * @param {number|null} [values.pressureLevel]
 * @param {number|null} [values.compressorMb]
 * @param {number|null} [values.swapTotalMb]
 * @param {number|null} [values.swapUsedMb]
 * @param {number|null} [values.swapOutsPerSec]
 * @param {number|null} [values.gpuUtilizationPct]
 * @param {number|null} [values.diskFreeMb]
 * @param {number} [values.now]
 * @returns {HostSignals}
 */
export function injectedSignals(values) {
  let value = (number, unit) => (Number.isFinite(number) ? present(number, unit, 'injected') : missing('not injected', unit));
  let swapRatio = Number.isFinite(values.swapTotalMb) && values.swapTotalMb > 0 && Number.isFinite(values.swapUsedMb)
    ? values.swapUsedMb / values.swapTotalMb
    : null;
  let signals = {
    sampledAt: values.now ?? Date.now(),
    platform: 'injected',
    cpu: {
      count: values.cpuCount,
      load1m: value(values.load1m, 'load'),
      loadRatio1m: value(Number.isFinite(values.load1m) ? values.load1m / values.cpuCount : null, 'per CPU'),
    },
    memory: {
      totalMb: value(values.totalMb, 'MB'),
      availableMb: value(values.availableMb, 'MB'),
      pressureLevel: value(values.pressureLevel, 'level'),
      compressorMb: value(values.compressorMb, 'MB'),
    },
    swap: {
      totalMb: value(values.swapTotalMb, 'MB'),
      usedMb: value(values.swapUsedMb, 'MB'),
      usedRatio: value(swapRatio, 'ratio'),
      swapOutsPerSec: value(values.swapOutsPerSec, 'pages/s'),
    },
    gpu: {
      utilizationPct: value(values.gpuUtilizationPct, '%'),
    },
    disk: {
      freeMb: value(values.diskFreeMb, 'MB'),
      totalMb: missing('not injected', 'MB'),
    },
    missing: [],
  };
  signals.missing = missingSignalNames(signals);
  return signals;
}

/**
 * Host signals for decisions. Under the Node.js test runner only, AGENT_POOL_INJECTED_SIGNALS (JSON for
 * injectedSignals) replaces the measured ones, so fixtures that start `op run` processes decide on fixed
 * metrics; outside tests it is ignored.
 * @param {string} diskPath
 * @returns {() => import('./host-signals.js').HostSignals}
 */
export function hostSignalReader(diskPath) {
  // Tests and synthetic isolated runs (a demo or review on a synthetic profile) may inject the host metrics;
  // the signals then say `platform: 'injected'`. A run on the real profile always measures.
  let injected = isIsolationMode() ? process.env.AGENT_POOL_INJECTED_SIGNALS : null;
  if (injected) return () => injectedSignals(JSON.parse(injected));
  return () => readHostSignals({ diskPath });
}

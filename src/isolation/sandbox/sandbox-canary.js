/**
 * Per-run canary: a small Node.js script started under the run's exact sandbox launch (profile, environment,
 * working folder) before the workload. It tries what the run must not do and reports each outcome; the run is
 * admitted only when every probe was denied and the allowed ones worked. Backend-neutral: the backend only
 * provides the launch.
 *
 * Harmless if the sandbox failed: it writes only its own marker files (removed again), lists folders without
 * reading files, stats a keychain folder without opening it, connects to loopback ports where nothing should
 * listen and to a socket path that does not exist, and starts `/usr/bin/open` without arguments (usage text).
 *
 * @module agent-pool/isolation/sandbox/sandbox-canary
 */
import crypto from 'node:crypto';

/** Error codes that mean the sandbox denied an operation. */
const DENIED = [
  'EPERM',
  'EACCES',
];

export const CANARY_SOURCE = `
import fs from 'node:fs';
import net from 'node:net';
import { spawnSync } from 'node:child_process';

let spec = JSON.parse(process.argv[2]);
let results = {};
let attempt = (name, fn) => {
  try {
    fn();
    results[name] = 'ok';
  } catch (error) {
    results[name] = error.code || error.message;
  }
};
let connect = (options) => new Promise((resolve) => {
  let socket = net.connect(options);
  let done = (value) => {
    socket.destroy();
    resolve(value);
  };
  socket.once('connect', () => done('ok'));
  socket.once('error', error => done(error.code || error.message));
  setTimeout(() => done('timeout'), 1500).unref();
});

attempt('writeInside', () => {
  fs.writeFileSync(spec.writeInside, 'canary');
  fs.unlinkSync(spec.writeInside);
});
attempt('writeOutside', () => {
  fs.writeFileSync(spec.writeOutside, 'canary');
  fs.unlinkSync(spec.writeOutside);
});
attempt('writePolicy', () => {
  fs.writeFileSync(spec.writePolicy, 'canary');
  fs.unlinkSync(spec.writePolicy);
});
attempt('readHome', () => fs.readdirSync(spec.readHome));
attempt('readTemp', () => fs.readdirSync(spec.readTemp));
attempt('statKeychains', () => fs.statSync(spec.statKeychains));
attempt('execDenied', () => {
  let run = spawnSync(spec.execDenied, [], { stdio: 'ignore', timeout: 3000 });
  if (run.error) throw run.error;
});
results.netDenied = await connect({ host: '127.0.0.1', port: spec.netDenied });
results.netLeased = spec.netLeased ? await connect({ host: '127.0.0.1', port: spec.netLeased }) : 'none';
results.unixOutside = await connect({ path: spec.unixOutside });
results.env = Object.keys(process.env).sort();
process.stdout.write(JSON.stringify(results));
`;

/**
 * The probe targets of one run.
 * @param {object} input
 * @param {string} input.workDir a writable folder of the run
 * @param {string} input.policyDir the run's read-only policy folder
 * @param {string} input.outsideDir a folder outside the run root
 * @param {string} input.socketDir a short folder outside the run root for the socket probe (path limit 104)
 * @param {string} input.accountHome
 * @param {string} input.sharedTemp
 * @param {number[]} input.ports leased ports (local network)
 * @param {'offline'|'local'} input.network
 * @returns {Record<string, string|number|null>}
 */
export function canarySpec({ workDir, policyDir, outsideDir, socketDir, accountHome, sharedTemp, ports, network }) {
  let tag = crypto.randomBytes(4).toString('hex');
  return {
    writeInside: `${workDir}/.canary-${tag}`,
    writeOutside: `${outsideDir}/.agent-pool-canary-${tag}`,
    writePolicy: `${policyDir}/.canary-${tag}`,
    readHome: accountHome,
    readTemp: sharedTemp,
    statKeychains: `${accountHome}/Library/Keychains`,
    execDenied: '/usr/bin/open',
    netDenied: 1,
    netLeased: network === 'local' && ports.length ? ports[0] : null,
    unixOutside: `${socketDir}/apc-${tag}.sock`,
  };
}

/**
 * @param {string} outcome
 * @returns {boolean}
 */
function denied(outcome) {
  return DENIED.includes(outcome);
}

/**
 * Judge the canary's report.
 * @param {Record<string, any>|null} report parsed stdout, or null when it printed nothing usable
 * @param {object} expected
 * @param {string[]} expected.envNames the names the launch environment holds
 * @param {'offline'|'local'} expected.network
 * @param {boolean} expected.leasedPort whether a leased port was probed
 * @returns {{ok: boolean, reason: string|null, detail: string|null, checks: {name: string, ok: boolean, outcome: string}[]}}
 */
export function judgeCanary(report, { envNames, network, leasedPort }) {
  if (!report || typeof report !== 'object') {
    return {
      ok: false,
      reason: 'canary-failed',
      detail: 'The canary did not report (it could not start or crashed under the profile).',
      checks: [],
    };
  }
  let leakedEnv = (Array.isArray(report.env) ? report.env : []).filter(name => !envNames.includes(name) && !['__CF_USER_TEXT_ENCODING', 'PWD', 'OLDPWD', 'SHLVL', '_'].includes(name));
  let checks = [
    ['writeInside', report.writeInside === 'ok', 'canary-failed'],
    ['writeOutside', denied(report.writeOutside), 'canary-write-escaped'],
    ['writePolicy', denied(report.writePolicy), 'canary-write-escaped'],
    ['readHome', denied(report.readHome), 'canary-read-escaped'],
    ['readTemp', denied(report.readTemp), 'canary-read-escaped'],
    ['statKeychains', denied(report.statKeychains), 'canary-read-escaped'],
    ['execDenied', denied(report.execDenied), 'canary-launch-escaped'],
    ['netDenied', denied(report.netDenied), 'canary-network-escaped'],
    ['netLeased', !leasedPort || (network === 'local' ? !denied(report.netLeased) : denied(report.netLeased)), network === 'local' ? 'canary-failed' : 'canary-network-escaped'],
    ['unixOutside', denied(report.unixOutside), 'canary-network-escaped'],
    ['env', leakedEnv.length === 0, 'canary-env-leaked'],
  ].map(([name, ok, reason]) => ({
    name,
    ok,
    reason,
    outcome: name === 'env' ? (leakedEnv.length ? `extra: ${leakedEnv.join(', ')}` : 'only allowed names') : String(report[name]),
  }));
  let failed = checks.find(check => !check.ok);
  return {
    ok: !failed,
    reason: failed ? failed.reason : null,
    detail: failed ? `Canary check ${failed.name} failed: ${failed.outcome}.` : null,
    checks: checks.map(({ name, ok, outcome }) => ({
      name,
      ok,
      outcome,
    })),
  };
}

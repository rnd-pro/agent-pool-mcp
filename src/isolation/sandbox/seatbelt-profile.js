/**
 * Seatbelt (SBPL) profile of one sandboxed run on macOS, generated from canonical paths: allow by default,
 * then deny what a run must not do. Later rules win, so the protected denies come after the input allows.
 *
 * - writes only to the run's writable folders (its home, temp and named work folders) and a few devices;
 * - no reads in the account home except the run's inputs (metadata of their ancestors only), no reads of the
 *   shared temp folders except the run root;
 * - no reads or writes of credential folders and keychains, even through an input;
 * - no lookup of the keychain services; no launches through LaunchServices, Apple Events or launchd, and no
 *   exec of the Keychain and launch tools;
 * - network `offline`: nothing outbound and no listening; `local`: loopback on the leased ports only. Unix
 *   sockets only inside the run root in both modes.
 *
 * Every path must be absolute and canonical (/tmp is /private/tmp for Seatbelt); quotes, backslashes and
 * control characters are refused instead of escaped.
 *
 * @module agent-pool/isolation/sandbox/seatbelt-profile
 */
import crypto from 'node:crypto';
import path from 'node:path';

export const PROFILE_VERSION = 'agent-pool-seatbelt-1';

/** Blocks every generated profile must contain (checked again before launch). */
export const REQUIRED_BLOCKS = Object.freeze([
  'writes',
  'home-reads',
  'temp-reads',
  'inputs',
  'protected',
  'keychain-services',
  'launch',
  'network',
]);

export const KEYCHAIN_SERVICES = Object.freeze([
  'com.apple.SecurityServer',
  'com.apple.securityd',
  'com.apple.securityd.xpc',
  'com.apple.securityd.general',
  'com.apple.securityd.systemkeychain',
  'com.apple.securityd.ckks',
  'com.apple.security.octagon',
]);

export const DENIED_PROGRAMS = Object.freeze([
  '/usr/bin/security',
  '/usr/bin/open',
  '/bin/launchctl',
  '/usr/bin/osascript',
]);

const DEVICES = Object.freeze([
  '/dev/null',
  '/dev/zero',
  '/dev/tty',
  '/dev/dtracehelper',
]);

const UNSAFE = /["\\\u0000-\u001f\u007f]/;

export class ProfileInputError extends Error {
  /**
   * @param {string} message
   */
  constructor(message) {
    super(message);
    this.name = 'ProfileInputError';
  }
}

/**
 * @param {string} value
 * @param {string} label
 * @returns {string} the value as an SBPL string literal
 */
function quoted(value, label) {
  if (!path.isAbsolute(value) || path.normalize(value) !== value || value.length > 1024) {
    throw new ProfileInputError(`${label} ${JSON.stringify(value)} is not an absolute normalized path`);
  }
  if (UNSAFE.test(value)) throw new ProfileInputError(`${label} ${JSON.stringify(value)} has a quote, backslash or control character`);
  return `"${value}"`;
}

/**
 * Every folder from `top` (included) down to the parent of `target`.
 * @param {string} target
 * @param {string} top
 * @returns {string[]}
 */
function ancestors(target, top) {
  let list = [];
  let current = path.dirname(target);
  while (current === top || current.startsWith(`${top}/`)) {
    list.unshift(current);
    if (current === top) break;
    current = path.dirname(current);
  }
  return list;
}

/**
 * @param {string} name
 * @param {string[]} lines
 * @returns {string}
 */
function block(name, lines) {
  return [`;; block:${name}`, ...lines].join('\n');
}

/**
 * @param {object} input
 * @param {string} input.root canonical run root (inputs and the profile folder inside it are readable)
 * @param {string[]} input.writable canonical folders the run may write (inside the root)
 * @param {string} input.accountHome canonical account home
 * @param {string[]} input.sharedTemps canonical shared temp folders (other runs' roots live there)
 * @param {{path: string, kind: 'dir'|'file'}[]} input.inputs canonical read inputs in the account home
 * @param {string[]} input.protectedPaths canonical credential and keychain folders or files
 * @param {'offline'|'local'} input.network
 * @param {number[]} [input.ports] leased loopback ports (local network)
 * @returns {{text: string, hash: string}}
 */
export function buildSeatbeltProfile({ root, writable, accountHome, sharedTemps, inputs, protectedPaths, network, ports = [] }) {
  let rootQ = quoted(root, 'run root');
  for (let folder of writable) {
    if (folder !== root && !folder.startsWith(`${root}/`)) throw new ProfileInputError(`writable folder ${folder} is outside the run root`);
  }
  for (let port of ports) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new ProfileInputError(`port ${port} is not a valid port`);
  }
  let homeQ = quoted(accountHome, 'account home');
  let metadata = new Set();
  for (let top of [accountHome, ...sharedTemps]) {
    for (let target of [root, ...inputs.map(input => input.path)]) {
      for (let folder of ancestors(target, top)) metadata.add(folder);
    }
  }
  let networkLines = [
    '(deny network-outbound)',
    '(deny network-bind)',
    `(allow network-outbound (remote unix-socket (subpath ${rootQ})))`,
    `(allow network-bind (local unix-socket (subpath ${rootQ})))`,
  ];
  if (network === 'local') {
    for (let port of ports) {
      networkLines.push(`(allow network-outbound (remote ip "localhost:${port}"))`);
      networkLines.push(`(allow network-bind (local ip "localhost:${port}"))`);
    }
  }
  let text = [
    '(version 1)',
    `;; ${PROFILE_VERSION}: generated for one run, read-only, never edited`,
    '(allow default)',
    block('writes', [
      '(deny file-write*)',
      '(allow file-write*',
      ...writable.map(folder => `  (subpath ${quoted(folder, 'writable folder')})`),
      ...DEVICES.map(device => `  (literal "${device}")`),
      '  (regex #"^/dev/fd/[0-9]+$")',
      '  (regex #"^/dev/ttys[0-9]+$"))',
    ]),
    block('home-reads', [
      `(deny file-read* (subpath ${homeQ}))`,
    ]),
    block('temp-reads', sharedTemps.map(temp => `(deny file-read* (subpath ${quoted(temp, 'shared temp')}))`)),
    block('inputs', [
      ...(metadata.size ? [`(allow file-read-metadata ${[...metadata].map(folder => `(literal ${quoted(folder, 'input ancestor')})`).join(' ')})`] : []),
      ...inputs.map(input => `(allow file-read* (${input.kind === 'file' ? 'literal' : 'subpath'} ${quoted(input.path, 'read input')}))`),
      `(allow file-read* (subpath ${rootQ}))`,
    ]),
    block('protected', [
      `(deny file-read* file-write* ${protectedPaths.map(item => `(subpath ${quoted(item, 'protected path')})`).join(' ')})`,
    ]),
    block('keychain-services', [
      `(deny mach-lookup ${KEYCHAIN_SERVICES.map(name => `(global-name "${name}")`).join(' ')})`,
    ]),
    block('launch', [
      '(deny lsopen)',
      '(deny appleevent-send)',
      '(deny job-creation)',
      `(deny process-exec ${DENIED_PROGRAMS.map(program => `(literal "${program}")`).join(' ')})`,
    ]),
    block('network', networkLines),
    '',
  ].join('\n');
  return {
    text,
    hash: profileHash(text),
  };
}

/**
 * @param {string} text
 * @returns {string}
 */
export function profileHash(text) {
  return crypto.createHash('sha256').update(text).digest('hex');
}

/**
 * Whether a profile text is the one generated (hash) and still has every required block.
 * @param {string} text
 * @param {string} hash
 * @returns {string|null} the problem, or null
 */
export function profileProblem(text, hash) {
  if (profileHash(text) !== hash) return 'the profile changed after it was generated';
  let missing = REQUIRED_BLOCKS.filter(name => !text.includes(`;; block:${name}\n`));
  return missing.length ? `the profile lacks ${missing.join(', ')}` : null;
}

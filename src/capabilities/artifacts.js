/**
 * Content-addressed artifacts of capability invocations. An artifact is published only after its
 * invocation succeeded: the bytes move from the invocation's work directory into the store under their
 * sha256, beside a manifest that names every invocation that produced them (route, inputs, task, run,
 * step), stored as `<hex>.manifest.json`. Steps pass `art:sha256:<hex>` references, never bytes.
 *
 * @module agent-pool/capabilities/artifacts
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import { getPortalStatePath } from '../runtime/paths.js';
import { artifactRef, isArtifactRef } from './contract.js';

const EXTENSIONS = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/webp': '.webp',
  'audio/wav': '.wav',
  'audio/mpeg': '.mp3',
  'application/json': '.json',
  'text/plain': '.txt',
};

const MIME_BY_EXTENSION = Object.fromEntries(Object.entries(EXTENSIONS).map(([mime, extension]) => [
  extension,
  mime,
]));

/**
 * @param {string} file
 * @returns {string}
 */
export function mimeOf(file) {
  return MIME_BY_EXTENSION[path.extname(file).toLowerCase()] ?? 'application/octet-stream';
}

/**
 * @param {NodeJS.ProcessEnv} [env]
 * @returns {string}
 */
export function defaultArtifactsDir(env = process.env) {
  return path.resolve(env.AGENT_POOL_ARTIFACTS_DIR || getPortalStatePath('capability-artifacts'));
}

function digestOfFile(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/**
 * @typedef {object} ArtifactProducer
 * @property {string} invocation
 * @property {string} capability
 * @property {string} resource
 * @property {string|null} model
 * @property {string|null} version
 * @property {string|null} taskId
 * @property {string|null} runId
 * @property {string|null} stepId
 * @property {string[]} inputs artifact references of the input
 * @property {string} inputHash sha256 of the normalized input
 */

/**
 * @param {string} [dir]
 */
export function artifactStore(dir = defaultArtifactsDir()) {
  let manifestPath = hex => path.join(dir, `${hex}.manifest.json`);
  let readManifest = (hex) => {
    try {
      return JSON.parse(fs.readFileSync(manifestPath(hex), 'utf8'));
    } catch {
      return null;
    }
  };
  return {
    dir,

    /**
     * Publish a file: copy it under its digest and add the producer to its manifest.
     * @param {string} file
     * @param {object} options
     * @param {string} [options.mime]
     * @param {ArtifactProducer|null} [options.producer]
     * @returns {string} the artifact reference
     */
    put(file, { mime = mimeOf(file), producer = null } = {}) {
      fs.mkdirSync(dir, { recursive: true });
      let hex = digestOfFile(file);
      let target = path.join(dir, `${hex}${EXTENSIONS[mime] ?? ''}`);
      if (!fs.existsSync(target)) {
        let temporary = `${target}.tmp-${process.pid}`;
        fs.copyFileSync(file, temporary);
        fs.renameSync(temporary, target);
      }
      let manifest = readManifest(hex) ?? {
        ref: artifactRef(hex),
        mime,
        size: fs.statSync(target).size,
        file: path.basename(target),
        createdAt: new Date().toISOString(),
        producers: [],
      };
      if (producer && !manifest.producers.some(item => item.invocation === producer.invocation)) manifest.producers.push(producer);
      let temporary = `${manifestPath(hex)}.tmp-${process.pid}`;
      fs.writeFileSync(temporary, `${JSON.stringify(manifest, null, 2)}\n`);
      fs.renameSync(temporary, manifestPath(hex));
      return manifest.ref;
    },

    /**
     * @param {string} ref
     * @returns {string|null} the stored file
     */
    pathOf(ref) {
      if (!isArtifactRef(ref)) return null;
      let manifest = readManifest(ref.slice('art:sha256:'.length));
      if (!manifest) return null;
      let file = path.join(dir, manifest.file);
      return fs.existsSync(file) ? file : null;
    },

    /**
     * @param {string} ref
     * @returns {object|null}
     */
    manifest(ref) {
      return isArtifactRef(ref) ? readManifest(ref.slice('art:sha256:'.length)) : null;
    },
  };
}

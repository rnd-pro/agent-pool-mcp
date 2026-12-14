/**
 * Minimal PNG reading and writing for deterministic, model-free steps: the header facts a workflow checks
 * (size, color type, alpha) and small generated images for mock resources.
 *
 * @module agent-pool/capabilities/png
 */
import zlib from 'node:zlib';

const SIGNATURE = Buffer.from([
  0x89,
  0x50,
  0x4e,
  0x47,
  0x0d,
  0x0a,
  0x1a,
  0x0a,
]);

const COLOR_TYPES = {
  0: 'grayscale',
  2: 'rgb',
  3: 'indexed',
  4: 'grayscale-alpha',
  6: 'rgba',
};

function chunk(type, data) {
  let length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  let body = Buffer.concat([
    Buffer.from(type, 'ascii'),
    data,
  ]);
  let crc = Buffer.alloc(4);
  crc.writeUInt32BE(zlib.crc32(body) >>> 0);
  return Buffer.concat([
    length,
    body,
    crc,
  ]);
}

/**
 * An RGBA PNG of one color.
 *
 * @param {number} width
 * @param {number} height
 * @param {[number, number, number, number]} rgba
 * @returns {Buffer}
 */
export function solidPng(width, height, rgba) {
  let header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 6;
  let row = Buffer.alloc(1 + width * 4);
  for (let x = 0; x < width; x++) row.set(rgba, 1 + x * 4);
  let raw = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    SIGNATURE,
    chunk('IHDR', header),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * Header facts of a PNG, or null when the bytes are not a PNG.
 *
 * @param {Buffer} bytes
 * @returns {{format: 'png', width: number, height: number, bitDepth: number, colorType: string, alpha: boolean}|null}
 */
export function inspectPng(bytes) {
  if (bytes.length < 33 || !bytes.subarray(0, 8).equals(SIGNATURE) || bytes.toString('ascii', 12, 16) !== 'IHDR') return null;
  let colorType = bytes[25];
  let hasTransparencyChunk = bytes.includes(Buffer.from('tRNS', 'ascii'));
  return {
    format: 'png',
    width: bytes.readUInt32BE(16),
    height: bytes.readUInt32BE(20),
    bitDepth: bytes[24],
    colorType: COLOR_TYPES[colorType] ?? `type-${colorType}`,
    alpha: colorType === 4 || colorType === 6 || hasTransparencyChunk,
  };
}

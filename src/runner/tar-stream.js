/**
 * The part of the tar format an archive of plain files needs, as streams: an archive of any size passes through
 * without being held in memory, and `tar` can open it.
 *
 * @module agent-pool/runner/tar-stream
 */

const BLOCK = 512;
const NAME_BYTES = 100;
const LONG_NAME = '././@LongLink';
const LONG_NAME_LIMIT = 4096;
// The size field holds eleven octal digits.
const SIZE_LIMIT = 8 ** 11;
const TYPE_FILE = '0';
const TYPE_LONG_NAME = 'L';

/**
 * @typedef {object} TarFile
 * @property {string} name
 * @property {number} size
 * @property {number} mtimeMs
 * @property {number} [mode]
 */

/**
 * @param {number} size
 * @returns {Buffer} the zeros that fill the last block
 */
function padding(size) {
  return Buffer.alloc((BLOCK - (size % BLOCK)) % BLOCK);
}

function header({ name, size, mtimeMs, mode = 0o600 }, type) {
  if (size >= SIZE_LIMIT) throw new Error(`"${name}" is too large for the archive`);
  let block = Buffer.alloc(BLOCK);
  let octal = (value, start, length) => block.write(`${Math.floor(value).toString(8).padStart(length - 1, '0')}\0`, start, 'latin1');
  block.write(name, 0, NAME_BYTES, 'utf8');
  octal(mode, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  octal(size, 124, 12);
  octal(Math.max(0, mtimeMs / 1000), 136, 12);
  block.write(type, 156, 'latin1');
  block.write('ustar  \0', 257, 'latin1');
  block.fill(' ', 148, 156);
  let sum = block.reduce((total, byte) => total + byte, 0);
  block.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'latin1');
  return block;
}

/**
 * @param {TarFile[]} files
 * @param {(file: TarFile) => AsyncIterable<Buffer>} read must give exactly `size` bytes
 * @returns {AsyncGenerator<Buffer>}
 */
export async function* writeTar(files, read) {
  for (let file of files) {
    let name = Buffer.from(`${file.name}\0`);
    if (name.length > NAME_BYTES) {
      yield header({
        name: LONG_NAME,
        size: name.length,
        mtimeMs: 0,
      }, TYPE_LONG_NAME);
      yield name;
      yield padding(name.length);
    }
    yield header(file, TYPE_FILE);
    yield* read(file);
    yield padding(file.size);
  }
  yield Buffer.alloc(BLOCK * 2);
}

function text(block, start, length) {
  let field = block.subarray(start, start + length);
  let end = field.indexOf(0);
  return field.toString('utf8', 0, end < 0 ? length : end);
}

function assertChecksum(block) {
  let sum = 0;
  for (let index = 0; index < BLOCK; index++) sum += index >= 148 && index < 156 ? 32 : block[index];
  if (parseInt(text(block, 148, 8), 8) !== sum) throw new Error('The archive is damaged: a file header is not valid');
}

/**
 * @param {AsyncIterable<Buffer>} source
 * @returns {{pieces: (size: number) => AsyncGenerator<Buffer>, whole: (size: number) => Promise<Buffer>, end: () => Promise<void>}}
 */
function byteReader(source) {
  let chunks = source[Symbol.asyncIterator]();
  let rest = Buffer.alloc(0);

  async function* pieces(size) {
    while (size > 0) {
      if (!rest.length) {
        let next = await chunks.next();
        if (next.done) throw new Error('The archive is damaged: it ends too early');
        rest = next.value;
      }
      let piece = rest.subarray(0, size);
      rest = rest.subarray(piece.length);
      size -= piece.length;
      if (piece.length) yield piece;
    }
  }

  async function whole(size) {
    let parts = [];
    for await (let piece of pieces(size)) parts.push(piece);
    return Buffer.concat(parts);
  }

  // To the end of the source, so that a decoder in front of it checks its own checksum.
  async function end() {
    while (!(await chunks.next()).done);
  }

  return {
    pieces,
    whole,
    end,
  };
}

/**
 * @param {AsyncIterable<Buffer>} source
 * @param {(file: {name: string, size: number}, content: AsyncIterable<Buffer>) => Promise<void>} onFile must read the
 *   whole content
 * @returns {Promise<void>}
 */
export async function readTar(source, onFile) {
  let { pieces, whole, end } = byteReader(source);
  let longName = null;
  for (;;) {
    let block = await whole(BLOCK);
    if (block.every(byte => byte === 0)) return end();
    assertChecksum(block);
    let size = parseInt(text(block, 124, 12), 8);
    let type = text(block, 156, 1);
    if (type === TYPE_LONG_NAME && size <= LONG_NAME_LIMIT) {
      longName = text(await whole(size), 0, size);
    } else if (type === TYPE_FILE) {
      await onFile({
        name: longName ?? text(block, 0, NAME_BYTES),
        size,
      }, pieces(size));
      longName = null;
    } else {
      throw new Error('The archive is damaged: it holds something other than files');
    }
    await whole(padding(size).length);
  }
}

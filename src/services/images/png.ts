/**
 * Dependency-free PNG codec (8-bit, non-interlaced).
 *
 * The server needs one thing from image maths it cannot get from a vendor: a
 * deterministic way to crop, resize and re-encode a picture with no key, no
 * network and no native module. PNG is the format it can do in pure TypeScript —
 * zlib is in the Node core, and the container is a handful of length-prefixed
 * chunks — so crops and resizes made on the server are always lossless.
 *
 * Supported: colour types 0 (grey), 2 (RGB), 4 (grey+alpha) and 6 (RGBA) at
 * 8 bits per channel. Interlaced and 16-bit PNGs are refused rather than
 * silently mangled; the browser's canvas path handles those.
 */

import { deflateSync, inflateSync } from 'node:zlib';
import { ImageError } from './types.ts';

const SIGNATURE = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/** Decoded pixels, always straight RGBA with no premultiplied alpha. */
export interface RgbaImage {
  width: number;
  height: number;
  data: Uint8Array;
}

const CRC_TABLE = ((): Uint32Array => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
      c = (c & 1) === 1 ? 0xed_b8_83_20 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xff_ff_ff_ff;
  for (let i = 0; i < bytes.length; i += 1) {
    const index = (crc ^ (bytes[i] ?? 0)) & 0xff;
    crc = ((crc >>> 8) ^ (CRC_TABLE[index] ?? 0)) >>> 0;
  }
  return (crc ^ 0xff_ff_ff_ff) >>> 0;
}

export function isPng(bytes: Uint8Array): boolean {
  if (bytes.length < SIGNATURE.length) return false;
  for (let i = 0; i < SIGNATURE.length; i += 1) {
    if (bytes[i] !== SIGNATURE[i]) return false;
  }
  return true;
}

function readU32(bytes: Uint8Array, offset: number): number {
  return (
    (((bytes[offset] ?? 0) << 24) |
      ((bytes[offset + 1] ?? 0) << 16) |
      ((bytes[offset + 2] ?? 0) << 8) |
      (bytes[offset + 3] ?? 0)) >>>
    0
  );
}

function chunkType(bytes: Uint8Array, offset: number): string {
  return String.fromCharCode(
    bytes[offset] ?? 0,
    bytes[offset + 1] ?? 0,
    bytes[offset + 2] ?? 0,
    bytes[offset + 3] ?? 0,
  );
}

const invalid = (message: string): never => {
  throw new ImageError('invalid_image_data', message);
};

/** Decodes a PNG into RGBA pixels. */
export function decodePng(bytes: Uint8Array): RgbaImage {
  if (!isPng(bytes)) invalid('That file is not a PNG.');

  let offset = SIGNATURE.length;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = -1;
  let interlace = 0;
  let sawHeader = false;
  const idat: Uint8Array[] = [];

  while (offset + 8 <= bytes.length) {
    const length = readU32(bytes, offset);
    const type = chunkType(bytes, offset + 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > bytes.length) invalid('The PNG is truncated.');

    if (type === 'IHDR') {
      if (length < 13) invalid('The PNG header is malformed.');
      width = readU32(bytes, dataStart);
      height = readU32(bytes, dataStart + 4);
      bitDepth = bytes[dataStart + 8] ?? 0;
      colorType = bytes[dataStart + 9] ?? -1;
      interlace = bytes[dataStart + 12] ?? 0;
      sawHeader = true;
    } else if (type === 'IDAT') {
      idat.push(bytes.subarray(dataStart, dataEnd));
    } else if (type === 'IEND') {
      break;
    }

    offset = dataEnd + 4; // skip the chunk CRC
  }

  if (!sawHeader) invalid('The PNG has no header.');
  if (width <= 0 || height <= 0) invalid('The PNG has no pixels.');
  if (width > 8192 || height > 8192) invalid('The PNG is larger than 8192 pixels on a side.');
  if (bitDepth !== 8) invalid('Only 8-bit PNGs are supported server-side.');
  if (interlace !== 0) invalid('Interlaced PNGs are not supported server-side.');
  if (colorType !== 0 && colorType !== 2 && colorType !== 4 && colorType !== 6) {
    invalid('Unsupported PNG colour type.');
  }
  if (idat.length === 0) invalid('The PNG has no pixel data.');

  const bytesPerPixel = colorType === 0 ? 1 : colorType === 2 ? 3 : colorType === 4 ? 2 : 4;
  const scanline = width * bytesPerPixel + 1;
  const expected = scanline * height;

  let raw: Uint8Array;
  try {
    raw = new Uint8Array(inflateSync(Buffer.concat(idat.map((part) => Buffer.from(part)))));
  } catch {
    return invalid('The PNG pixel data could not be decompressed.');
  }
  if (raw.length < expected) invalid('The PNG pixel data is incomplete.');

  const channels = bytesPerPixel;
  const stride = width * bytesPerPixel;
  const lines = new Uint8Array(stride * height);

  for (let y = 0; y < height; y += 1) {
    const filter = raw[y * scanline] ?? 0;
    const source = y * scanline + 1;
    const target = y * stride;
    const prior = target - stride;

    for (let x = 0; x < stride; x += 1) {
      const value = raw[source + x] ?? 0;
      const left = x >= bytesPerPixel ? (lines[target + x - bytesPerPixel] ?? 0) : 0;
      const up = y > 0 ? (lines[prior + x] ?? 0) : 0;
      const upLeft = y > 0 && x >= bytesPerPixel ? (lines[prior + x - bytesPerPixel] ?? 0) : 0;

      let restored: number;
      switch (filter) {
        case 0:
          restored = value;
          break;
        case 1:
          restored = value + left;
          break;
        case 2:
          restored = value + up;
          break;
        case 3:
          restored = value + ((left + up) >> 1);
          break;
        case 4:
          restored = value + paeth(left, up, upLeft);
          break;
        default:
          return invalid('The PNG uses an unknown scanline filter.');
      }
      lines[target + x] = restored & 0xff;
    }
  }

  const data = new Uint8Array(width * height * 4);
  for (let i = 0; i < width * height; i += 1) {
    let r: number;
    let g: number;
    let b: number;
    let a: number;
    if (channels === 4) {
      r = lines[i * 4] ?? 0;
      g = lines[i * 4 + 1] ?? 0;
      b = lines[i * 4 + 2] ?? 0;
      a = lines[i * 4 + 3] ?? 255;
    } else if (channels === 3) {
      r = lines[i * 3] ?? 0;
      g = lines[i * 3 + 1] ?? 0;
      b = lines[i * 3 + 2] ?? 0;
      a = 255;
    } else if (channels === 2) {
      r = lines[i * 2] ?? 0;
      g = r;
      b = r;
      a = lines[i * 2 + 1] ?? 255;
    } else {
      r = lines[i] ?? 0;
      g = r;
      b = r;
      a = 255;
    }
    data[i * 4] = r;
    data[i * 4 + 1] = g;
    data[i * 4 + 2] = b;
    data[i * 4 + 3] = a;
  }

  return { width, height, data };
}

function paeth(left: number, up: number, upLeft: number): number {
  const p = left + up - upLeft;
  const pa = Math.abs(p - left);
  const pb = Math.abs(p - up);
  const pc = Math.abs(p - upLeft);
  if (pa <= pb && pa <= pc) return left;
  if (pb <= pc) return up;
  return upLeft;
}

function pngChunk(type: string, data: Uint8Array): Buffer {
  const typeBytes = Buffer.from(type, 'latin1');
  const body = Buffer.concat([typeBytes, Buffer.from(data)]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([length, body, crc]);
}

/** Encodes RGBA pixels as a PNG. */
export function encodePng(image: RgbaImage): Uint8Array {
  if (image.width <= 0 || image.height <= 0) {
    throw new ImageError('invalid_image_data', 'An image needs at least one pixel.');
  }
  const expected = image.width * image.height * 4;
  if (image.data.length < expected) {
    throw new ImageError('invalid_image_data', 'The pixel buffer is shorter than its dimensions.');
  }

  const header = Buffer.alloc(13);
  header.writeUInt32BE(image.width, 0);
  header.writeUInt32BE(image.height, 4);
  header[8] = 8; // bit depth
  header[9] = 6; // RGBA
  header[10] = 0; // deflate
  header[11] = 0; // adaptive filtering
  header[12] = 0; // no interlace

  const stride = image.width * 4;
  const raw = Buffer.alloc((stride + 1) * image.height);
  for (let y = 0; y < image.height; y += 1) {
    const rowStart = y * (stride + 1);
    raw[rowStart] = 0; // filter: none keeps the encoder deterministic
    Buffer.from(image.data.buffer, image.data.byteOffset + y * stride, stride).copy(
      raw,
      rowStart + 1,
    );
  }

  return new Uint8Array(
    Buffer.concat([
      Buffer.from(SIGNATURE),
      pngChunk('IHDR', header),
      pngChunk('IDAT', deflateSync(raw, { level: 9 })),
      pngChunk('IEND', new Uint8Array(0)),
    ]),
  );
}

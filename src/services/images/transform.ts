/**
 * Deterministic image transforms (no key, no network, no native module).
 *
 * Crop, resize and re-encode run on the server for PNG, which is the one format
 * that can be decoded and encoded in pure TypeScript here. JPEG and WebP are
 * decoded by the browser's canvas — which every target browser has — and the
 * resulting bytes are uploaded back and stored verbatim, so "convert to WebP"
 * works end to end without an external service. When a caller asks the server
 * itself to *write* JPEG or WebP, it is told exactly that instead of being
 * handed a mislabelled file.
 *
 * Every other format still gets its dimensions read, so the UI can show real
 * sizes and the routes can validate an upload before storing it.
 */

import { decodePng, encodePng, isPng } from './png.ts';
import { ImageError } from './types.ts';

export type ImageFormat = 'png' | 'jpeg' | 'webp' | 'gif';

export const MIME_BY_FORMAT: Readonly<Record<ImageFormat, string>> = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};

export const EXTENSION_BY_FORMAT: Readonly<Record<ImageFormat, string>> = {
  png: 'png',
  jpeg: 'jpg',
  webp: 'webp',
  gif: 'gif',
};

/** Formats the app accepts on upload. GIF is readable but not offered for edits. */
const ACCEPTED_MIME = new Set(['image/png', 'image/jpeg', 'image/jpg', 'image/webp', 'image/gif']);

export function isAcceptedImageMime(mimeType: string): boolean {
  return ACCEPTED_MIME.has(mimeType.trim().toLowerCase());
}

export interface ImageInfo {
  format: ImageFormat;
  mimeType: string;
  width: number;
  height: number;
}

export interface CropRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface TransformOptions {
  crop?: CropRect;
  resize?: { width: number; height: number };
  /** Target container format. Only `png` can be produced server-side. */
  format?: ImageFormat;
}

const ascii = (bytes: Uint8Array, offset: number, length: number): string =>
  String.fromCharCode(...bytes.subarray(offset, offset + length));

function readU16(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset] ?? 0) << 8) | (bytes[offset + 1] ?? 0);
}

function readU16LE(bytes: Uint8Array, offset: number): number {
  return ((bytes[offset + 1] ?? 0) << 8) | (bytes[offset] ?? 0);
}

function readU32BE(bytes: Uint8Array, offset: number): number {
  return (
    (((bytes[offset] ?? 0) << 24) |
      ((bytes[offset + 1] ?? 0) << 16) |
      ((bytes[offset + 2] ?? 0) << 8) |
      (bytes[offset + 3] ?? 0)) >>>
    0
  );
}

function readU24LE(bytes: Uint8Array, offset: number): number {
  return (
    (bytes[offset] ?? 0) | ((bytes[offset + 1] ?? 0) << 8) | ((bytes[offset + 2] ?? 0) << 16)
  );
}

/** JPEG dimensions, read from the first Start-Of-Frame marker. */
function jpegSize(bytes: Uint8Array): { width: number; height: number } | null {
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) return null;
    const marker = bytes[offset + 1] ?? 0;
    if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) {
      offset += 2;
      continue;
    }
    const length = readU16(bytes, offset + 2);
    if (length < 2) return null;
    const isFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc;
    if (isFrame) {
      if (offset + 9 > bytes.length) return null;
      return { height: readU16(bytes, offset + 5), width: readU16(bytes, offset + 7) };
    }
    offset += 2 + length;
  }
  return null;
}

/** WebP dimensions across the VP8X, VP8 and VP8L container variants. */
function webpSize(bytes: Uint8Array): { width: number; height: number } | null {
  if (bytes.length < 30) return null;
  const kind = ascii(bytes, 12, 4);

  if (kind === 'VP8X') {
    return { width: readU24LE(bytes, 24) + 1, height: readU24LE(bytes, 27) + 1 };
  }

  if (kind === 'VP8 ') {
    // Lossy: the start code 0x9d 0x01 0x2a precedes the 14-bit dimensions.
    if ((bytes[23] ?? 0) !== 0x9d || (bytes[24] ?? 0) !== 0x01 || (bytes[25] ?? 0) !== 0x2a) {
      return null;
    }
    return {
      width: readU16LE(bytes, 26) & 0x3f_ff,
      height: readU16LE(bytes, 28) & 0x3f_ff,
    };
  }

  if (kind === 'VP8L') {
    const bits = readU32BE(bytes, 21);
    return { width: (bits & 0x3f_ff) + 1, height: ((bits >>> 14) & 0x3f_ff) + 1 };
  }

  return null;
}

/**
 * Identifies an image from its magic bytes and reports its pixel size.
 *
 * Returns null — never throws — for anything that is not an image, so callers
 * can decide between "reject this upload" and "this is not an image at all".
 */
export function sniffImage(bytes: Uint8Array): ImageInfo | null {
  if (isPng(bytes)) {
    if (bytes.length < 24) return null;
    const width = readU32BE(bytes, 16);
    const height = readU32BE(bytes, 20);
    if (width <= 0 || height <= 0) return null;
    return { format: 'png', mimeType: MIME_BY_FORMAT.png, width, height };
  }

  if (bytes.length >= 3 && (bytes[0] ?? 0) === 0xff && (bytes[1] ?? 0) === 0xd8 && (bytes[2] ?? 0) === 0xff) {
    const size = jpegSize(bytes);
    if (!size || size.width <= 0 || size.height <= 0) return null;
    return { format: 'jpeg', mimeType: MIME_BY_FORMAT.jpeg, width: size.width, height: size.height };
  }

  if (bytes.length >= 12 && ascii(bytes, 0, 4) === 'RIFF' && ascii(bytes, 8, 4) === 'WEBP') {
    const size = webpSize(bytes);
    if (!size || size.width <= 0 || size.height <= 0) return null;
    return { format: 'webp', mimeType: MIME_BY_FORMAT.webp, width: size.width, height: size.height };
  }

  if (bytes.length >= 10 && ascii(bytes, 0, 3) === 'GIF') {
    return {
      format: 'gif',
      mimeType: MIME_BY_FORMAT.gif,
      width: readU16LE(bytes, 6),
      height: readU16LE(bytes, 8),
    };
  }

  return null;
}

function decodeForTransform(bytes: Uint8Array): ReturnType<typeof decodePng> {
  const info = sniffImage(bytes);
  if (!info) {
    throw new ImageError('invalid_image_data', 'That file is not a readable image.');
  }
  if (info.format !== 'png') {
    throw new ImageError(
      'codec_unavailable',
      `The server can re-encode PNG only; ${info.format.toUpperCase()} transforms run in the browser canvas.`,
      {
        status: 415,
        details: { format: info.format, server_formats: ['png'] },
      },
    );
  }
  return decodePng(bytes);
}

/** Clamps a crop rectangle to the source, refusing an empty result. */
export function normaliseCrop(rect: CropRect, width: number, height: number): CropRect {
  const x = Math.max(0, Math.min(width - 1, Math.floor(rect.x)));
  const y = Math.max(0, Math.min(height - 1, Math.floor(rect.y)));
  const w = Math.max(1, Math.min(width - x, Math.floor(rect.width)));
  const h = Math.max(1, Math.min(height - y, Math.floor(rect.height)));
  return { x, y, width: w, height: h };
}

/** Copies a rectangular region out of an RGBA buffer. */
export function cropPixels(
  image: { width: number; height: number; data: Uint8Array },
  rect: CropRect,
): { width: number; height: number; data: Uint8Array } {
  const area = normaliseCrop(rect, image.width, image.height);
  const data = new Uint8Array(area.width * area.height * 4);

  for (let y = 0; y < area.height; y += 1) {
    for (let x = 0; x < area.width; x += 1) {
      const from = ((area.y + y) * image.width + (area.x + x)) * 4;
      const to = (y * area.width + x) * 4;
      data[to] = image.data[from] ?? 0;
      data[to + 1] = image.data[from + 1] ?? 0;
      data[to + 2] = image.data[from + 2] ?? 0;
      data[to + 3] = image.data[from + 3] ?? 255;
    }
  }

  return { width: area.width, height: area.height, data };
}

/** Bilinear resample of an RGBA buffer. Deterministic and dependency-free. */
export function resizePixels(
  image: { width: number; height: number; data: Uint8Array },
  width: number,
  height: number,
): { width: number; height: number; data: Uint8Array } {
  if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
    throw new ImageError('invalid_request', 'A resize needs positive integer dimensions.');
  }
  if (width > 4096 || height > 4096) {
    throw new ImageError('invalid_request', 'A resize may not exceed 4096 pixels on a side.');
  }

  const data = new Uint8Array(width * height * 4);
  const xScale = image.width / width;
  const yScale = image.height / height;

  const sample = (x: number, y: number, channel: number): number => {
    const sx = Math.min(image.width - 1, Math.max(0, x));
    const sy = Math.min(image.height - 1, Math.max(0, y));
    return image.data[(sy * image.width + sx) * 4 + channel] ?? 0;
  };

  for (let y = 0; y < height; y += 1) {
    // Sample at pixel centres so an exact 2x downscale lands on whole pixels.
    const sourceY = Math.min(image.height - 1, (y + 0.5) * yScale - 0.5);
    const y0 = Math.floor(sourceY);
    const y1 = Math.min(image.height - 1, y0 + 1);
    const fy = sourceY - y0;

    for (let x = 0; x < width; x += 1) {
      const sourceX = Math.min(image.width - 1, (x + 0.5) * xScale - 0.5);
      const x0 = Math.floor(sourceX);
      const x1 = Math.min(image.width - 1, x0 + 1);
      const fx = sourceX - x0;

      for (let channel = 0; channel < 4; channel += 1) {
        const top = sample(x0, y0, channel) * (1 - fx) + sample(x1, y0, channel) * fx;
        const bottom = sample(x0, y1, channel) * (1 - fx) + sample(x1, y1, channel) * fx;
        const value = top * (1 - fy) + bottom * fy;
        data[(y * width + x) * 4 + channel] = Math.max(0, Math.min(255, Math.round(value)));
      }
    }
  }

  return { width, height, data };
}

/**
 * Applies a crop / resize / re-encode to a PNG.
 *
 * Returns the new bytes plus the format that was actually produced.
 */
export function transformImage(
  bytes: Uint8Array,
  options: TransformOptions,
): { bytes: Uint8Array; format: ImageFormat; width: number; height: number } {
  const target = options.format ?? 'png';
  if (target !== 'png') {
    throw new ImageError(
      'codec_unavailable',
      `The server can produce PNG only; ${target.toUpperCase()} encoding runs in the browser canvas.`,
      { status: 415, details: { format: target, server_formats: ['png'] } },
    );
  }

  let image = decodeForTransform(bytes);

  if (options.crop) image = cropPixels(image, options.crop);
  if (options.resize) image = resizePixels(image, options.resize.width, options.resize.height);

  const encoded = encodePng(image);
  return { bytes: encoded, format: 'png', width: image.width, height: image.height };
}

/**
 * Places an image on a larger canvas, centred, filling the border with a colour.
 *
 * This is the deterministic half of outpainting: it widens the frame without a
 * model, and the provider operation then paints the new area.
 */
export function expandCanvas(
  bytes: Uint8Array,
  target: { width: number; height: number },
  background: readonly [number, number, number] = [255, 255, 255],
): { bytes: Uint8Array; width: number; height: number } {
  const source = decodeForTransform(bytes);
  const width = Math.max(source.width, Math.round(target.width));
  const height = Math.max(source.height, Math.round(target.height));
  const data = new Uint8Array(width * height * 4);

  for (let i = 0; i < width * height; i += 1) {
    data[i * 4] = background[0];
    data[i * 4 + 1] = background[1];
    data[i * 4 + 2] = background[2];
    data[i * 4 + 3] = 255;
  }

  const offsetX = Math.floor((width - source.width) / 2);
  const offsetY = Math.floor((height - source.height) / 2);
  for (let y = 0; y < source.height; y += 1) {
    const from = y * source.width * 4;
    const to = ((offsetY + y) * width + offsetX) * 4;
    data.set(source.data.subarray(from, from + source.width * 4), to);
  }

  return { bytes: encodePng({ width, height, data }), width, height };
}

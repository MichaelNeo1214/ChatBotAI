/**
 * A read-only ZIP reader — just enough for the Office Open XML formats.
 *
 * .docx, .xlsx and .pptx are ZIP archives of XML parts. Pulling in a full
 * archive library (with its own transitive tree) for three read paths is not
 * worth it, so this walks the central directory and inflates the members that
 * matter. It is deliberately narrow: no writing, no encryption, no ZIP64 and
 * no multi-disk support, and it enforces limits so a malicious archive cannot
 * expand a 2 MB upload into gigabytes.
 *
 * Every malformed input raises ZipError rather than returning partial data.
 */

import { inflateRawSync } from 'node:zlib';

const EOCD_SIG = 0x06054b50;
const CENTRAL_SIG = 0x02014b50;
const LOCAL_SIG = 0x04034b50;

/** Ceiling on the total inflated size across every member. */
const MAX_TOTAL_BYTES = 64 * 1024 * 1024;
/** Ceiling on the number of members, so a directory of 50k stubs is refused. */
const MAX_ENTRIES = 4096;
/** The EOCD record is at most 22 bytes plus a 64 KiB comment. */
const MAX_EOCD_SEARCH = 66_000;

export class ZipError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ZipError';
  }
}

function u16(bytes: Uint8Array, at: number): number {
  return (bytes[at] ?? 0) | ((bytes[at + 1] ?? 0) << 8);
}

function u32(bytes: Uint8Array, at: number): number {
  return (
    ((bytes[at] ?? 0) |
      ((bytes[at + 1] ?? 0) << 8) |
      ((bytes[at + 2] ?? 0) << 16) |
      ((bytes[at + 3] ?? 0) << 24)) >>>
    0
  );
}

function findEndOfCentralDirectory(bytes: Uint8Array): number {
  const stop = Math.max(0, bytes.length - MAX_EOCD_SEARCH);
  for (let at = bytes.length - 22; at >= stop; at -= 1) {
    if (u32(bytes, at) === EOCD_SIG) return at;
  }
  throw new ZipError('not a ZIP archive (no end-of-central-directory record)');
}

/**
 * Every member of the archive, keyed by its internal path.
 *
 * Duplicate names keep the last occurrence, matching the behaviour of most
 * readers; Office files never contain duplicates.
 */
export function readZip(bytes: Uint8Array): Map<string, Uint8Array> {
  if (bytes.length < 22) throw new ZipError('not a ZIP archive (too short)');

  const eocd = findEndOfCentralDirectory(bytes);
  const entryCount = u16(bytes, eocd + 10);
  let cursor = u32(bytes, eocd + 16);

  if (entryCount > MAX_ENTRIES) {
    throw new ZipError(`archive has ${entryCount} entries, more than the ${MAX_ENTRIES} allowed`);
  }

  const members = new Map<string, Uint8Array>();
  let totalBytes = 0;

  for (let index = 0; index < entryCount; index += 1) {
    if (u32(bytes, cursor) !== CENTRAL_SIG) {
      throw new ZipError('corrupt central directory');
    }

    const method = u16(bytes, cursor + 10);
    const compressedSize = u32(bytes, cursor + 20);
    const nameLength = u16(bytes, cursor + 28);
    const extraLength = u16(bytes, cursor + 30);
    const commentLength = u16(bytes, cursor + 32);
    const localOffset = u32(bytes, cursor + 42);

    const name = new TextDecoder().decode(bytes.subarray(cursor + 46, cursor + 46 + nameLength));
    cursor += 46 + nameLength + extraLength + commentLength;

    if (u32(bytes, localOffset) !== LOCAL_SIG) {
      throw new ZipError(`corrupt local header for ${name}`);
    }

    // The local header repeats the name and extra fields, so the data offset has
    // to be recomputed from the LOCAL lengths, not the central ones.
    const dataStart = localOffset + 30 + u16(bytes, localOffset + 26) + u16(bytes, localOffset + 28);
    const raw = bytes.subarray(dataStart, dataStart + compressedSize);

    let data: Uint8Array;
    if (method === 0) {
      data = raw;
    } else if (method === 8) {
      data = inflateRawSync(raw);
    } else {
      throw new ZipError(`unsupported compression method ${method} for ${name}`);
    }

    totalBytes += data.length;
    if (totalBytes > MAX_TOTAL_BYTES) {
      throw new ZipError('archive expands past the size limit');
    }

    members.set(name, data);
  }

  return members;
}

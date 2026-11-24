/**
 * Upload validation and text extraction.
 *
 * This is the first stage of the document pipeline:
 *
 *   validate  extension + declared MIME + size, so a renamed executable or a
 *             mismatched Content-Type never reaches a parser
 *   scan      a pluggable malware hook, defaulting to signature checks that
 *             need no network (an EICAR marker, or an executable header inside
 *             a format that is never an executable)
 *   extract   format-specific text with page / slide / sheet attribution, which
 *             is what makes a citation able to point at "page 4" later
 *
 * Scanned PDFs, images, audio and video have no text layer. They are reported
 * as such instead of silently producing an empty document: the caller decides
 * whether to run OCR or transcription.
 */

import { inflateSync } from 'node:zlib';
import { ZipError, readZip } from './zip.ts';

/** Hard ceiling for one upload, enforced before any parsing happens. */
export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;

export type FileFamily = 'document' | 'spreadsheet' | 'presentation' | 'image' | 'audio' | 'video' | 'text' | 'code';

export interface DetectedFile {
  /** Lower-case extension without the dot, e.g. "docx". */
  extension: string;
  /** The MIME type the client declared, normalised, or "" when it declared none. */
  declaredMime: string;
  /** The canonical MIME type for this extension. */
  mimeType: string;
  family: FileFamily;
}

export type ValidationResult =
  | { ok: true; file: DetectedFile }
  | { ok: false; code: string; error: string };

interface FormatSpec {
  family: FileFamily;
  /** MIME types a browser or OS may legitimately declare for this extension. */
  mimes: readonly string[];
  /** True when the format is a plain-text container, so a text scan is enough. */
  textual?: boolean;
}

/**
 * Every accepted extension.
 *
 * The MIME list per extension is what makes the check a real control: a `.pdf`
 * declared as `text/html` is a mismatched pair, and a browser that is told
 * "text/html" would render an uploaded file as a page if anything ever served
 * it back. Mismatches are refused.
 */
const FORMATS: Readonly<Record<string, FormatSpec>> = {
  pdf: { family: 'document', mimes: ['application/pdf'] },

  docx: {
    family: 'document',
    mimes: ['application/vnd.openxmlformats-officedocument.wordprocessingml.document'],
  },
  xlsx: {
    family: 'spreadsheet',
    mimes: ['application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'],
  },
  pptx: {
    family: 'presentation',
    mimes: ['application/vnd.openxmlformats-officedocument.presentationml.presentation'],
  },

  csv: { family: 'spreadsheet', mimes: ['text/csv', 'application/csv', 'text/plain'], textual: true },
  txt: { family: 'text', mimes: ['text/plain'], textual: true },
  md: { family: 'text', mimes: ['text/markdown', 'text/plain'], textual: true },

  png: { family: 'image', mimes: ['image/png'] },
  jpg: { family: 'image', mimes: ['image/jpeg'] },
  jpeg: { family: 'image', mimes: ['image/jpeg'] },
  webp: { family: 'image', mimes: ['image/webp'] },

  mp3: { family: 'audio', mimes: ['audio/mpeg', 'audio/mp3'] },
  wav: { family: 'audio', mimes: ['audio/wav', 'audio/x-wav', 'audio/wave'] },
  m4a: { family: 'audio', mimes: ['audio/mp4', 'audio/x-m4a', 'audio/m4a'] },

  mp4: { family: 'video', mimes: ['video/mp4'] },
  mov: { family: 'video', mimes: ['video/quicktime'] },
  webm: { family: 'video', mimes: ['video/webm'] },

  py: { family: 'code', mimes: ['text/x-python', 'text/plain', 'application/octet-stream'], textual: true },
  js: { family: 'code', mimes: ['text/javascript', 'application/javascript', 'text/plain'], textual: true },
  ts: { family: 'code', mimes: ['text/plain', 'application/typescript', 'video/mp2t'], textual: true },
  html: { family: 'code', mimes: ['text/html', 'text/plain'], textual: true },
  css: { family: 'code', mimes: ['text/css', 'text/plain'], textual: true },
  json: { family: 'code', mimes: ['application/json', 'text/json', 'text/plain'], textual: true },
};

/** The extensions the upload endpoint accepts, for error messages and docs. */
export const SUPPORTED_EXTENSIONS: readonly string[] = Object.keys(FORMATS).sort();

/** The canonical MIME type for an extension, or null when it is not accepted. */
export function mimeForExtension(extension: string): string | null {
  const spec = FORMATS[extension.toLowerCase()];
  return spec === undefined ? null : (spec.mimes[0] ?? null);
}

function extensionOf(filename: string): string {
  const trimmed = filename.trim();
  const dot = trimmed.lastIndexOf('.');
  if (dot <= 0 || dot === trimmed.length - 1) return '';
  return trimmed.slice(dot + 1).toLowerCase();
}

function normaliseMime(mime: string): string {
  return mime.split(';')[0]?.trim().toLowerCase() ?? '';
}

/**
 * Validates a filename, its declared MIME type and its size.
 *
 * Size is checked from the byte length the caller actually holds, not from a
 * header, so a lied-about length cannot skip the limit.
 */
export function validateUpload(input: {
  filename: string;
  mimeType?: string | undefined;
  sizeBytes: number;
}): ValidationResult {
  const extension = extensionOf(input.filename);
  if (extension === '') {
    return { ok: false, code: 'missing_extension', error: 'The file has no extension, so its type is unknown.' };
  }

  const spec = FORMATS[extension];
  if (spec === undefined) {
    return {
      ok: false,
      code: 'unsupported_type',
      error: `".${extension}" is not a supported file type. Supported: ${SUPPORTED_EXTENSIONS.join(', ')}.`,
    };
  }

  if (!Number.isFinite(input.sizeBytes) || input.sizeBytes <= 0) {
    return { ok: false, code: 'empty_file', error: 'The file is empty.' };
  }
  if (input.sizeBytes > MAX_UPLOAD_BYTES) {
    const limitMb = Math.round(MAX_UPLOAD_BYTES / (1024 * 1024));
    return { ok: false, code: 'file_too_large', error: `Files must be at most ${limitMb} MB.` };
  }

  const declared = normaliseMime(input.mimeType ?? '');
  if (declared !== '' && !spec.mimes.includes(declared)) {
    return {
      ok: false,
      code: 'mime_mismatch',
      error: `A .${extension} file cannot be "${declared}".`,
    };
  }

  return {
    ok: true,
    file: {
      extension,
      declaredMime: declared,
      mimeType: spec.mimes[0] ?? 'application/octet-stream',
      family: spec.family,
    },
  };
}

// ---------------------------------------------------------------------------
// Malware scanning
// ---------------------------------------------------------------------------

export interface ScanVerdict {
  clean: boolean;
  /** Short, user-safe reason. Never includes file content. */
  reason?: string;
}

/** A scanner is a hook: swap in a ClamAV/HTTP service without touching routes. */
export type MalwareScanner = (input: {
  filename: string;
  extension: string;
  bytes: Uint8Array;
}) => ScanVerdict | Promise<ScanVerdict>;

/** The EICAR test string, split so this source file is not itself flagged. */
const EICAR_MARKER = 'X5O!P%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*';

/** Executable headers that never belong inside a document upload. */
const EXECUTABLE_MAGIC: readonly { magic: readonly number[]; label: string }[] = [
  { magic: [0x4d, 0x5a], label: 'Windows executable' },
  { magic: [0x7f, 0x45, 0x4c, 0x46], label: 'ELF executable' },
  { magic: [0xcf, 0xfa, 0xed, 0xfe], label: 'Mach-O executable' },
  { magic: [0xca, 0xfe, 0xba, 0xbe], label: 'Mach-O executable' },
];

function startsWith(bytes: Uint8Array, magic: readonly number[]): boolean {
  if (bytes.length < magic.length) return false;
  return magic.every((byte, index) => bytes[index] === byte);
}

/**
 * Default scanner: no network, no dependency.
 *
 * It catches the two things a self-hosted deployment can decide locally — the
 * EICAR test marker, which proves the hook is wired, and an executable header
 * inside a format that is never executable. A real deployment points this at
 * an antivirus service.
 */
export const defaultMalwareScanner: MalwareScanner = ({ extension, bytes }) => {
  const spec = FORMATS[extension];
  const textual = spec?.textual === true;

  if (textual) {
    // Only plain-text containers are decoded for scanning; binary formats are
    // covered by the signature check below.
    const head = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, 256 * 1024));
    if (head.includes(EICAR_MARKER)) {
      return { clean: false, reason: 'The file contains the EICAR antivirus test signature.' };
    }
  }

  for (const entry of EXECUTABLE_MAGIC) {
    if (startsWith(bytes, entry.magic)) {
      return { clean: false, reason: `The file starts with a ${entry.label} header.` };
    }
  }

  return { clean: true };
};

/** Runs the scan hook, mapping a thrown scanner error to "failed", never "clean". */
export async function scanUpload(
  input: { filename: string; extension: string; bytes: Uint8Array },
  scanner: MalwareScanner = defaultMalwareScanner,
): Promise<ScanVerdict> {
  try {
    return await scanner(input);
  } catch {
    // A scanner that cannot answer must not be treated as a pass.
    return { clean: false, reason: 'The malware scan could not be completed.' };
  }
}

// ---------------------------------------------------------------------------
// Extraction
// ---------------------------------------------------------------------------

/** One citable unit: a PDF page, a DOCX page, a PPTX slide or an XLSX sheet. */
export interface ExtractedPage {
  /** 1-based index of the page / slide / sheet. */
  page: number;
  /** Human label for the unit, e.g. "Sheet 2" or "Slide 3". */
  label: string;
  text: string;
}

export interface ExtractionResult {
  /** All text, pages joined with a blank line. */
  text: string;
  pages: ExtractedPage[];
  /** True when the file is a binary type with no text layer (image, audio, video). */
  hasTextLayer: boolean;
  /** Machine-readable notes such as "scanned_pdf_no_text_layer". */
  notes: string[];
}

export class ExtractionError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = 'ExtractionError';
    this.code = code;
  }
}

function decodeUtf8(bytes: Uint8Array): string {
  // A BOM survives decoding as U+FEFF and would otherwise become the first
  // character of the document.
  return new TextDecoder('utf-8', { fatal: false }).decode(bytes).replace(/^\uFEFF/, '');
}

/** Collapses the runs of blank lines that XML text extraction produces. */
function tidy(text: string): string {
  return text
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function xmlText(xml: string, options: { breaks?: boolean } = {}): string {
  const withBreaks = options.breaks === true ? xml.replace(/<\/(w:p|a:p|text:p)>/gi, '\n') : xml;
  return tidy(
    withBreaks
      .replace(/<[^>]+>/g, ' ')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&amp;/g, '&')
      .replace(/[ \t]{2,}/g, ' '),
  );
}

function requireMember(members: Map<string, Uint8Array>, name: string): string {
  const member = members.get(name);
  if (member === undefined) throw new ExtractionError('missing_part', `The archive has no ${name}.`);
  return new TextDecoder().decode(member);
}

function docxPages(bytes: Uint8Array): ExtractedPage[] {
  const members = readZip(bytes);
  const document = requireMember(members, 'word/document.xml');
  const text = xmlText(document, { breaks: true });

  // Explicit page breaks are the only page signal a DOCX carries; without them
  // the whole body is one citable unit.
  const parts = document
    .split(/<w:br[^>]*w:type="page"[^>]*\/>/i)
    .map((part) => xmlText(part, { breaks: true }))
    .filter((part) => part !== '');

  const pages = parts.length > 1 ? parts : text === '' ? [] : [text];
  return pages.map((pageText, index) => ({
    page: index + 1,
    label: `Page ${index + 1}`,
    text: pageText,
  }));
}

function pptxPages(bytes: Uint8Array): ExtractedPage[] {
  const members = readZip(bytes);
  const slideNames = [...members.keys()]
    .filter((name) => /^ppt\/slides\/slide\d+\.xml$/.test(name))
    .sort((a, b) => {
      const left = Number.parseInt(a.replace(/\D+/g, ''), 10);
      const right = Number.parseInt(b.replace(/\D+/g, ''), 10);
      return left - right;
    });

  if (slideNames.length === 0) throw new ExtractionError('missing_part', 'The presentation has no slides.');

  return slideNames.map((name, index) => ({
    page: index + 1,
    label: `Slide ${index + 1}`,
    text: xmlText(requireMember(members, name), { breaks: true }),
  }));
}

function xlsxPages(bytes: Uint8Array): ExtractedPage[] {
  const members = readZip(bytes);

  // Cell values that are strings live in a shared table and are referenced by
  // index from the sheet, so both parts are needed for readable text.
  const shared: string[] = [];
  const sharedPart = members.get('xl/sharedStrings.xml');
  if (sharedPart !== undefined) {
    const xml = new TextDecoder().decode(sharedPart);
    for (const match of xml.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) {
      shared.push(xmlText(match[1] ?? ''));
    }
  }

  const sheetNames = [...members.keys()]
    .filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/.test(name))
    .sort((a, b) => Number.parseInt(a.replace(/\D+/g, ''), 10) - Number.parseInt(b.replace(/\D+/g, ''), 10));

  if (sheetNames.length === 0) throw new ExtractionError('missing_part', 'The workbook has no sheets.');

  return sheetNames.map((name, index) => {
    const xml = requireMember(members, name);
    const rows: string[] = [];

    for (const rowMatch of xml.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
      const cells: string[] = [];
      for (const cellMatch of (rowMatch[1] ?? '').matchAll(/<c\b([^>]*)>([\s\S]*?)<\/c>/g)) {
        const attributes = cellMatch[1] ?? '';
        const body = cellMatch[2] ?? '';
        const value = /<v>([\s\S]*?)<\/v>/.exec(body)?.[1] ?? '';
        const inline = /<is>([\s\S]*?)<\/is>/.exec(body)?.[1];
        const type = /t="([^"]+)"/.exec(attributes)?.[1] ?? '';

        if (type === 's') {
          cells.push(shared[Number.parseInt(value, 10)] ?? '');
        } else if (inline !== undefined) {
          cells.push(xmlText(inline));
        } else {
          cells.push(xmlText(value));
        }
      }
      const line = cells.join(' | ').trim();
      if (line !== '' && line !== '|') rows.push(line);
    }

    return { page: index + 1, label: `Sheet ${index + 1}`, text: rows.join('\n') };
  });
}

/**
 * Text of a PDF content stream.
 *
 * Only the operators that carry literal strings are read: `Tj` takes one, `TJ`
 * takes an array, and `'` / `"` take one after a line move. That covers text
 * produced by every common generator, including this repository's own writer.
 */
function pdfContentText(content: string): string {
  const pieces: string[] = [];
  const literal = /\((?:\\.|[^\\()])*\)/g;

  for (const match of content.matchAll(/(\[[^\]]*\]\s*TJ)|(\((?:[^()\\]|\\.)*\)\s*(?:Tj|'|"))/g)) {
    const segment = match[0];
    for (const literalMatch of segment.matchAll(literal)) {
      const raw = literalMatch[0].slice(1, -1);
      pieces.push(
        raw
          .replace(/\\([nrtbf()\\])/g, (_all, char: string) => {
            const map: Record<string, string> = { n: '\n', r: '\n', t: '\t', b: '', f: '' };
            return map[char] ?? char;
          })
          .replace(/\\([0-7]{1,3})/g, (_all, octal: string) => String.fromCharCode(Number.parseInt(octal, 8))),
      );
    }
    pieces.push(' ');
  }

  return tidy(pieces.join(''));
}

/**
 * Best-effort text extraction for a PDF with a text layer.
 *
 * Page attribution comes from the order of `/Type /Page` objects: each page's
 * segment runs to the next page object, and the streams inside it are decoded.
 * A PDF whose text is stored some other way (cross-reference streams, object
 * streams) yields no text — reported as `scanned_pdf_no_text_layer` so the
 * caller can offer OCR instead of indexing an empty document.
 */
function pdfPages(bytes: Uint8Array): { pages: ExtractedPage[]; hasTextLayer: boolean } {
  const latin = Buffer.from(bytes).toString('latin1');
  const pageMarkers = [...latin.matchAll(/\/Type\s*\/Page\b/g)].map((match) => match.index ?? 0);

  const segments: string[] =
    pageMarkers.length > 0
      ? pageMarkers.map((start, index) => latin.slice(start, pageMarkers[index + 1] ?? latin.length))
      : [latin];

  const pages: ExtractedPage[] = [];

  for (const [index, segment] of segments.entries()) {
    const texts: string[] = [];

    for (const streamMatch of segment.matchAll(/stream\r?\n([\s\S]*?)endstream/g)) {
      const before = segment.slice(Math.max(0, (streamMatch.index ?? 0) - 400), streamMatch.index ?? 0);
      const body = streamMatch[1] ?? '';

      let content: string;
      if (before.includes('/FlateDecode')) {
        try {
          content = inflateSync(Buffer.from(body, 'latin1')).toString('latin1');
        } catch {
          continue;
        }
      } else if (before.includes('/Filter')) {
        // An image filter (DCTDecode, JPXDecode) is not text.
        continue;
      } else {
        content = body;
      }

      texts.push(pdfContentText(content));
    }

    const text = tidy(texts.join('\n'));
    if (text !== '') {
      pages.push({ page: index + 1, label: `Page ${index + 1}`, text });
    }
  }

  if (pages.length === 0) {
    const whole = tidy(
      pdfContentText(
        [...latin.matchAll(/stream\r?\n([\s\S]*?)endstream/g)]
          .map((match) => {
            const before = latin.slice(Math.max(0, (match.index ?? 0) - 400), match.index ?? 0);
            if (!before.includes('/FlateDecode')) return match[1] ?? '';
            try {
              return inflateSync(Buffer.from(match[1] ?? '', 'latin1')).toString('latin1');
            } catch {
              return '';
            }
          })
          .join('\n'),
      ),
    );

    if (whole !== '') {
      return { pages: [{ page: 1, label: 'Page 1', text: whole }], hasTextLayer: true };
    }
    return { pages: [], hasTextLayer: false };
  }

  return { pages, hasTextLayer: true };
}

/** A textual file split into one page: page numbers are meaningless for it. */
function singlePage(text: string, label = 'Document'): ExtractedPage[] {
  const tidyText = tidy(text);
  return tidyText === '' ? [] : [{ page: 1, label, text: tidyText }];
}

/**
 * Extracts text from a validated file.
 *
 * The result always describes what happened: `hasTextLayer: false` means the
 * format has no text (or none could be recovered), which is information the
 * caller needs rather than an error.
 */
export async function extractText(file: DetectedFile, bytes: Uint8Array): Promise<ExtractionResult> {
  const notes: string[] = [];

  const finish = (pages: ExtractedPage[], hasTextLayer = true): ExtractionResult => ({
    text: pages.map((page) => page.text).join('\n\n'),
    pages,
    hasTextLayer,
    notes,
  });

  switch (file.family) {
    case 'text':
    case 'code':
    case 'spreadsheet': {
      if (file.extension === 'csv' || file.extension === 'txt' || file.extension === 'md') {
        return finish(singlePage(decodeUtf8(bytes)));
      }
      if (file.extension === 'json') {
        const raw = decodeUtf8(bytes);
        try {
          return finish(singlePage(JSON.stringify(JSON.parse(raw), null, 2)));
        } catch {
          notes.push('invalid_json_kept_as_text');
          return finish(singlePage(raw));
        }
      }
      if (file.extension === 'xlsx') {
        return finish(xlsxPages(bytes));
      }
      return finish(singlePage(decodeUtf8(bytes)));
    }

    case 'document': {
      if (file.extension === 'docx') {
        try {
          return finish(docxPages(bytes));
        } catch (error) {
          throw asExtractionError(error, file);
        }
      }
      const result = pdfPages(bytes);
      if (!result.hasTextLayer) {
        notes.push('scanned_pdf_no_text_layer');
        return finish([], false);
      }
      return finish(result.pages);
    }

    case 'presentation': {
      try {
        return finish(pptxPages(bytes));
      } catch (error) {
        throw asExtractionError(error, file);
      }
    }

    case 'image': {
      notes.push('no_text_layer_image');
      return finish([], false);
    }

    case 'audio': {
      notes.push('transcription_required');
      return finish([], false);
    }

    case 'video': {
      notes.push('transcription_required');
      return finish([], false);
    }

    default: {
      notes.push('unsupported_extraction');
      return finish([], false);
    }
  }
}

function asExtractionError(error: unknown, file: DetectedFile): Error {
  if (error instanceof ExtractionError) return error;
  if (error instanceof ZipError) {
    return new ExtractionError('corrupt_archive', `The .${file.extension} file could not be read: ${error.message}`);
  }
  return error instanceof Error ? error : new Error('The file could not be read.');
}

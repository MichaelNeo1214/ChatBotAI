/**
 * Structure-aware chunking.
 *
 * Chunks are the retrieval unit AND the citation unit, so each one carries the
 * page it came from and the nearest heading above it. Splitting on paragraphs
 * first (and only falling back to a hard cut for a paragraph that is itself too
 * long) keeps a sentence intact, which is what makes a retrieved chunk readable
 * in a citation.
 *
 * Overlap is carried forward as whole trailing lines rather than a blind
 * character slice, so a chunk never begins or ends mid-word.
 */

import type { ExtractedPage } from '../files/extract.ts';

export interface DocumentChunk {
  /** 0-based position within the document. */
  index: number;
  content: string;
  /** 1-based page / slide / sheet the chunk starts on. */
  page: number;
  pageLabel: string;
  /** Nearest heading above the chunk, when the document has one. */
  section: string | null;
  /** Offsets within the page text, for highlighting on the source view. */
  charStart: number;
  charEnd: number;
}

export interface ChunkOptions {
  maxChars?: number;
  overlapChars?: number;
}

export const DEFAULT_CHUNK_SIZE = 1000;
export const DEFAULT_CHUNK_OVERLAP = 200;

/** A line that introduces a section rather than continuing one. */
function headingOf(line: string): string | null {
  const trimmed = line.trim();
  if (trimmed === '') return null;

  // Markdown headings, which also covers exported notes and READMEs.
  const hashes = /^(#{1,6})\s+(.+)$/.exec(trimmed);
  if (hashes !== null) return (hashes[2] ?? '').trim();

  // A short Title Case / ALL CAPS line with no terminal punctuation reads as a
  // heading in documents that carry no markup at all.
  if (trimmed.length <= 80 && !/[.!?:;,]$/.test(trimmed) && /^[A-Z0-9]/.test(trimmed)) {
    const words = trimmed.split(/\s+/);
    if (words.length <= 10 && (trimmed === trimmed.toUpperCase() || words.every((word) => /^[A-Z]/.test(word) || /^\d/.test(word)))) {
      return trimmed;
    }
  }

  return null;
}

function splitLongParagraph(paragraph: string, maxChars: number): string[] {
  const pieces: string[] = [];
  let rest = paragraph;

  while (rest.length > maxChars) {
    // Prefer the last sentence end inside the window; fall back to the last
    // space, and only then to a hard cut.
    const window = rest.slice(0, maxChars);
    const sentenceEnd = Math.max(window.lastIndexOf('. '), window.lastIndexOf('! '), window.lastIndexOf('? '));
    const cutAt = sentenceEnd > maxChars * 0.5 ? sentenceEnd + 1 : window.lastIndexOf(' ');
    const cut = cutAt > 0 ? cutAt : maxChars;

    pieces.push(rest.slice(0, cut).trim());
    rest = rest.slice(cut).trim();
  }

  if (rest !== '') pieces.push(rest);
  return pieces;
}

/** Trailing whole lines of `text` that fit in `budget` characters. */
function trailingOverlap(text: string, budget: number): string {
  if (budget <= 0) return '';

  const lines = text.split('\n');
  const kept: string[] = [];
  let used = 0;

  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const line = lines[index] ?? '';
    if (used + line.length + 1 > budget) break;
    kept.unshift(line);
    used += line.length + 1;
  }

  const overlap = kept.join('\n').trim();
  // A single enormous line would blow the budget; skip the overlap instead.
  return overlap.length > budget ? '' : overlap;
}

/**
 * Splits extracted pages into chunks.
 *
 * `pages` is what extraction produced, so a page boundary always starts a new
 * chunk: a citation must never straddle two pages and claim one of them.
 */
export function chunkPages(pages: readonly ExtractedPage[], options: ChunkOptions = {}): DocumentChunk[] {
  const maxChars = Math.max(200, options.maxChars ?? DEFAULT_CHUNK_SIZE);
  const overlapChars = Math.min(Math.max(0, options.overlapChars ?? DEFAULT_CHUNK_OVERLAP), Math.floor(maxChars / 2));

  const chunks: DocumentChunk[] = [];
  let section: string | null = null;

  for (const page of pages) {
    const text = page.text;
    if (text.trim() === '') continue;

    let buffer = '';
    let cursor = 0;
    let bufferStart = 0;
    let bufferSection = section;
    const paragraphs = text.split(/\n{2,}/);

    const flush = (endAt: number): void => {
      const content = buffer.trim();
      if (content !== '') {
        chunks.push({
          index: chunks.length,
          content,
          page: page.page,
          pageLabel: page.label,
          section: bufferSection,
          charStart: bufferStart,
          charEnd: Math.min(endAt, text.length),
        });
      }

      const carry = overlapChars > 0 ? trailingOverlap(content, overlapChars) : '';
      buffer = carry === '' ? '' : `${carry}\n\n`;
      bufferStart = Math.max(0, endAt - carry.length);
      bufferSection = section;
    };

    for (const paragraph of paragraphs) {
      const trimmed = paragraph.trim();
      if (trimmed === '') continue;

      // Headings inside the document update the section the following text
      // belongs to, and are kept in the chunk text so the model sees them too.
      for (const line of trimmed.split('\n')) {
        const heading = headingOf(line);
        if (heading !== null) section = heading;
      }

      const pieces = trimmed.length > maxChars ? splitLongParagraph(trimmed, maxChars) : [trimmed];

      for (const piece of pieces) {
        if (buffer.trim() !== '' && buffer.length + piece.length + 2 > maxChars) {
          flush(cursor);
        }
        if (buffer === '') {
          // A new buffer starts under whatever heading was most recently seen.
          bufferStart = cursor;
          bufferSection = section;
        }

        buffer = buffer === '' ? piece : `${buffer}\n\n${piece}`;
        cursor += piece.length + 2;
      }
    }

    if (buffer.trim() !== '') flush(cursor);
  }

  // Re-number after any empty-page skips, so indexes are contiguous.
  return chunks.map((chunk, index) => ({ ...chunk, index }));
}

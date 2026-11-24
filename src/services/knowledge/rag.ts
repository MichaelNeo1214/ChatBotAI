/**
 * Grounded answering.
 *
 * The context block is assembled here rather than in the route so the rule it
 * enforces is testable on its own:
 *
 *   - every source in the prompt is numbered, and the model is told to cite
 *     those numbers and nothing else
 *   - the prompt says plainly what to do when the sources do not answer, so
 *     "I don't know from these documents" is an available answer
 *   - the returned citations are exactly the sources that made it into the
 *     prompt, so a citation can never point at a chunk that was truncated away
 *
 * After generation, `citationsUsedInAnswer` narrows that list to the numbers the
 * answer actually references — the response cites only what was used.
 */

import type { ScoredChunk } from './search.ts';

export interface Citation {
  /** The `[n]` marker this source is cited by. */
  n: number;
  chunkId: string;
  documentId: string;
  /** Present when the chunk came from the knowledge repository. */
  fileId?: string;
  documentName: string;
  page: number;
  pageLabel: string;
  section: string | null;
  snippet: string;
}

export interface GroundedContext {
  prompt: string;
  /** Sources included in the prompt, in `[n]` order. */
  citations: Citation[];
}

export interface BuildContextOptions {
  question: string;
  retrieved: readonly ScoredChunk[];
  maxChars?: number;
  /** Extra system-level guidance appended after the citation rules. */
  instructions?: string;
}

/** Roughly 4 characters per token; keep the block well inside a context window. */
export const DEFAULT_MAX_CONTEXT_CHARS = 12_000;

const SNIPPET_CHARS = 280;

function snippetOf(content: string): string {
  const flat = content.replace(/\s+/g, ' ').trim();
  return flat.length <= SNIPPET_CHARS ? flat : `${flat.slice(0, SNIPPET_CHARS - 1)}…`;
}

function sourceHeader(citation: Citation): string {
  const where = citation.section === null ? citation.pageLabel : `${citation.pageLabel} › ${citation.section}`;
  return `[${citation.n}] ${citation.documentName} — ${where}`;
}

/**
 * Builds the prompt and the citation list.
 *
 * Sources are added in rank order until the character budget is exhausted, so
 * the best chunk is always present even for a very small budget.
 */
export function buildGroundedContext(options: BuildContextOptions): GroundedContext {
  const maxChars = Math.max(500, options.maxChars ?? DEFAULT_MAX_CONTEXT_CHARS);

  const citations: Citation[] = [];
  const blocks: string[] = [];
  let used = 0;

  for (const entry of options.retrieved) {
    const citation: Citation = {
      n: citations.length + 1,
      chunkId: entry.chunk.id,
      documentId: entry.chunk.documentId,
      ...(entry.chunk.fileId !== undefined ? { fileId: entry.chunk.fileId } : {}),
      documentName: entry.chunk.documentName,
      page: entry.chunk.page,
      pageLabel: entry.chunk.pageLabel,
      section: entry.chunk.section,
      snippet: snippetOf(entry.chunk.content),
    };

    const block = `${sourceHeader(citation)}\n${entry.chunk.content}`;
    if (citations.length > 0 && used + block.length > maxChars) break;

    citations.push(citation);
    blocks.push(block);
    used += block.length;
  }

  const rules = [
    'Answer using ONLY the numbered sources below.',
    'Cite the source of every factual statement with its number in square brackets, e.g. [1] or [2][3].',
    'Never cite a number that is not in the source list, and never invent a source.',
    'If the sources do not contain the answer, say so plainly and do not guess.',
    '(options.instructions)',
  ]
    .filter((line) => !line.startsWith('(options.'))
    .join('\n');

  const extra = options.instructions === undefined ? '' : `\n${options.instructions}`;

  const prompt =
    citations.length === 0
      ? `No document sources were retrieved for this question.\n\nQuestion: ${options.question}`
      : [`Sources:`, ...blocks.map((block) => `---\n${block}`), '---', rules + extra, `Question: ${options.question}`].join(
          '\n\n',
        );

  return { prompt, citations };
}

/** The `[n]` markers that appear in an answer, in order, deduplicated. */
export function citedNumbers(answer: string): number[] {
  const seen = new Set<number>();
  for (const match of answer.matchAll(/\[(\d{1,3})\]/g)) {
    const n = Number.parseInt(match[1] ?? '', 10);
    if (Number.isFinite(n) && n > 0) seen.add(n);
  }
  return [...seen].sort((left, right) => left - right);
}

/**
 * The citations the answer actually used.
 *
 * A marker pointing past the provided sources is dropped rather than returned:
 * an out-of-range citation is a model error, not a source.
 */
export function citationsUsedInAnswer(answer: string, citations: readonly Citation[]): Citation[] {
  const used = new Set(citedNumbers(answer));
  return citations.filter((citation) => used.has(citation.n));
}

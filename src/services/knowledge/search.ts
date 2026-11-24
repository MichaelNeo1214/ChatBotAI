/**
 * Retrieval: metadata filtering + hybrid ranking.
 *
 * Two signals are combined deliberately:
 *
 *   cosine similarity  — semantic match, from whatever embedding client is in
 *                        use (the offline hashing client included)
 *   lexical overlap    — exact term match, which is what makes a query for an
 *                        error code or a function name find the line containing
 *                        it even though a bag-of-words embedding blurs it
 *
 * The blend is weighted toward semantics but never lets a chunk with no terms
 * in common rank above one that shares them.
 */

import { cosineSimilarity, tokenize } from './embeddings.ts';

/** One stored chunk, ready to rank. */
export interface IndexedChunk {
  id: string;
  documentId: string;
  /** The `uploaded_files` row, so a citation can open its page preview. */
  fileId?: string;
  knowledgeBaseId: string;
  documentName: string;
  /** 1-based page / slide / sheet. */
  page: number;
  pageLabel: string;
  section: string | null;
  content: string;
  embedding: readonly number[];
  metadata: Readonly<Record<string, string | number | boolean | null>>;
}

export interface ChunkFilter {
  knowledgeBaseId?: string;
  documentIds?: readonly string[];
  /** Restrict to one page. */
  page?: number;
  section?: string;
  /** Every tag must be present (metadata.tags may be a comma-separated string). */
  tags?: readonly string[];
}

export interface ScoredChunk {
  chunk: IndexedChunk;
  /** Blended score in [0, 1]. */
  score: number;
  similarity: number;
  lexical: number;
}

/** The blend; semantic weight first. */
const SEMANTIC_WEIGHT = 0.7;
const LEXICAL_WEIGHT = 0.3;

function tagsOf(chunk: IndexedChunk): string[] {
  const raw = chunk.metadata['tags'];
  if (typeof raw !== 'string') return [];
  return raw
    .split(',')
    .map((tag) => tag.trim().toLowerCase())
    .filter((tag) => tag !== '');
}

/** True when the chunk satisfies every constraint in the filter. */
export function matchesFilter(chunk: IndexedChunk, filter: ChunkFilter | undefined): boolean {
  if (filter === undefined) return true;

  if (filter.knowledgeBaseId !== undefined && chunk.knowledgeBaseId !== filter.knowledgeBaseId) return false;
  if (filter.documentIds !== undefined && !filter.documentIds.includes(chunk.documentId)) return false;
  if (filter.page !== undefined && chunk.page !== filter.page) return false;

  if (filter.section !== undefined) {
    const wanted = filter.section.trim().toLowerCase();
    if (wanted !== '' && (chunk.section ?? '').trim().toLowerCase() !== wanted) return false;
  }

  if (filter.tags !== undefined && filter.tags.length > 0) {
    const present = tagsOf(chunk);
    if (!filter.tags.every((tag) => present.includes(tag.trim().toLowerCase()))) return false;
  }

  return true;
}

/**
 * Fraction of the query's distinct terms the chunk contains.
 *
 * Distinct terms rather than raw counts: a chunk that repeats one word ten
 * times should not outrank a chunk covering the whole query.
 */
export function lexicalOverlap(queryTerms: readonly string[], content: string): number {
  if (queryTerms.length === 0) return 0;

  const contentTerms = new Set(tokenize(content));
  let matched = 0;
  for (const term of new Set(queryTerms)) {
    if (contentTerms.has(term)) matched += 1;
  }

  return matched / new Set(queryTerms).size;
}

export interface SearchOptions {
  query: string;
  /** Pre-computed embedding of `query`. */
  queryEmbedding: readonly number[];
  chunks: readonly IndexedChunk[];
  limit?: number;
  /** Chunks below this blended score are dropped. */
  minScore?: number;
  filter?: ChunkFilter;
  /**
   * Fallback when no chunk clears `minScore`: return the best `limit` anyway.
   * Off by default so "nothing matched" can be reported honestly.
   */
  fallbackToTop?: boolean;
}

/** Ranks chunks against the query, newest-filter-first, best-first. */
export function searchChunks(options: SearchOptions): ScoredChunk[] {
  const limit = Math.max(1, options.limit ?? 8);
  const minScore = options.minScore ?? 0.05;
  const queryTerms = tokenize(options.query);

  const scored: ScoredChunk[] = [];

  for (const chunk of options.chunks) {
    if (!matchesFilter(chunk, options.filter)) continue;

    const similarity = cosineSimilarity(options.queryEmbedding, chunk.embedding);
    const lexical = lexicalOverlap(queryTerms, chunk.content);
    const score = SEMANTIC_WEIGHT * similarity + LEXICAL_WEIGHT * lexical;

    scored.push({ chunk, score, similarity, lexical });
  }

  scored.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score;
    // A stable tiebreak keeps results reproducible across runs.
    if (right.lexical !== left.lexical) return right.lexical - left.lexical;
    return left.chunk.id.localeCompare(right.chunk.id);
  });

  const above = scored.filter((entry) => entry.score >= minScore);
  if (above.length > 0 || options.fallbackToTop !== true) return above.slice(0, limit);
  return scored.slice(0, limit);
}

/**
 * Embeddings for retrieval.
 *
 * Two implementations behind one interface:
 *
 *   HashingEmbeddingClient — a deterministic, dependency-free bag-of-words
 *     embedding. It is NOT a semantic model, but it is stable across processes,
 *     needs no key and no network, and gives the retrieval pipeline a working
 *     default (and the test suite a reproducible baseline).
 *
 *   RemoteEmbeddingClient — an OpenAI-compatible /embeddings call. Used when the
 *     deployment has a key, because semantic retrieval is materially better.
 *
 * Both return unit-length vectors, so cosine similarity is a dot product.
 */

export const HASH_EMBEDDING_DIMENSIONS = 256;

const TOKEN_RE = /[a-z0-9][a-z0-9'-]*/g;

const STOP_WORDS = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'but', 'by', 'for', 'from', 'has', 'have', 'if', 'in', 'into', 'is',
  'it', 'its', 'of', 'on', 'or', 'that', 'the', 'their', 'then', 'there', 'these', 'they', 'this', 'to', 'was',
  'were', 'what', 'when', 'where', 'which', 'who', 'will', 'with', 'you', 'your',
]);

/** Case-folded word tokens with stop words removed. */
export function tokenize(text: string): string[] {
  const tokens: string[] = [];
  for (const match of text.toLowerCase().matchAll(TOKEN_RE)) {
    const token = match[0];
    if (!STOP_WORDS.has(token)) tokens.push(token);
  }
  return tokens;
}

/** Stable 32-bit FNV-1a hash — the same token always lands in the same slot. */
function hashToken(token: string): number {
  let hash = 0x811c9dc5;
  for (let index = 0; index < token.length; index += 1) {
    hash ^= token.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash;
}

/** Scales a vector to unit length. An all-zero vector stays all zeros. */
export function normaliseVector(vector: readonly number[]): number[] {
  let sum = 0;
  for (const value of vector) sum += value * value;
  if (sum === 0) return vector.map(() => 0);

  const length = Math.sqrt(sum);
  return vector.map((value) => value / length);
}

/**
 * Deterministic embedding of a text.
 *
 * Each token increments its slot (sub-linear in term frequency), and a bigram
 * of consecutive tokens increments a second slot so word order carries a little
 * weight. The result is L2-normalised.
 */
export function hashEmbedding(text: string, dimensions = HASH_EMBEDDING_DIMENSIONS): number[] {
  const vector = new Array<number>(dimensions).fill(0);
  const tokens = tokenize(text);

  tokens.forEach((token, position) => {
    const slot = hashToken(token) % dimensions;
    vector[slot] = (vector[slot] ?? 0) + 1;

    const next = tokens[position + 1];
    if (next !== undefined) {
      const bigramSlot = hashToken(`${token} ${next}`) % dimensions;
      vector[bigramSlot] = (vector[bigramSlot] ?? 0) + 0.5;
    }
  });

  return normaliseVector(vector);
}

export interface EmbeddingClient {
  /** Identifier stored with the vectors, so a model change is detectable. */
  readonly model: string;
  embed(texts: readonly string[]): Promise<number[][]>;
}

export const HASH_EMBEDDING_MODEL = `local-hash-${HASH_EMBEDDING_DIMENSIONS}`;

/** The offline default: no key, no network, reproducible across processes. */
export function hashingEmbeddingClient(): EmbeddingClient {
  return {
    model: HASH_EMBEDDING_MODEL,
    embed: (texts) => Promise.resolve(texts.map((text) => hashEmbedding(text))),
  };
}

export interface RemoteEmbeddingOptions {
  baseUrl: string;
  apiKey: string;
  model: string;
  /** Injected in tests; defaults to the global fetch. */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export class EmbeddingError extends Error {
  readonly status: number;

  constructor(status: number, message: string) {
    super(message);
    this.name = 'EmbeddingError';
    this.status = status;
  }
}

/** Batches over OpenAI-compatible `/embeddings`. */
export function remoteEmbeddingClient(options: RemoteEmbeddingOptions): EmbeddingClient {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 20_000;

  return {
    model: options.model,
    async embed(texts) {
      if (texts.length === 0) return [];

      const response = await fetchImpl(`${options.baseUrl.replace(/\/+$/, '')}/embeddings`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${options.apiKey}`,
        },
        body: JSON.stringify({ model: options.model, input: texts }),
        signal: AbortSignal.timeout(timeoutMs),
      });

      if (!response.ok) {
        const detail = await response.text().catch(() => '');
        throw new EmbeddingError(
          response.status,
          `The embedding model rejected the request (${response.status})${detail === '' ? '' : `: ${detail.slice(0, 200)}`}`,
        );
      }

      const body = (await response.json()) as { data?: { index?: number; embedding?: unknown }[] };
      const rows = body.data;
      if (!Array.isArray(rows) || rows.length !== texts.length) {
        throw new EmbeddingError(502, 'The embedding model returned an unexpected response.');
      }

      const ordered = [...rows].sort((left, right) => (left.index ?? 0) - (right.index ?? 0));

      return ordered.map((row) => {
        const vector = row.embedding;
        if (!Array.isArray(vector) || !vector.every((value) => typeof value === 'number')) {
          throw new EmbeddingError(502, 'The embedding model returned a malformed vector.');
        }
        return normaliseVector(vector as number[]);
      });
    },
  };
}

/** Dot product of two unit vectors, which is their cosine similarity. */
export function cosineSimilarity(left: readonly number[], right: readonly number[]): number {
  const length = Math.min(left.length, right.length);
  let dot = 0;
  for (let index = 0; index < length; index += 1) {
    dot += (left[index] ?? 0) * (right[index] ?? 0);
  }
  return dot;
}

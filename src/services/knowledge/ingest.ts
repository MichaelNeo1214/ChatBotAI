/**
 * Ingestion: bytes in, searchable chunks out.
 *
 * One function owns the whole chain so every entry point — an upload, a
 * re-process, attaching an existing file to another base — produces identical
 * state:
 *
 *   validate → scan → store bytes → extract → chunk → embed → store chunks
 *
 * Failure is recorded rather than hidden: a file row keeps `parse_status` so the
 * library can show "failed to read" and offer a retry, and a failed scan is
 * refused before any bytes are written.
 */

import { createHash, randomUUID } from 'node:crypto';
import { config } from '../../config.ts';
import {
  createKnowledgeBase,
  createKnowledgeDocument,
  createUploadedFile,
  getKnowledgeBase,
  getKnowledgeDocument,
  getUploadedFile,
  listKnowledgeBases,
  listKnowledgeDocuments,
  replaceDocumentChunks,
  updateKnowledgeDocument,
  updateUploadedFile,
  type KnowledgeBaseRow,
  type KnowledgeDocumentRow,
  type UploadedFileRow,
} from '../../db/repositories/knowledge.ts';
import { HttpError } from '../../middleware/errors.ts';
import { assertFileQuota } from '../billing/quota.ts';
import { isDemoProvider } from '../../providers/index.ts';
import { deleteBlobs, readBlob, readJsonBlob, saveBlob, saveJsonBlob } from '../files/blob-store.ts';
import {
  ExtractionError,
  extractText,
  scanUpload,
  validateUpload,
  type ExtractedPage,
  type MalwareScanner,
} from '../files/extract.ts';
import { chunkPages, type DocumentChunk } from './chunk.ts';
import {
  HASH_EMBEDDING_MODEL,
  hashingEmbeddingClient,
  remoteEmbeddingClient,
  type EmbeddingClient,
} from './embeddings.ts';

/** Extracted pages kept next to the original, for the preview endpoint. */
export interface ExtractedSidecar {
  pages: ExtractedPage[];
  notes: string[];
  extractedAt: string;
}

const DEFAULT_BASE_NAME = 'My files';
const REMOTE_EMBEDDING_MODEL = 'text-embedding-3-small';
const MAX_EXPIRES_HOURS = 24 * 365;

/**
 * The embedding client for this deployment.
 *
 * A demo build (mock provider) and any build without a key fall back to the
 * deterministic hashing client, so retrieval works offline and the test suite
 * never leaves the machine.
 */
export function resolveEmbeddingClient(): EmbeddingClient {
  const apiKey = config.openrouterApiKey !== '' ? config.openrouterApiKey : config.provider.apiKey;
  if (!isDemoProvider() && apiKey !== '') {
    return remoteEmbeddingClient({
      baseUrl: config.provider.baseUrl,
      apiKey,
      model: REMOTE_EMBEDDING_MODEL,
    });
  }
  return hashingEmbeddingClient();
}

/** The caller's default knowledge base, created on first use. */
export function ensureDefaultBase(userId: string): KnowledgeBaseRow {
  const existing = listKnowledgeBases(userId).find((base) => base.name === DEFAULT_BASE_NAME);
  if (existing !== undefined) return existing;

  return createKnowledgeBase({
    userId,
    name: DEFAULT_BASE_NAME,
    description: 'Uploaded files, indexed automatically.',
  });
}

/** Expiration in hours from now, validated. */
export function expiresAtFromHours(hours: unknown): string | null {
  if (hours === undefined || hours === null) return null;
  if (typeof hours !== 'number' || !Number.isFinite(hours)) {
    throw new HttpError(400, '"expiresInHours" must be a number', { code: 'bad_request' });
  }
  if (hours <= 0 || hours > MAX_EXPIRES_HOURS) {
    throw new HttpError(400, `"expiresInHours" must be between 1 and ${MAX_EXPIRES_HOURS}`, {
      code: 'bad_request',
    });
  }
  return new Date(Date.now() + hours * 60 * 60 * 1000).toISOString();
}

function chunkMetadata(chunk: DocumentChunk): Record<string, unknown> {
  return {
    page: chunk.page,
    pageLabel: chunk.pageLabel,
    section: chunk.section,
    charStart: chunk.charStart,
    charEnd: chunk.charEnd,
  };
}

/** Extracts, chunks and embeds one file into one knowledge base. */
async function indexIntoBase(input: {
  file: UploadedFileRow;
  bytes: Uint8Array;
  detected: { extension: string; mimeType: string; family: string };
  base: KnowledgeBaseRow;
  embedding: EmbeddingClient;
  /** Reuse the existing document row when re-indexing. */
  document?: KnowledgeDocumentRow;
}): Promise<{ document: KnowledgeDocumentRow; chunkCount: number; pages: number; notes: string[] }> {
  const document =
    input.document ??
    createKnowledgeDocument({
      knowledgeBaseId: input.base.id,
      fileId: input.file.id,
      indexStatus: 'indexing',
    });

  updateKnowledgeDocument(document.id, { index_status: 'indexing' });

  let extraction;
  try {
    extraction = await extractText(
      {
        extension: input.detected.extension,
        declaredMime: '',
        mimeType: input.detected.mimeType,
        family: input.detected.family as never,
      },
      input.bytes,
    );
  } catch (error) {
    updateKnowledgeDocument(document.id, { index_status: 'failed' });
    updateUploadedFile(input.file.id, input.file.user_id, { parse_status: 'failed' });

    const message = error instanceof ExtractionError ? error.message : 'The file could not be read.';
    throw new HttpError(422, message, { code: 'extraction_failed' });
  }

  const chunks = chunkPages(extraction.pages, {
    maxChars: input.base.chunk_size,
    overlapChars: input.base.chunk_overlap,
  });

  let vectors: number[][] = [];
  if (chunks.length > 0) {
    try {
      vectors = await input.embedding.embed(chunks.map((chunk) => chunk.content));
    } catch (error) {
      updateKnowledgeDocument(document.id, { index_status: 'failed' });
      updateUploadedFile(input.file.id, input.file.user_id, { parse_status: 'failed' });
      throw new HttpError(
        502,
        error instanceof Error && error.message !== '' ? error.message : 'The embedding model is unavailable.',
        { code: 'embedding_failed' },
      );
    }
  }

  const chunkCount = replaceDocumentChunks(
    document.id,
    chunks.map((chunk, index) => ({
      chunkIndex: chunk.index,
      content: chunk.content,
      embedding: vectors[index] ?? [],
      metadata: chunkMetadata(chunk),
    })),
  );

  const sidecar: ExtractedSidecar = {
    pages: extraction.pages,
    notes: extraction.notes,
    extractedAt: new Date().toISOString(),
  };
  const extractedKey = saveJsonBlob(input.file.id, sidecar);

  updateKnowledgeDocument(document.id, {
    index_status: 'indexed',
    chunk_count: chunkCount,
    indexed_at: new Date().toISOString(),
  });
  updateUploadedFile(input.file.id, input.file.user_id, {
    parse_status: 'completed',
    page_count: extraction.pages.length,
    extracted_text_key: extractedKey,
  });

  return {
    // The row was updated in place, so re-read it to reflect indexed_at.
    document: getKnowledgeDocument(document.id, document.knowledge_base_id) ?? document,
    chunkCount,
    pages: extraction.pages.length,
    notes: extraction.notes,
  };
}

export interface IngestInput {
  userId: string;
  filename: string;
  mimeType?: string | undefined;
  bytes: Uint8Array;
  knowledgeBaseId?: string | undefined;
  expiresInHours?: unknown;
  /** Test seam; production uses {@link resolveEmbeddingClient}. */
  embedding?: EmbeddingClient;
  scanner?: MalwareScanner;
}

export interface IngestOutcome {
  file: UploadedFileRow;
  document: KnowledgeDocumentRow | null;
  chunkCount: number;
  pageCount: number;
  notes: string[];
}

/**
 * The upload pipeline.
 *
 * The file row is created before extraction so a parse failure leaves a
 * visible, retryable record instead of a silent drop; nothing is written for a
 * rejected scan or an invalid type.
 */
export async function ingestUpload(input: IngestInput): Promise<IngestOutcome> {
  const validation = validateUpload({
    filename: input.filename,
    mimeType: input.mimeType,
    sizeBytes: input.bytes.length,
  });

  if (!validation.ok) {
    throw new HttpError(400, validation.error, { code: validation.code });
  }
  const detected = validation.file;

  // Plan limits are checked before the blob or row is written, so a rejected
  // upload leaves no half-created record behind.
  assertFileQuota(input.userId, input.bytes.length);

  const verdict = await scanUpload(
    { filename: input.filename, extension: detected.extension, bytes: input.bytes },
    input.scanner,
  );
  if (!verdict.clean) {
    throw new HttpError(400, verdict.reason ?? 'The file did not pass the malware scan.', {
      code: 'infected_file',
    });
  }

  const base =
    input.knowledgeBaseId === undefined
      ? ensureDefaultBase(input.userId)
      : getKnowledgeBase(input.knowledgeBaseId, input.userId);

  if (!base) {
    throw new HttpError(404, 'Knowledge base not found', { code: 'not_found' });
  }

  const id = randomUUID();
  const storageKey = saveBlob(id, input.bytes);

  const file = createUploadedFile({
    id,
    userId: input.userId,
    originalFilename: input.filename,
    mimeType: detected.mimeType,
    sizeBytes: input.bytes.length,
    sha256Hash: createHash('sha256').update(input.bytes).digest('hex'),
    storageKey,
    scanStatus: 'clean',
    parseStatus: 'processing',
    expiresAt: expiresAtFromHours(input.expiresInHours),
  });

  try {
    const indexed = await indexIntoBase({
      file,
      bytes: input.bytes,
      detected,
      base,
      embedding: input.embedding ?? resolveEmbeddingClient(),
    });

    return {
      file: getUploadedFile(file.id, input.userId) ?? file,
      document: indexed.document,
      chunkCount: indexed.chunkCount,
      pageCount: indexed.pages,
      notes: indexed.notes,
    };
  } catch (error) {
    // The row and blob stay so the library can show the failure and retry.
    throw error;
  }
}

/** Re-extracts and re-embeds an existing file in every base that holds it. */
export async function reprocessFile(input: {
  userId: string;
  fileId: string;
  embedding?: EmbeddingClient;
}): Promise<{ chunkCount: number; documents: number; notes: string[] }> {
  const file = getUploadedFile(input.fileId, input.userId);
  if (!file) throw new HttpError(404, 'File not found', { code: 'not_found' });

  const bytes = readBlob(file.storage_key);
  if (bytes === null) {
    throw new HttpError(410, 'The stored file is gone. Upload it again.', { code: 'blob_missing' });
  }

  const validation = validateUpload({
    filename: file.original_filename,
    mimeType: file.mime_type,
    sizeBytes: bytes.length,
  });
  if (!validation.ok) {
    throw new HttpError(400, validation.error, { code: validation.code });
  }
  const detected = validation.file;

  const documents = listKnowledgeBases(input.userId)
    .flatMap((base) => listKnowledgeDocuments(base.id))
    .filter((document) => document.file_id === file.id);

  if (documents.length === 0) {
    // No base holds it yet: index into the default one so the file is usable.
    const base = ensureDefaultBase(input.userId);
    const indexed = await indexIntoBase({
      file,
      bytes,
      detected,
      base,
      embedding: input.embedding ?? resolveEmbeddingClient(),
    });
    return { chunkCount: indexed.chunkCount, documents: 1, notes: indexed.notes };
  }

  let chunkCount = 0;
  let notes: string[] = [];

  for (const document of documents) {
    const base = getKnowledgeBase(document.knowledge_base_id, input.userId);
    if (!base) continue;

    const indexed = await indexIntoBase({
      file,
      bytes,
      detected,
      base,
      document,
      embedding: input.embedding ?? resolveEmbeddingClient(),
    });
    chunkCount += indexed.chunkCount;
    notes = indexed.notes;
  }

  return { chunkCount, documents: documents.length, notes };
}

/** Attaches an already-uploaded file to another knowledge base. */
export async function attachFileToBase(input: {
  userId: string;
  baseId: string;
  fileId: string;
  embedding?: EmbeddingClient;
}): Promise<{ document: KnowledgeDocumentRow; chunkCount: number }> {
  const base = getKnowledgeBase(input.baseId, input.userId);
  if (!base) throw new HttpError(404, 'Knowledge base not found', { code: 'not_found' });

  const file = getUploadedFile(input.fileId, input.userId);
  if (!file) throw new HttpError(404, 'File not found', { code: 'not_found' });

  const bytes = readBlob(file.storage_key);
  if (bytes === null) {
    throw new HttpError(410, 'The stored file is gone. Upload it again.', { code: 'blob_missing' });
  }

  const validation = validateUpload({
    filename: file.original_filename,
    mimeType: file.mime_type,
    sizeBytes: bytes.length,
  });
  if (!validation.ok) {
    throw new HttpError(400, validation.error, { code: validation.code });
  }

  const indexed = await indexIntoBase({
    file,
    bytes,
    detected: validation.file,
    base,
    embedding: input.embedding ?? resolveEmbeddingClient(),
  });

  return { document: indexed.document, chunkCount: indexed.chunkCount };
}

/** Reads the stored preview for a file, or null when it was never extracted. */
export function readExtractedPreview(file: UploadedFileRow): ExtractedSidecar | null {
  return readJsonBlob<ExtractedSidecar>(file.extracted_text_key);
}

/** Removes a file's bytes as well as its rows. */
export function deleteFileWithBlobs(file: UploadedFileRow): void {
  deleteBlobs(file.id);
}

export const DEFAULT_EMBEDDING_MODEL = HASH_EMBEDDING_MODEL;

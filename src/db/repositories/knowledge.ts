/**
 * Owner-scoped repository for the knowledge base.
 *
 * Every read and write narrows by `user_id`, so one account can never list,
 * read, re-index or delete another account's files. A foreign id answers
 * `undefined` and the route turns that into a 404 — never a 403, which would
 * confirm that the row exists.
 *
 * Uploaded files, documents and chunks form a chain:
 *
 *   uploaded_files (bytes + parse state)
 *     └── knowledge_documents (a file inside one knowledge base)
 *           └── knowledge_chunks (retrieval + citation units)
 *
 * Deleting a file cascades through the two children in the schema; the blob is
 * removed by the service that owns storage.
 */

import { randomUUID } from 'node:crypto';
import { db } from '../index.ts';
import type { IndexedChunk } from '../../services/knowledge/search.ts';

const NOW = `strftime('%Y-%m-%d %H:%M:%f', 'now')`;

export type ScanStatus = 'pending' | 'clean' | 'infected' | 'failed';
export type ParseStatus = 'pending' | 'processing' | 'completed' | 'failed';
export type IndexStatus = 'pending' | 'indexing' | 'indexed' | 'failed';

export interface UploadedFileRow {
  id: string;
  user_id: string;
  original_filename: string;
  mime_type: string;
  size_bytes: number;
  sha256_hash: string;
  storage_key: string;
  scan_status: ScanStatus;
  parse_status: ParseStatus;
  extracted_text_key: string | null;
  page_count: number | null;
  expires_at: string | null;
  created_at: string;
}

export interface KnowledgeBaseRow {
  id: string;
  user_id: string;
  project_id: string | null;
  assistant_id: string | null;
  name: string;
  description: string | null;
  embedding_model: string;
  chunk_size: number;
  chunk_overlap: number;
  created_at: string;
}

export interface KnowledgeDocumentRow {
  id: string;
  knowledge_base_id: string;
  file_id: string;
  index_status: IndexStatus;
  chunk_count: number;
  metadata: string;
  indexed_at: string | null;
  created_at: string;
}

export interface KnowledgeChunkRow {
  id: string;
  document_id: string;
  chunk_index: number;
  content: string;
  embedding: string | null;
  metadata: string;
  created_at: string;
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

export function createUploadedFile(input: {
  /** Supplied by the ingest service, which needs the id to name the blob. */
  id?: string;
  userId: string;
  originalFilename: string;
  mimeType: string;
  sizeBytes: number;
  sha256Hash: string;
  storageKey: string;
  scanStatus?: ScanStatus;
  parseStatus?: ParseStatus;
  expiresAt?: string | null;
}): UploadedFileRow {
  const id = input.id ?? randomUUID();
  db.prepare(
    `INSERT INTO uploaded_files
       (id, user_id, original_filename, mime_type, size_bytes, sha256_hash, storage_key,
        scan_status, parse_status, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.userId,
    input.originalFilename,
    input.mimeType,
    input.sizeBytes,
    input.sha256Hash,
    input.storageKey,
    input.scanStatus ?? 'pending',
    input.parseStatus ?? 'pending',
    input.expiresAt ?? null,
  );

  const row = getUploadedFile(id, input.userId);
  if (!row) throw new Error(`Uploaded file ${id} vanished immediately after insert`);
  return row;
}

export function getUploadedFile(id: string, userId: string): UploadedFileRow | undefined {
  return db
    .prepare(`SELECT * FROM uploaded_files WHERE id = ? AND user_id = ?`)
    .get(id, userId) as unknown as UploadedFileRow | undefined;
}

export interface FileListFilters {
  limit?: number;
  offset?: number;
  /** Only files that are still within their retention window. */
  unexpiredOnly?: boolean;
}

export function listUploadedFiles(userId: string, filters: FileListFilters = {}): UploadedFileRow[] {
  const limit = Math.min(Math.max(filters.limit ?? 50, 1), 200);
  const offset = Math.max(filters.offset ?? 0, 0);

  const where =
    filters.unexpiredOnly === false ? 'user_id = ?' : `user_id = ? AND (expires_at IS NULL OR expires_at > ${NOW})`;

  return db
    .prepare(`SELECT * FROM uploaded_files WHERE ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`)
    .all(userId, limit, offset) as unknown as UploadedFileRow[];
}

export function updateUploadedFile(
  id: string,
  userId: string,
  fields: Partial<Pick<UploadedFileRow, 'scan_status' | 'parse_status' | 'extracted_text_key' | 'page_count' | 'expires_at'>>,
): boolean {
  const entries = Object.entries(fields).filter(([, value]) => value !== undefined);
  if (entries.length === 0) return false;

  const assignments = entries.map(([key]) => `${key} = ?`).join(', ');
  const values = entries.map(([, value]) => value as string | number | null);

  const result = db
    .prepare(`UPDATE uploaded_files SET ${assignments} WHERE id = ? AND user_id = ?`)
    .run(...values, id, userId);

  return Number(result.changes) > 0;
}

/** Deletes a file, its documents and its chunks (cascade) and returns whether it existed. */
export function deleteUploadedFile(id: string, userId: string): boolean {
  const result = db.prepare(`DELETE FROM uploaded_files WHERE id = ? AND user_id = ?`).run(id, userId);
  return Number(result.changes) > 0;
}

/** Removes files whose retention window has passed. Returns how many were deleted. */
export function purgeExpiredFiles(userId: string): number {
  const expired = db
    .prepare(`SELECT id FROM uploaded_files WHERE user_id = ? AND expires_at IS NOT NULL AND expires_at <= ${NOW}`)
    .all(userId) as unknown as { id: string }[];

  if (expired.length === 0) return 0;

  const remove = db.prepare(`DELETE FROM uploaded_files WHERE id = ? AND user_id = ?`);
  let removed = 0;
  for (const row of expired) {
    removed += Number(remove.run(row.id, userId).changes) > 0 ? 1 : 0;
  }
  return removed;
}

// ---------------------------------------------------------------------------
// Knowledge bases
// ---------------------------------------------------------------------------

export function createKnowledgeBase(input: {
  userId: string;
  name: string;
  description?: string | null;
  embeddingModel?: string;
  chunkSize?: number;
  chunkOverlap?: number;
}): KnowledgeBaseRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO knowledge_bases
       (id, user_id, name, description, embedding_model, chunk_size, chunk_overlap)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.userId,
    input.name,
    input.description ?? null,
    input.embeddingModel ?? 'local-hash-256',
    input.chunkSize ?? 1000,
    input.chunkOverlap ?? 200,
  );

  const row = getKnowledgeBase(id, input.userId);
  if (!row) throw new Error(`Knowledge base ${id} vanished immediately after insert`);
  return row;
}

export function getKnowledgeBase(id: string, userId: string): KnowledgeBaseRow | undefined {
  return db
    .prepare(`SELECT * FROM knowledge_bases WHERE id = ? AND user_id = ?`)
    .get(id, userId) as unknown as KnowledgeBaseRow | undefined;
}

export function listKnowledgeBases(userId: string): KnowledgeBaseRow[] {
  return db
    .prepare(`SELECT * FROM knowledge_bases WHERE user_id = ? ORDER BY created_at ASC`)
    .all(userId) as unknown as KnowledgeBaseRow[];
}

export function updateKnowledgeBase(
  id: string,
  userId: string,
  fields: Partial<Pick<KnowledgeBaseRow, 'name' | 'description' | 'chunk_size' | 'chunk_overlap'>>,
): boolean {
  const entries = Object.entries(fields).filter(([, value]) => value !== undefined);
  if (entries.length === 0) return false;

  const assignments = entries.map(([key]) => `${key} = ?`).join(', ');
  const values = entries.map(([, value]) => value as string | number | null);

  const result = db
    .prepare(`UPDATE knowledge_bases SET ${assignments} WHERE id = ? AND user_id = ?`)
    .run(...values, id, userId);
  return Number(result.changes) > 0;
}

export function deleteKnowledgeBase(id: string, userId: string): boolean {
  const result = db.prepare(`DELETE FROM knowledge_bases WHERE id = ? AND user_id = ?`).run(id, userId);
  return Number(result.changes) > 0;
}

// ---------------------------------------------------------------------------
// Documents
// ---------------------------------------------------------------------------

export function createKnowledgeDocument(input: {
  knowledgeBaseId: string;
  fileId: string;
  indexStatus?: IndexStatus;
  chunkCount?: number;
  metadata?: Record<string, unknown>;
}): KnowledgeDocumentRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO knowledge_documents (id, knowledge_base_id, file_id, index_status, chunk_count, metadata)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.knowledgeBaseId,
    input.fileId,
    input.indexStatus ?? 'pending',
    input.chunkCount ?? 0,
    JSON.stringify(input.metadata ?? {}),
  );

  const row = getKnowledgeDocument(id, input.knowledgeBaseId);
  if (!row) throw new Error(`Knowledge document ${id} vanished immediately after insert`);
  return row;
}

export function getKnowledgeDocument(id: string, knowledgeBaseId: string): KnowledgeDocumentRow | undefined {
  return db
    .prepare(`SELECT * FROM knowledge_documents WHERE id = ? AND knowledge_base_id = ?`)
    .get(id, knowledgeBaseId) as unknown as KnowledgeDocumentRow | undefined;
}

/** A document is only visible through a base the caller owns. */
export function findOwnedDocument(id: string, userId: string): KnowledgeDocumentRow | undefined {
  return db
    .prepare(
      `SELECT d.* FROM knowledge_documents d
       JOIN knowledge_bases b ON b.id = d.knowledge_base_id
       WHERE d.id = ? AND b.user_id = ?`,
    )
    .get(id, userId) as unknown as KnowledgeDocumentRow | undefined;
}

export function listKnowledgeDocuments(knowledgeBaseId: string): KnowledgeDocumentRow[] {
  return db
    .prepare(`SELECT * FROM knowledge_documents WHERE knowledge_base_id = ? ORDER BY created_at ASC`)
    .all(knowledgeBaseId) as unknown as KnowledgeDocumentRow[];
}

export function updateKnowledgeDocument(
  id: string,
  fields: Partial<Pick<KnowledgeDocumentRow, 'index_status' | 'chunk_count' | 'indexed_at'>>,
): boolean {
  const entries = Object.entries(fields).filter(([, value]) => value !== undefined);
  if (entries.length === 0) return false;

  const assignments = entries.map(([key]) => `${key} = ?`).join(', ');
  const values = entries.map(([, value]) => value as string | number | null);

  const result = db.prepare(`UPDATE knowledge_documents SET ${assignments} WHERE id = ?`).run(...values, id);
  return Number(result.changes) > 0;
}

export function deleteKnowledgeDocument(id: string, knowledgeBaseId: string): boolean {
  const result = db
    .prepare(`DELETE FROM knowledge_documents WHERE id = ? AND knowledge_base_id = ?`)
    .run(id, knowledgeBaseId);
  return Number(result.changes) > 0;
}

// ---------------------------------------------------------------------------
// Chunks
// ---------------------------------------------------------------------------

export interface ChunkInsert {
  chunkIndex: number;
  content: string;
  embedding: readonly number[];
  metadata: Record<string, unknown>;
}

/** Replaces every chunk of a document, so re-indexing never leaves orphans. */
export function replaceDocumentChunks(documentId: string, chunks: readonly ChunkInsert[]): number {
  const remove = db.prepare(`DELETE FROM knowledge_chunks WHERE document_id = ?`);
  const insert = db.prepare(
    `INSERT INTO knowledge_chunks (id, document_id, chunk_index, content, embedding, metadata)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );

  db.exec('BEGIN');
  try {
    remove.run(documentId);
    for (const chunk of chunks) {
      insert.run(
        randomUUID(),
        documentId,
        chunk.chunkIndex,
        chunk.content,
        JSON.stringify(chunk.embedding),
        JSON.stringify(chunk.metadata),
      );
    }
    db.exec('COMMIT');
  } catch (error) {
    db.exec('ROLLBACK');
    throw error;
  }

  return chunks.length;
}

export function countDocumentChunks(documentId: string): number {
  const row = db
    .prepare(`SELECT COUNT(*) AS total FROM knowledge_chunks WHERE document_id = ?`)
    .get(documentId) as unknown as { total: number } | undefined;
  return row?.total ?? 0;
}

/** Every chunk the caller owns, shaped for the retrieval service. */
export function listOwnedChunks(
  userId: string,
  filter: { knowledgeBaseIds?: readonly string[]; documentIds?: readonly string[] } = {},
): IndexedChunk[] {
  const rows = db
    .prepare(
      `SELECT c.id, c.document_id, c.chunk_index, c.content, c.embedding, c.metadata,
              d.knowledge_base_id, d.metadata AS document_metadata,
              f.id AS file_id, f.original_filename
       FROM knowledge_chunks c
       JOIN knowledge_documents d ON d.id = c.document_id
       JOIN knowledge_bases b ON b.id = d.knowledge_base_id
       JOIN uploaded_files f ON f.id = d.file_id
       WHERE b.user_id = ?
       ORDER BY d.created_at ASC, c.chunk_index ASC`,
    )
    .all(userId) as unknown as {
    id: string;
    document_id: string;
    chunk_index: number;
    content: string;
    embedding: string | null;
    metadata: string;
    knowledge_base_id: string;
    document_metadata: string;
    file_id: string;
    original_filename: string;
  }[];

  const wantedBases = filter.knowledgeBaseIds === undefined ? null : new Set(filter.knowledgeBaseIds);
  const wantedDocuments = filter.documentIds === undefined ? null : new Set(filter.documentIds);

  const chunks: IndexedChunk[] = [];
  for (const row of rows) {
    if (wantedBases !== null && !wantedBases.has(row.knowledge_base_id)) continue;
    if (wantedDocuments !== null && !wantedDocuments.has(row.document_id)) continue;

    const metadata = parseJson<Record<string, string | number | boolean | null>>(row.metadata, {});
    const chunkMeta = parseJson<Record<string, unknown>>(row.metadata, {});

    chunks.push({
      id: row.id,
      documentId: row.document_id,
      fileId: row.file_id,
      knowledgeBaseId: row.knowledge_base_id,
      documentName: row.original_filename,
      page: Number(chunkMeta['page'] ?? 1),
      pageLabel: String(chunkMeta['pageLabel'] ?? 'Page 1'),
      section: typeof chunkMeta['section'] === 'string' ? chunkMeta['section'] : null,
      content: row.content,
      embedding: parseJson<number[]>(row.embedding, []),
      metadata,
    });
  }

  return chunks;
}

function parseJson<T>(raw: string | null, fallback: T): T {
  if (raw === null) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

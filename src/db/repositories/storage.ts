/**
 * Repository layer for storage entities: generated_images, uploaded_files,
 * knowledge_bases, knowledge_documents, knowledge_chunks. Strict user_id
 * ownership isolation.
 */

import { db } from '../index.ts';
import type { SQLInputValue } from 'node:sqlite';
import { toSqlValue } from './sql.ts';
import { randomUUID } from 'node:crypto';

export interface GeneratedImageRow {
  id: string;
  user_id: string;
  conversation_id?: string;
  parent_image_id?: string;
  prompt: string;
  enhanced_prompt?: string;
  model_identifier: string;
  aspect_ratio: string;
  resolution: string;
  style?: string;
  mask_data_url?: string;
  storage_key: string;
  format: string;
  created_at: string;
}

export interface UploadedFileRow {
  id: string;
  user_id: string;
  original_filename: string;
  mime_type: string;
  size_bytes: number;
  sha256_hash: string;
  storage_key: string;
  scan_status: 'pending' | 'clean' | 'infected' | 'failed';
  parse_status: 'pending' | 'processing' | 'completed' | 'failed';
  extracted_text_key?: string;
  page_count?: number;
  expires_at?: string;
  created_at: string;
}

export interface KnowledgeBaseRow {
  id: string;
  user_id: string;
  project_id?: string;
  assistant_id?: string;
  name: string;
  description?: string;
  embedding_model: string;
  chunk_size: number;
  chunk_overlap: number;
  created_at: string;
}

export interface KnowledgeDocumentRow {
  id: string;
  knowledge_base_id: string;
  file_id: string;
  index_status: 'pending' | 'indexing' | 'indexed' | 'failed';
  chunk_count: number;
  metadata: string;
  indexed_at?: string;
  created_at: string;
}

export interface KnowledgeChunkRow {
  id: string;
  document_id: string;
  chunk_index: number;
  content: string;
  embedding?: string;
  metadata: string;
  created_at: string;
}

const NOW_MS = `strftime('%Y-%m-%d %H:%M:%f', 'now')`;

// ---------------------------------------------------------------------------
// Generated images
// ---------------------------------------------------------------------------

export function createGeneratedImage(input: {
  userId: string;
  conversationId?: string;
  parentImageId?: string;
  prompt: string;
  enhancedPrompt?: string;
  modelIdentifier: string;
  aspectRatio: string;
  resolution: string;
  style?: string;
  maskDataUrl?: string;
  storageKey: string;
  format: string;
}): GeneratedImageRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO generated_images
       (id, user_id, conversation_id, parent_image_id, prompt, enhanced_prompt,
        model_identifier, aspect_ratio, resolution, style, mask_data_url, storage_key, format)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.userId,
    input.conversationId ?? null,
    input.parentImageId ?? null,
    input.prompt,
    input.enhancedPrompt ?? null,
    input.modelIdentifier,
    input.aspectRatio,
    input.resolution,
    input.style ?? null,
    input.maskDataUrl ?? null,
    input.storageKey,
    input.format,
  );
  const row = getGeneratedImage(id);
  if (!row) throw new Error(`Generated image ${id} vanished immediately after insert`);
  return row;
}

export function getGeneratedImage(id: string): GeneratedImageRow | undefined {
  return db
    .prepare(`SELECT * FROM generated_images WHERE id = ?`)
    .get(id) as unknown as GeneratedImageRow | undefined;
}

export function listGeneratedImagesByUser(input: {
  userId: string;
  limit?: number;
  offset?: number;
}): GeneratedImageRow[] {
  const { userId, limit = 50, offset = 0 } = input;
  return db
    .prepare(
      `SELECT * FROM generated_images WHERE user_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?`,
    )
    .all(userId, limit, offset) as unknown as GeneratedImageRow[];
}

// ---------------------------------------------------------------------------
// Uploaded files
// ---------------------------------------------------------------------------

export function createUploadedFile(input: {
  userId: string;
  originalFilename: string;
  mimeType: string;
  sizeBytes: number;
  sha256Hash: string;
  storageKey: string;
  expiresAt?: string;
}): UploadedFileRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO uploaded_files
       (id, user_id, original_filename, mime_type, size_bytes, sha256_hash,
        storage_key, scan_status, parse_status, expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 'pending', ?)`,
  ).run(
    id,
    input.userId,
    input.originalFilename,
    input.mimeType,
    input.sizeBytes,
    input.sha256Hash,
    input.storageKey,
    input.expiresAt ?? null,
  );
  const row = getUploadedFile(id);
  if (!row) throw new Error(`Uploaded file ${id} vanished immediately after insert`);
  return row;
}

export function getUploadedFile(id: string): UploadedFileRow | undefined {
  return db
    .prepare(`SELECT * FROM uploaded_files WHERE id = ?`)
    .get(id) as unknown as UploadedFileRow | undefined;
}

export function listUploadedFilesByUser(input: {
  userId: string;
  limit?: number;
  offset?: number;
}): UploadedFileRow[] {
  const { userId, limit = 50, offset = 0 } = input;
  return db
    .prepare(
      `SELECT * FROM uploaded_files WHERE user_id = ? ORDER BY created_at DESC LIMIT ? OFFSET ?`,
    )
    .all(userId, limit, offset) as unknown as UploadedFileRow[];
}

export function updateFileScanStatus(
  id: string,
  status: UploadedFileRow['scan_status'],
): boolean {
  const result = db.prepare(
    `UPDATE uploaded_files SET scan_status = ? WHERE id = ?`,
  ).run(status, id);
  return result.changes > 0;
}

export function updateFileParseStatus(
  id: string,
  status: UploadedFileRow['parse_status'],
  extractedTextKey?: string,
  pageCount?: number,
): boolean {
  const result = db.prepare(
    `UPDATE uploaded_files SET parse_status = ?, extracted_text_key = ?, page_count = ? WHERE id = ?`,
  ).run(status, extractedTextKey ?? null, pageCount ?? null, id);
  return result.changes > 0;
}

export function deleteUploadedFile(id: string, userId: string): boolean {
  const result = db.prepare(
    `DELETE FROM uploaded_files WHERE id = ? AND user_id = ?`,
  ).run(id, userId);
  return result.changes > 0;
}

// ---------------------------------------------------------------------------
// Knowledge bases
// ---------------------------------------------------------------------------

export function createKnowledgeBase(input: {
  userId: string;
  projectId?: string;
  assistantId?: string;
  name: string;
  description?: string;
  embeddingModel?: string;
  chunkSize?: number;
  chunkOverlap?: number;
}): KnowledgeBaseRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO knowledge_bases
       (id, user_id, project_id, assistant_id, name, description, embedding_model, chunk_size, chunk_overlap)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.userId,
    input.projectId ?? null,
    input.assistantId ?? null,
    input.name,
    input.description ?? null,
    input.embeddingModel ?? 'text-embedding-3-small',
    input.chunkSize ?? 1000,
    input.chunkOverlap ?? 200,
  );
  const row = getKnowledgeBase(id);
  if (!row) throw new Error(`Knowledge base ${id} vanished immediately after insert`);
  return row;
}

export function getKnowledgeBase(id: string): KnowledgeBaseRow | undefined {
  return db
    .prepare(`SELECT * FROM knowledge_bases WHERE id = ?`)
    .get(id) as unknown as KnowledgeBaseRow | undefined;
}

export function listKnowledgeBasesByUser(userId: string): KnowledgeBaseRow[] {
  return db
    .prepare(`SELECT * FROM knowledge_bases WHERE user_id = ? ORDER BY created_at DESC`)
    .all(userId) as unknown as KnowledgeBaseRow[];
}

export function updateKnowledgeBase(
  id: string,
  userId: string,
  fields: Partial<Pick<
    KnowledgeBaseRow, 'name' | 'description' | 'embedding_model' | 'chunk_size' | 'chunk_overlap'
  >>,
): boolean {
  const sets: string[] = [];
  const values: SQLInputValue[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    sets.push(`${key} = ?`);
    values.push(toSqlValue(value));
  }
  if (sets.length === 0) return false;
  values.push(id, userId);
  const stmt = db.prepare(
    `UPDATE knowledge_bases SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`,
  );
  return stmt.run(...values).changes > 0;
}

export function deleteKnowledgeBase(id: string, userId: string): boolean {
  const result = db.prepare(
    `DELETE FROM knowledge_bases WHERE id = ? AND user_id = ?`,
  ).run(id, userId);
  return result.changes > 0;
}

// ---------------------------------------------------------------------------
// Knowledge documents
// ---------------------------------------------------------------------------

export function createKnowledgeDocument(input: {
  knowledgeBaseId: string;
  fileId: string;
  metadata?: Record<string, unknown>;
}): KnowledgeDocumentRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO knowledge_documents
       (id, knowledge_base_id, file_id, index_status, chunk_count, metadata)
     VALUES (?, ?, ?, 'pending', 0, ?)`,
  ).run(id, input.knowledgeBaseId, input.fileId, JSON.stringify(input.metadata ?? {}));
  const row = getKnowledgeDocument(id);
  if (!row) throw new Error(`Knowledge document ${id} vanished immediately after insert`);
  return row;
}

export function getKnowledgeDocument(id: string): KnowledgeDocumentRow | undefined {
  return db
    .prepare(`SELECT * FROM knowledge_documents WHERE id = ?`)
    .get(id) as unknown as KnowledgeDocumentRow | undefined;
}

export function listKnowledgeDocumentsByKb(knowledgeBaseId: string): KnowledgeDocumentRow[] {
  return db
    .prepare(
      `SELECT * FROM knowledge_documents WHERE knowledge_base_id = ? ORDER BY created_at DESC`,
    )
    .all(knowledgeBaseId) as unknown as KnowledgeDocumentRow[];
}

export function updateKnowledgeDocumentIndex(
  id: string,
  status: KnowledgeDocumentRow['index_status'],
  chunkCount: number,
): void {
  db.prepare(
    `UPDATE knowledge_documents SET index_status = ?, chunk_count = ?, indexed_at = ${NOW_MS} WHERE id = ?`,
  ).run(status, chunkCount, id);
}

export function deleteKnowledgeDocument(id: string): boolean {
  const result = db.prepare(`DELETE FROM knowledge_documents WHERE id = ?`).run(id);
  return result.changes > 0;
}

// ---------------------------------------------------------------------------
// Knowledge chunks (vector embeddings store)
// ---------------------------------------------------------------------------

export function createKnowledgeChunk(input: {
  documentId: string;
  chunkIndex: number;
  content: string;
  embedding?: number[];
  metadata?: Record<string, unknown>;
}): KnowledgeChunkRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO knowledge_chunks
       (id, document_id, chunk_index, content, embedding, metadata)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.documentId,
    input.chunkIndex,
    input.content,
    input.embedding ? JSON.stringify(input.embedding) : null,
    JSON.stringify(input.metadata ?? {}),
  );
  const row = db
    .prepare(`SELECT * FROM knowledge_chunks WHERE id = ?`)
    .get(id) as unknown as KnowledgeChunkRow | undefined;
  if (!row) throw new Error(`Knowledge chunk ${id} vanished immediately after insert`);
  return row;
}

export function listKnowledgeChunksByDocument(documentId: string): KnowledgeChunkRow[] {
  return db
    .prepare(
      `SELECT * FROM knowledge_chunks WHERE document_id = ? ORDER BY chunk_index ASC`,
    )
    .all(documentId) as unknown as KnowledgeChunkRow[];
}

export function deleteKnowledgeChunksByDocument(documentId: string): number {
  const result = db.prepare(
    `DELETE FROM knowledge_chunks WHERE document_id = ?`,
  ).run(documentId);
  return Number(result.changes);
}

/**
 * Knowledge base HTTP surface.
 *
 *   POST   /api/knowledge/files                     upload → scan → extract → index
 *   GET    /api/knowledge/files                     the caller's file library
 *   DELETE /api/knowledge/files/:id                 remove a file, its chunks and blobs
 *   POST   /api/knowledge/files/:id/reprocess       re-extract and re-embed
 *   GET    /api/knowledge/files/:id/preview         page-level text + metadata
 *
 *   GET|POST      /api/knowledge/bases
 *   PATCH|DELETE  /api/knowledge/bases/:id
 *   POST          /api/knowledge/bases/:id/documents
 *   DELETE        /api/knowledge/bases/:id/documents/:documentId
 *   POST          /api/knowledge/bases/:id/documents/:documentId/reindex
 *
 *   POST   /api/knowledge/ask                       grounded answer, SSE with citations
 *
 * Every route requires a session. The knowledge tables reference `users(id)`, so
 * a file library is an account feature; ordinary chat still works for guests.
 */

import { Router } from 'express';
import type { Request, Response } from 'express';
import { config } from '../config.ts';
import {
  createKnowledgeBase,
  deleteKnowledgeBase,
  deleteKnowledgeDocument,
  deleteUploadedFile,
  findOwnedDocument,
  getKnowledgeBase,
  getUploadedFile,
  listKnowledgeBases,
  listKnowledgeDocuments,
  listOwnedChunks,
  listUploadedFiles,
  purgeExpiredFiles,
  updateKnowledgeBase,
  type KnowledgeBaseRow,
  type KnowledgeDocumentRow,
  type UploadedFileRow,
} from '../db/repositories/knowledge.ts';
import { badRequest, notFound } from '../middleware/errors.ts';
import { requireAuth } from '../middleware/owner.ts';
import { rateLimit } from '../middleware/rate-limit.ts';
import { recordActivity } from '../services/activity.ts';
import { resolveInferenceTarget } from '../services/gateway.ts';
import {
  attachFileToBase,
  deleteFileWithBlobs,
  expiresAtFromHours,
  ingestUpload,
  readExtractedPreview,
  reprocessFile,
  resolveEmbeddingClient,
} from '../services/knowledge/ingest.ts';
import { hashEmbedding } from '../services/knowledge/embeddings.ts';
import { buildGroundedContext, citationsUsedInAnswer } from '../services/knowledge/rag.ts';
import { searchChunks } from '../services/knowledge/search.ts';

export const knowledgeRouter = Router();

// The knowledge tables reference users(id), so every route here is account-only.
// Ordinary chat still works for guests; the file library does not.
knowledgeRouter.use(requireAuth);

/** Base64 in a JSON body inflates by ~4/3, so this is the decoded ceiling. */
const MAX_INLINE_BYTES = 8 * 1024 * 1024;
const MAX_NAME_LENGTH = 120;
const MAX_DESCRIPTION_LENGTH = 500;
const MAX_QUESTION_LENGTH = 4000;
const MAX_RETRIEVED_CHUNKS = 2000;

const uploadLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  key: (req) => `knowledge:${req.userId ?? req.ip ?? 'unknown'}`,
  message: 'Too many uploads. Please wait a moment.',
  code: 'rate_limited',
});

const askLimiter = rateLimit({
  windowMs: config.chatRateLimit.windowMs,
  max: config.chatRateLimit.perOwner,
  key: (req) => `knowledge-ask:${req.userId ?? req.ip ?? 'unknown'}`,
  message: 'You are sending questions too quickly. Please wait a moment.',
  code: 'rate_limited',
});

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function bodyOf(req: Request): Record<string, unknown> {
  const body = req.body;
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return {};
  return body as Record<string, unknown>;
}

function paramOf(req: Request, name: string): string {
  const value = req.params[name];
  if (value === undefined || value === '') throw notFound('Not found');
  return value;
}

function optionalString(value: unknown, field: string, max: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw badRequest(`"${field}" must be a string`);
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  if (trimmed.length > max) throw badRequest(`"${field}" must be at most ${max} characters`);
  return trimmed;
}

function requiredString(value: unknown, field: string, max: number): string {
  const parsed = optionalString(value, field, max);
  if (parsed === undefined) throw badRequest(`"${field}" is required`);
  return parsed;
}

function optionalPositiveInt(value: unknown, field: string, max: number): number | undefined {
  if (value === undefined || value === null) return undefined;
  const parsed = typeof value === 'string' ? Number.parseInt(value, 10) : value;
  if (typeof parsed !== 'number' || !Number.isInteger(parsed) || parsed <= 0 || parsed > max) {
    throw badRequest(`"${field}" must be an integer between 1 and ${max}`);
  }
  return parsed;
}

/** The public shape of a file: no storage keys, no hashes, no paths. */
function publicFile(row: UploadedFileRow): Record<string, unknown> {
  return {
    id: row.id,
    filename: row.original_filename,
    mime_type: row.mime_type,
    size_bytes: row.size_bytes,
    scan_status: row.scan_status,
    parse_status: row.parse_status,
    page_count: row.page_count,
    expires_at: row.expires_at,
    created_at: row.created_at,
  };
}

function publicBase(row: KnowledgeBaseRow): Record<string, unknown> {
  const documents = listKnowledgeDocuments(row.id);
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    embedding_model: row.embedding_model,
    chunk_size: row.chunk_size,
    chunk_overlap: row.chunk_overlap,
    document_count: documents.length,
    chunk_count: documents.reduce((total, document) => total + document.chunk_count, 0),
    created_at: row.created_at,
  };
}

function publicDocument(row: KnowledgeDocumentRow, userId: string): Record<string, unknown> {
  const file = getUploadedFile(row.file_id, userId);
  return {
    id: row.id,
    file_id: row.file_id,
    filename: file?.original_filename ?? 'file',
    mime_type: file?.mime_type ?? 'application/octet-stream',
    index_status: row.index_status,
    chunk_count: row.chunk_count,
    indexed_at: row.indexed_at,
    created_at: row.created_at,
  };
}

/** Strict base64: a lenient decode would silently accept a corrupted upload. */
function decodeBase64(raw: unknown): Uint8Array {
  if (typeof raw !== 'string' || raw.trim() === '') {
    throw badRequest('"content" is required: the file as a base64 string');
  }

  const compact = raw.replace(/\s+/g, '');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(compact) || compact.length % 4 !== 0) {
    throw badRequest('"content" is not valid base64');
  }

  const bytes = Buffer.from(compact, 'base64');
  if (bytes.length === 0) throw badRequest('The file is empty.');
  if (bytes.length > MAX_INLINE_BYTES) {
    throw badRequest(`A single upload may be at most ${Math.round(MAX_INLINE_BYTES / (1024 * 1024))} MB.`);
  }
  return new Uint8Array(bytes);
}

function userIdOf(req: Request): string {
  // requireAuth guarantees this; the check keeps the type non-nullable.
  if (req.userId === undefined) throw notFound('Sign in required');
  return req.userId;
}

// ---------------------------------------------------------------------------
// Files
// ---------------------------------------------------------------------------

knowledgeRouter.post('/files', uploadLimiter, async (req, res, next) => {
  try {
    const body = bodyOf(req);
    const filename = requiredString(body['filename'], 'filename', 255);
    const contentType = optionalString(body['mimeType'], 'mimeType', 200);
    const bytes = decodeBase64(body['content']);
    const knowledgeBaseId = optionalString(body['knowledgeBaseId'], 'knowledgeBaseId', 64);

    const outcome = await ingestUpload({
      userId: userIdOf(req),
      filename,
      mimeType: contentType,
      bytes,
      ...(knowledgeBaseId !== undefined ? { knowledgeBaseId } : {}),
      ...(body['expiresInHours'] !== undefined ? { expiresInHours: body['expiresInHours'] } : {}),
    });

    // Activity Center (Section 19.2): an upload and, when it was indexed, the
    // document analysis. Both are best-effort side effects.
    recordActivity({
      userId: userIdOf(req),
      type: 'file_upload',
      title: `File uploaded: ${outcome.file.original_filename}`,
      status: 'completed',
      entityType: 'file',
      entityId: outcome.file.id,
      actionUrl: '/knowledge',
      metadata: { mime_type: outcome.file.mime_type, size_bytes: outcome.file.size_bytes },
    });
    if (outcome.document !== null) {
      recordActivity({
        userId: userIdOf(req),
        type: 'document_analysis',
        title: `Document indexed: ${outcome.file.original_filename}`,
        status: 'completed',
        entityType: 'file',
        entityId: outcome.file.id,
        actionUrl: '/knowledge',
        metadata: { chunk_count: outcome.chunkCount, page_count: outcome.pageCount },
      });
    }

    res.status(201).json({
      file: publicFile(outcome.file),
      document: outcome.document === null ? null : publicDocument(outcome.document, userIdOf(req)),
      chunk_count: outcome.chunkCount,
      page_count: outcome.pageCount,
      notes: outcome.notes,
    });
  } catch (error) {
    next(error);
  }
});

knowledgeRouter.get('/files', (req, res, next) => {
  try {
    const userId = userIdOf(req);
    const purged = purgeExpiredFiles(userId);

    const limit = optionalPositiveInt(req.query['limit'], 'limit', 200) ?? 50;
    const offset = optionalPositiveInt(req.query['offset'], 'offset', 100_000) ?? 0;

    const files = listUploadedFiles(userId, { limit, offset });

    res.json({
      files: files.map(publicFile),
      purged,
      ...(req.query['audit'] === '1' ? { audit: 'file-library' } : {}),
    });
  } catch (error) {
    next(error);
  }
});

knowledgeRouter.get('/files/:id/preview', (req, res, next) => {
  try {
    const userId = userIdOf(req);
    const file = getUploadedFile(paramOf(req, 'id'), userId);
    if (!file) throw notFound('File not found');

    const sidecar = readExtractedPreview(file);

    res.json({
      file: publicFile(file),
      pages: (sidecar?.pages ?? []).map((page) => ({
        page: page.page,
        label: page.label,
        text: page.text,
      })),
      notes: sidecar?.notes ?? ['preview_unavailable'],
    });
  } catch (error) {
    next(error);
  }
});

knowledgeRouter.post('/files/:id/reprocess', uploadLimiter, async (req, res, next) => {
  try {
    const outcome = await reprocessFile({ userId: userIdOf(req), fileId: paramOf(req, 'id') });
    recordActivity({
      userId: userIdOf(req),
      type: 'document_analysis',
      title: 'Document reprocessed',
      status: 'completed',
      entityType: 'file',
      entityId: paramOf(req, 'id'),
      actionUrl: '/knowledge',
      metadata: { chunk_count: outcome.chunkCount },
    });
    res.json({ chunk_count: outcome.chunkCount, documents: outcome.documents, notes: outcome.notes });
  } catch (error) {
    next(error);
  }
});

knowledgeRouter.delete('/files/:id', (req, res, next) => {
  try {
    const userId = userIdOf(req);
    const file = getUploadedFile(paramOf(req, 'id'), userId);
    if (!file) throw notFound('File not found');

    deleteFileWithBlobs(file);
    deleteUploadedFile(file.id, userId);
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

// ---------------------------------------------------------------------------
// Knowledge bases
// ---------------------------------------------------------------------------

knowledgeRouter.get('/bases', (req, res, next) => {
  try {
    const bases = listKnowledgeBases(userIdOf(req));
    res.json({ bases: bases.map(publicBase) });
  } catch (error) {
    next(error);
  }
});

knowledgeRouter.post('/bases', (req, res, next) => {
  try {
    const body = bodyOf(req);
    const base = createKnowledgeBase({
      userId: userIdOf(req),
      name: requiredString(body['name'], 'name', MAX_NAME_LENGTH),
      description: optionalString(body['description'], 'description', MAX_DESCRIPTION_LENGTH) ?? null,
      ...(optionalPositiveInt(body['chunkSize'], 'chunkSize', 4000) !== undefined
        ? { chunkSize: optionalPositiveInt(body['chunkSize'], 'chunkSize', 4000) as number }
        : {}),
      ...(optionalPositiveInt(body['chunkOverlap'], 'chunkOverlap', 1000) !== undefined
        ? { chunkOverlap: optionalPositiveInt(body['chunkOverlap'], 'chunkOverlap', 1000) as number }
        : {}),
    });

    res.status(201).json({ base: publicBase(base) });
  } catch (error) {
    next(error);
  }
});

knowledgeRouter.patch('/bases/:id', (req, res, next) => {
  try {
    const userId = userIdOf(req);
    const id = paramOf(req, 'id');
    if (!getKnowledgeBase(id, userId)) throw notFound('Knowledge base not found');

    const body = bodyOf(req);
    const fields: Parameters<typeof updateKnowledgeBase>[2] = {};

    if (body['name'] !== undefined) {
      fields.name = requiredString(body['name'], 'name', MAX_NAME_LENGTH);
    }
    if (body['description'] !== undefined) {
      fields.description = optionalString(body['description'], 'description', MAX_DESCRIPTION_LENGTH) ?? null;
    }
    const chunkSize = optionalPositiveInt(body['chunkSize'], 'chunkSize', 4000);
    if (chunkSize !== undefined) fields.chunk_size = chunkSize;
    const chunkOverlap = optionalPositiveInt(body['chunkOverlap'], 'chunkOverlap', 1000);
    if (chunkOverlap !== undefined) fields.chunk_overlap = chunkOverlap;

    if (Object.keys(fields).length === 0) {
      throw badRequest('Provide at least one of name, description, chunkSize or chunkOverlap');
    }

    updateKnowledgeBase(id, userId, fields);
    const base = getKnowledgeBase(id, userId);
    if (!base) throw notFound('Knowledge base not found');

    res.json({ base: publicBase(base) });
  } catch (error) {
    next(error);
  }
});

knowledgeRouter.delete('/bases/:id', (req, res, next) => {
  try {
    const userId = userIdOf(req);
    if (!deleteKnowledgeBase(paramOf(req, 'id'), userId)) throw notFound('Knowledge base not found');
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

knowledgeRouter.get('/bases/:id/documents', (req, res, next) => {
  try {
    const userId = userIdOf(req);
    const base = getKnowledgeBase(paramOf(req, 'id'), userId);
    if (!base) throw notFound('Knowledge base not found');

    res.json({ documents: listKnowledgeDocuments(base.id).map((document) => publicDocument(document, userId)) });
  } catch (error) {
    next(error);
  }
});

knowledgeRouter.post('/bases/:id/documents', uploadLimiter, async (req, res, next) => {
  try {
    const userId = userIdOf(req);
    const base = getKnowledgeBase(paramOf(req, 'id'), userId);
    if (!base) throw notFound('Knowledge base not found');

    const fileId = requiredString(bodyOf(req)['fileId'], 'fileId', 64);
    const already = listKnowledgeDocuments(base.id).find((document) => document.file_id === fileId);
    if (already) {
      res.status(200).json({ document: publicDocument(already, userId), chunk_count: already.chunk_count, reused: true });
      return;
    }

    const attached = await attachFileToBase({ userId, baseId: base.id, fileId });
    res.status(201).json({
      document: publicDocument(attached.document, userId),
      chunk_count: attached.chunkCount,
      reused: false,
    });
  } catch (error) {
    next(error);
  }
});

knowledgeRouter.delete('/bases/:id/documents/:documentId', (req, res, next) => {
  try {
    const userId = userIdOf(req);
    const base = getKnowledgeBase(paramOf(req, 'id'), userId);
    if (!base) throw notFound('Knowledge base not found');

    const document = findOwnedDocument(paramOf(req, 'documentId'), userId);
    if (!document || document.knowledge_base_id !== base.id) throw notFound('Document not found');

    if (!deleteKnowledgeDocument(document.id, base.id)) throw notFound('Document not found');
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

knowledgeRouter.post('/bases/:id/documents/:documentId/reindex', uploadLimiter, async (req, res, next) => {
  try {
    const userId = userIdOf(req);
    const base = getKnowledgeBase(paramOf(req, 'id'), userId);
    if (!base) throw notFound('Knowledge base not found');

    const document = findOwnedDocument(paramOf(req, 'documentId'), userId);
    if (!document || document.knowledge_base_id !== base.id) throw notFound('Document not found');

    // Reprocessing the file re-indexes it in every base that holds it, which
    // also picks up a changed chunk size on this one.
    const outcome = await reprocessFile({ userId, fileId: document.file_id });
    const refreshed = listKnowledgeDocuments(base.id).find((row) => row.file_id === document.file_id);

    res.json({
      document: refreshed === undefined ? null : publicDocument(refreshed, userId),
      chunk_count: outcome.chunkCount,
      notes: outcome.notes,
    });
  } catch (error) {
    next(error);
  }
});

// ---------------------------------------------------------------------------
// Grounded ask
// ---------------------------------------------------------------------------

knowledgeRouter.post('/ask', askLimiter, async (req, res, next) => {
  try {
    const userId = userIdOf(req);
    const body = bodyOf(req);

    const question = requiredString(body['question'], 'question', MAX_QUESTION_LENGTH);
    const knowledgeBaseId = optionalString(body['knowledgeBaseId'], 'knowledgeBaseId', 64);
    const limit = optionalPositiveInt(body['limit'], 'limit', 20) ?? 8;

    if (knowledgeBaseId !== undefined && !getKnowledgeBase(knowledgeBaseId, userId)) {
      throw notFound('Knowledge base not found');
    }

    const chunks = listOwnedChunks(userId, {
      ...(knowledgeBaseId !== undefined ? { knowledgeBaseIds: [knowledgeBaseId] } : {}),
    }).slice(0, MAX_RETRIEVED_CHUNKS);

    const embedding = await resolveEmbeddingClient().embed([question]);
    const queryEmbedding = embedding[0] ?? hashEmbedding(question);

    const retrieved = searchChunks({
      query: question,
      queryEmbedding,
      chunks,
      limit,
      minScore: 0.05,
    });

    const context = buildGroundedContext({ question, retrieved });

    const target = resolveInferenceTarget({
      model: optionalString(body['model'], 'model', 200),
      headers: req.headers,
      userId,
    });

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    const send = (event: string, data: unknown): void => {
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    send('meta', { citations: context.citations, model: target.upstreamModel, retrieved: retrieved.length });

    if (retrieved.length === 0) {
      // No sources means no grounded answer; saying that is the honest result.
      const message = 'I could not find anything about that in your uploaded documents.';
      send('delta', { text: message });
      send('done', { content: message, citations: [] });
      res.end();
      return;
    }

    const abort = new AbortController();
    res.on('close', () => abort.abort());

    let answer = '';
    try {
      for await (const delta of target.provider.streamChat({
        messages: [{ role: 'user', content: context.prompt }],
        model: target.upstreamModel,
        signal: abort.signal,
      })) {
        answer += delta;
        send('delta', { text: delta });
      }
    } catch (error) {
      if (!abort.signal.aborted) {
        send('error', {
          message: error instanceof Error && error.message !== '' ? error.message : 'The answer failed.',
          code: 'upstream_error',
        });
      }
      res.end();
      return;
    }

    if (abort.signal.aborted) {
      res.end();
      return;
    }

    // Only the sources the answer actually referenced come back as citations.
    const used = citationsUsedInAnswer(answer, context.citations);
    send('done', { content: answer, citations: used });
    res.end();
  } catch (error) {
    next(error);
  }
});

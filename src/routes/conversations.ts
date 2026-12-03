import { Router } from 'express';
import {
  createConversation,
  deleteConversation,
  getConversation,
  isConversationOwnedByOther,
  listConversations,
  listConversationsWithMessages,
  listMessages,
  renameConversation,
  setConversationMemory,
  upsertSyncedConversation,
  type SyncedConversation,
} from '../db/conversations.ts';
import { HttpError, badRequest, notFound } from '../middleware/errors.ts';
import { setConversationProject } from '../db/repositories/conversations.ts';
import { getThread, listThreadMessages, pathToLeaf } from '../db/repositories/threads.ts';
import { requireProjectWrite } from '../services/projects/access.ts';
import {
  exportTranscript,
  isExportFormat,
  type TranscriptMessage,
} from '../services/transcript.ts';

export const conversationsRouter = Router();

conversationsRouter.get('/', (req, res) => {
  res.json({ conversations: listConversations(req.ownerId) });
});

conversationsRouter.post('/', (req, res) => {
  const { title, model } = req.body ?? {};
  if (title != null && typeof title !== 'string') {
    throw badRequest('"title" must be a string when provided');
  }
  if (model != null && typeof model !== 'string') {
    throw badRequest('"model" must be a string when provided');
  }
  res.status(201).json({ conversation: createConversation(req.ownerId, { title, model }) });
});

/** Limits that keep one sync payload inside the shared 6 MB body ceiling. */
const MAX_SYNC_CONVERSATIONS = 200;
const MAX_SYNC_MESSAGES_PER_CONVERSATION = 500;
const MAX_SYNC_MESSAGE_CHARS = 200_000;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

function asIso(value: unknown, fallback: string): string {
  if (typeof value !== 'string') return fallback;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? fallback : new Date(ms).toISOString();
}

/**
 * GET /api/conversations/sync — every conversation plus its transcript.
 *
 * This is the read half of cloud sync. The client keeps IndexedDB as its local
 * store and calls this after sign-in to merge the account's history in, which
 * is what makes a new device (or a cleared browser) recover every chat instead
 * of one.
 */
conversationsRouter.get('/sync', (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  res.json({
    conversations: listConversationsWithMessages(req.ownerId),
  });
});

/**
 * POST /api/conversations/sync — upload local chats.
 *
 * Body: { conversations: [{ id, title, model, createdAt, updatedAt,
 * messages: [{ id, role, text | content, createdAt }] }] }
 *
 * Idempotent: the same payload may be sent on every sign-in and every "Sync
 * now". A conversation id owned by another account is skipped rather than
 * overwritten, so a crafted id cannot be used to write into someone else's
 * history.
 */
conversationsRouter.post('/sync', (req, res) => {
  const body = (req.body ?? {}) as Record<string, unknown>;
  const incoming = body.conversations;
  if (!Array.isArray(incoming)) {
    throw badRequest('"conversations" must be an array');
  }
  if (incoming.length > MAX_SYNC_CONVERSATIONS) {
    throw badRequest(`At most ${MAX_SYNC_CONVERSATIONS} conversations per sync`);
  }

  const now = new Date().toISOString();
  let conversations = 0;
  let messages = 0;
  let skipped = 0;

  for (const entry of incoming) {
    if (entry === null || typeof entry !== 'object') continue;
    const record = entry as Record<string, unknown>;
    const id = typeof record['id'] === 'string' ? record['id'].trim() : '';
    if (!UUID_RE.test(id)) continue;

    if (isConversationOwnedByOther(id, req.ownerId)) {
      skipped++;
      continue;
    }

    const rawMessages = Array.isArray(record['messages']) ? record['messages'] : [];
    const createdAt = asIso(record['createdAt'] ?? record['created_at'], now);
    const messagesOut: SyncedConversation['messages'] = [];

    for (const raw of rawMessages.slice(0, MAX_SYNC_MESSAGES_PER_CONVERSATION)) {
      if (raw === null || typeof raw !== 'object') continue;
      const message = raw as Record<string, unknown>;
      const text = typeof message['text'] === 'string'
        ? message['text']
        : typeof message['content'] === 'string'
          ? message['content']
          : null;
      if (text === null) continue;
      if (text.length > MAX_SYNC_MESSAGE_CHARS) continue;

      const role = message['role'] === 'assistant' ? 'assistant'
        : message['role'] === 'system' ? 'system' : 'user';
      const messageId = typeof message['id'] === 'string' && UUID_RE.test(message['id'])
        ? message['id']
        : crypto.randomUUID();

      messagesOut.push({
        id: messageId,
        role,
        content: text,
        created_at: asIso(message['createdAt'] ?? message['created_at'], createdAt),
      });
    }

    const title = typeof record['title'] === 'string' && record['title'].trim() !== ''
      ? record['title'].trim().slice(0, 200)
      : 'New chat';
    const model = typeof record['model'] === 'string' && record['model'] !== '' ? record['model'] : null;

    messages += upsertSyncedConversation(req.ownerId, {
      id,
      title,
      model,
      created_at: createdAt,
      updated_at: asIso(record['updatedAt'] ?? record['updated_at'], createdAt),
      messages: messagesOut,
    });
    conversations++;
  }

  res.json({ synced: { conversations, messages, skipped } });
});

conversationsRouter.get('/:id', (req, res) => {
  const conversation = getConversation(req.params.id, req.ownerId);
  if (!conversation) throw notFound('Conversation not found');
  res.json({ conversation, messages: listMessages(conversation.id) });
});

conversationsRouter.patch('/:id', (req, res) => {
  const { title, memoryEnabled } = req.body ?? {};
  const wantsTitle = title !== undefined;
  const wantsMemory = memoryEnabled !== undefined;

  if (!wantsTitle && !wantsMemory) {
    throw badRequest('Provide "title" and/or "memoryEnabled"');
  }
  if (wantsTitle && (typeof title !== 'string' || title.trim() === '')) {
    throw badRequest('"title" must be a non-empty string');
  }
  if (wantsMemory && typeof memoryEnabled !== 'boolean') {
    throw badRequest('"memoryEnabled" must be a boolean');
  }

  if (wantsTitle && !renameConversation(req.params.id, req.ownerId, title.trim())) {
    throw notFound('Conversation not found');
  }
  if (wantsMemory && !setConversationMemory(req.params.id, req.ownerId, memoryEnabled)) {
    throw notFound('Conversation not found');
  }
  res.json({ conversation: getConversation(req.params.id, req.ownerId) });
});

/**
 * Moves a conversation into a project, or removes it with `projectId: null`
 * (Section 10.1). The caller must own the chat and be able to edit the project.
 */
conversationsRouter.patch('/:id/project', (req, res, next) => {
  try {
    const userId = req.userId;
    if (!userId) throw new HttpError(401, 'Sign in required', { code: 'auth_required' });
    const id = req.params['id'] as string;
    if (!getThread(id, req.ownerId)) throw notFound('Conversation not found');

    const body = req.body ?? {};
    if (!('projectId' in body)) throw badRequest('Provide "projectId" (null removes it)');
    const projectId = (body as Record<string, unknown>)['projectId'];
    if (projectId !== null && typeof projectId !== 'string') {
      throw badRequest('"projectId" must be a string or null');
    }
    if (typeof projectId === 'string') requireProjectWrite(projectId, userId);
    if (!setConversationProject(id, req.ownerId, projectId ?? null)) {
      throw notFound('Conversation not found');
    }
    res.json({ conversation: getThread(id, req.ownerId) });
  } catch (error) {
    next(error);
  }
});

/** The same multi-format export the /api/chats engine offers (Section 16). */
conversationsRouter.get('/:id/export', (req, res, next) => {
  try {
    const thread = getThread(req.params['id'] as string, req.ownerId);
    if (!thread) throw notFound('Conversation not found');
    const formatRaw = typeof req.query['format'] === 'string' ? req.query['format'] : 'markdown';
    if (!isExportFormat(formatRaw)) {
      throw badRequest('"format" must be one of json, markdown, txt, html, pdf, docx or csv');
    }

    const path = pathToLeaf(listThreadMessages(thread.id), thread.active_leaf_message_id);
    const result = exportTranscript(formatRaw, {
      title: thread.title,
      createdAt: thread.created_at,
      messages: path.map(
        (message): TranscriptMessage => ({
          id: message.id,
          parent_message_id: message.parent_message_id,
          role: message.role,
          content: message.content,
          status: message.status,
          model_identifier: message.model_identifier,
          created_at: message.created_at,
        }),
      ),
    });

    const safeName =
      thread.title.replace(/[^a-z0-9-_]+/gi, '-').replace(/^-+|-+$/g, '') || 'conversation';
    res.setHeader('Content-Type', result.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}.${result.extension}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.status(200).send(result.body);
  } catch (error) {
    next(error);
  }
});

conversationsRouter.delete('/:id', (req, res) => {
  if (!deleteConversation(req.params.id, req.ownerId)) {
    throw notFound('Conversation not found');
  }
  res.status(204).end();
});

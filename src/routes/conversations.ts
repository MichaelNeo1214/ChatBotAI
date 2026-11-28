import { Router } from 'express';
import {
  createConversation,
  deleteConversation,
  getConversation,
  listConversations,
  listMessages,
  renameConversation,
  setConversationMemory,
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

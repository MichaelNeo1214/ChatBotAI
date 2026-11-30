/**
 * Message-tree conversation engine.
 *
 * This is the tree-based successor to the flat `/api/chat` + `/api/conversations`
 * pair, which stay in place for existing clients. Every turn is a node in a
 * parent/child tree, so:
 *
 *   regenerate      a second assistant child of the same user message
 *   edit & resend   a second user child of the same parent, plus its answer
 *   continue        an assistant child of the assistant being continued
 *   fork            a deep copy of the tree into a new conversation
 *
 * Nothing is ever overwritten, so the `< 1/N >` switcher can walk every branch.
 *
 * Streaming protocol (same as /api/chat): `meta` → `delta`* → `done`, or an
 * `error` frame. A cancelled turn keeps its partial text with status
 * `cancelled`; a failed one keeps it with status `failed`.
 */

import { Router } from 'express';
import type { Request, Response } from 'express';
import { config } from '../config.ts';
import {
  addThreadMessage,
  createThread,
  filterOwnedThreadIds,
  forkThread,
  getThread,
  getThreadMessage,
  listThreadMessages,
  listThreads,
  pathToLeaf,
  purgeExpiredTemporaryThreads,
  purgeThread,
  restoreThread,
  setActiveLeaf,
  siblingsOf,
  trashThread,
  updateThread,
  updateThreadMessage,
  type ThreadListFilters,
  type ThreadMessageRow,
  type ThreadRow,
  type ThreadScope,
  type ThreadSort,
} from '../db/repositories/threads.ts';
import {
  createConversationShare,
  listConversationShares,
  listMessageAttachments,
  revokeConversationShare,
  setConversationProject,
  setConversationTags,
  updateConversationOrganization,
} from '../db/repositories/conversations.ts';
import { getUploadedFile } from '../db/repositories/knowledge.ts';
import { readBlob } from '../services/files/blob-store.ts';
import { buildZipArchive } from '../services/files/zip-write.ts';
import { requireProjectWrite } from '../services/projects/access.ts';
import { recordActivity } from '../services/activity.ts';
import { hashPassword } from '../auth/password.ts';
import { HttpError, badRequest, notFound } from '../middleware/errors.ts';
import { rateLimit } from '../middleware/rate-limit.ts';
import { assertTurnQuota, concurrencyLimit } from '../services/billing/quota.ts';
import { documentBlock, parseAttachments } from '../providers/attachments.ts';
import { validateForModel } from '../providers/capabilities.ts';
import { descriptorCapabilities } from '../providers/catalog.ts';
import { parseChatParametersOrThrow } from '../providers/parameters.ts';
import type { ChatMessage, ChatParameters } from '../providers/types.ts';
import { resolveInferenceTarget, type InferenceTarget } from '../services/gateway.ts';
import { isFeatureOn } from '../services/feature-flags.ts';
import { createShareToken, isShareToken } from '../services/share.ts';
import {
  acquirePlatformSlot,
  checkPlatformFreeDailyLimit,
  recordTurnUsage,
  releasePlatformSlot,
  usageKeyFor,
} from '../services/usage.ts';
import {
  exportTranscript,
  isExportFormat,
  parseImport,
  type TranscriptMessage,
} from '../services/transcript.ts';

export const chatsRouter = Router();

const MAX_MESSAGE_LENGTH = 32_000;
const MAX_TITLE_LENGTH = 120;
const MAX_HISTORY = 40;
const MAX_COMPARE_MODELS = 3;
const MAX_BULK_IDS = 100;

const RATE_LIMITED = {
  code: 'rate_limited',
  message: 'You are sending messages too quickly. Please wait a moment.',
};

const ownerLimiter = rateLimit({
  ...RATE_LIMITED,
  windowMs: config.chatRateLimit.windowMs,
  max: config.chatRateLimit.perOwner,
  key: (req) => `chats:owner:${req.ownerId}`,
});
const ipLimiter = rateLimit({
  ...RATE_LIMITED,
  windowMs: config.chatRateLimit.windowMs,
  max: config.chatRateLimit.perIp,
  key: (req) => `chats:ip:${req.ip ?? 'unknown'}`,
});

// ---------------------------------------------------------------------------
// Request helpers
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

function queryString(req: Request, name: string): string | undefined {
  const value = req.query[name];
  if (typeof value === 'string') return value;
  return undefined;
}

function queryBool(req: Request, name: string): boolean | undefined {
  const raw = queryString(req, name);
  if (raw === undefined) return undefined;
  return raw === 'true' || raw === '1';
}

function optionalString(value: unknown, field: string, max: number): string | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw badRequest(`"${field}" must be a string when provided`);
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  if (trimmed.length > max) {
    throw badRequest(`"${field}" must be at most ${max} characters`);
  }
  return trimmed;
}

function requireThread(req: Request, id: string): ThreadRow {
  const thread = getThread(id, req.ownerId);
  if (!thread) throw notFound('Conversation not found');
  return thread;
}

/** Temporary chats get a retention deadline at creation time. */
function temporaryExpiry(): string {
  return new Date(Date.now() + config.temporaryChatRetentionHours * 60 * 60 * 1000).toISOString();
}

// ---------------------------------------------------------------------------
// Conversation CRUD and history
// ---------------------------------------------------------------------------

chatsRouter.post('/', (req, res, next) => {
  try {
    const body = bodyOf(req);
    const title = optionalString(body['title'], 'title', MAX_TITLE_LENGTH);
    const model = optionalString(body['model'], 'model', 200);
    const temporary = body['temporary'] === true;

    if (temporary && !isFeatureOn('ENABLE_TEMPORARY_CHAT', req.userId)) {
      throw new HttpError(400, 'Temporary Chat is disabled on this deployment.', {
        code: 'feature_disabled',
      });
    }

    const thread = createThread({
      ownerId: req.ownerId,
      ...(title !== undefined ? { title } : {}),
      ...(model !== undefined ? { modelId: model } : {}),
      ...(temporary ? { isTemporary: true, expiresAt: temporaryExpiry() } : {}),
    });

    res.status(201).json({ conversation: thread });
  } catch (error) {
    next(error);
  }
});

chatsRouter.get('/', (req, res, next) => {
  try {
    // Expired temporary chats are removed before the list is built, so they can
    // never be resurrected through the sidebar.
    purgeExpiredTemporaryThreads(req.ownerId);

    const sortRaw = queryString(req, 'sort');
    const sort: ThreadSort =
      sortRaw === 'oldest' || sortRaw === 'alphabetical' || sortRaw === 'updated'
        ? sortRaw
        : 'newest';

    const scopeRaw = queryString(req, 'scope');
    const scope: ThreadScope =
      scopeRaw === 'archived' || scopeRaw === 'all' ? scopeRaw : 'active';

    const temporaryRaw = queryString(req, 'temporary');
    const temporary: ThreadListFilters['temporary'] =
      temporaryRaw === 'only' || temporaryRaw === 'include' ? temporaryRaw : 'exclude';

    const limit = Number.parseInt(queryString(req, 'limit') ?? '50', 10);
    const offset = Number.parseInt(queryString(req, 'offset') ?? '0', 10);

    const filters: ThreadListFilters = {
      sort,
      scope,
      temporary,
      trash: queryBool(req, 'trash') === true,
      pinnedOnly: queryBool(req, 'pinned') === true,
      ...(queryString(req, 'q') !== undefined ? { search: queryString(req, 'q') as string } : {}),
      ...(queryString(req, 'model') !== undefined ? { model: queryString(req, 'model') } : {}),
      ...(queryString(req, 'from') !== undefined ? { createdFrom: queryString(req, 'from') } : {}),
      ...(queryString(req, 'to') !== undefined ? { createdTo: queryString(req, 'to') } : {}),
      limit: Number.isFinite(limit) && limit > 0 ? Math.min(limit, 100) : 50,
      offset: Number.isFinite(offset) && offset > 0 ? offset : 0,
    };

    res.json({ conversations: listThreads(req.ownerId, filters) });
  } catch (error) {
    next(error);
  }
});

/** Bulk archive / trash / restore / permanent delete. */
chatsRouter.post('/bulk', (req, res, next) => {
  try {
    const body = bodyOf(req);
    const action = body['action'];
    const ids = body['ids'];

    if (
      action !== 'archive' &&
      action !== 'unarchive' &&
      action !== 'delete' &&
      action !== 'restore' &&
      action !== 'permanent_delete' &&
      action !== 'export'
    ) {
      throw badRequest(
        '"action" must be archive, unarchive, delete, restore, permanent_delete or export',
      );
    }
    if (!Array.isArray(ids) || ids.length === 0) {
      throw badRequest('"ids" must be a non-empty array of conversation ids');
    }
    if (ids.length > MAX_BULK_IDS) {
      throw badRequest(`At most ${MAX_BULK_IDS} conversations can be changed at once`);
    }

    const owned = filterOwnedThreadIds(
      req.ownerId,
      ids.filter((id): id is string => typeof id === 'string'),
    );
    if (owned.length === 0) throw notFound('No owned conversations matched');

    // Bulk export (Section 15.2): one ZIP holding each conversation's full
    // transcript as JSON, so the bundle stays re-importable.
    if (action === 'export') {
      const entries: Array<{ name: string; data: string }> = [];
      let index = 0;
      for (const id of owned) {
        const thread = getThread(id, req.ownerId);
        if (!thread) continue;
        index += 1;
        const branch = pathToLeaf(listThreadMessages(thread.id), thread.active_leaf_message_id);
        const payload = {
          format: 'chatbotai-transcript',
          version: 1,
          conversation: { id: thread.id, title: thread.title, created_at: thread.created_at },
          messages: branch.map((message) => ({
            id: message.id,
            parent_message_id: message.parent_message_id,
            role: message.role,
            content: message.content,
            created_at: message.created_at,
          })),
        };
        const slug =
          thread.title.replace(/[^a-z0-9-_]+/gi, '-').replace(/^-+|-+$/g, '') || 'conversation';
        entries.push({ name: `${index}-${slug}.json`, data: `${JSON.stringify(payload, null, 2)}\n` });
      }
      if (entries.length === 0) throw notFound('No owned conversations matched');
      if (req.userId !== undefined) {
        recordActivity({
          userId: req.userId,
          type: 'file_export',
          title: `Bulk export of ${entries.length} conversations`,
          status: 'completed',
          entityType: 'conversation',
          metadata: { count: entries.length },
        });
      }
      res.setHeader('Content-Type', 'application/zip');
      res.setHeader('Content-Disposition', 'attachment; filename="conversations-export.zip"');
      res.setHeader('Cache-Control', 'private, no-store');
      res.status(200).send(buildZipArchive(entries));
      return;
    }

    let changed = 0;
    for (const id of owned) {
      const ok =
        action === 'archive'
          ? updateThread(id, req.ownerId, { is_archived: 1 })
          : action === 'unarchive'
            ? updateThread(id, req.ownerId, { is_archived: 0 })
            : action === 'delete'
              ? trashThread(id, req.ownerId)
              : action === 'restore'
                ? restoreThread(id, req.ownerId)
                : purgeThread(id, req.ownerId);
      if (ok) changed += 1;
    }

    res.json({ action, requested: ids.length, changed, ids: owned });
  } catch (error) {
    next(error);
  }
});

/** Import a JSON or Markdown transcript as a new conversation. */
chatsRouter.post('/import', (req, res, next) => {
  try {
    const parsed = parseImport(req.body);
    if (!parsed.ok || parsed.value === undefined) {
      throw badRequest(parsed.error ?? 'Invalid transcript');
    }

    const imported = parsed.value;
    const thread = createThread({
      ownerId: req.ownerId,
      ...(imported.title !== undefined ? { title: imported.title } : {}),
    });

    let parentId: string | null = null;
    let lastId: string | null = null;
    for (const message of imported.messages) {
      const row = addThreadMessage({
        conversationId: thread.id,
        parentMessageId: parentId,
        role: message.role,
        content: message.content,
        status: 'completed',
      });
      parentId = row.id;
      lastId = row.id;
    }
    if (lastId !== null) setActiveLeaf(thread.id, req.ownerId, lastId);

    res.status(201).json({
      conversation: getThread(thread.id, req.ownerId) ?? thread,
      importedMessages: imported.messages.length,
    });
  } catch (error) {
    next(error);
  }
});

chatsRouter.get('/:id', (req, res, next) => {
  try {
    const thread = requireThread(req, paramOf(req, 'id'));
    const messages = listThreadMessages(thread.id);
    const path = pathToLeaf(messages, thread.active_leaf_message_id);

    // Branch metadata powers the `< 1/N >` switcher without a second request.
    const annotated = path.map((message) => {
      const siblings = siblingsOf(thread.id, message.parent_message_id);
      return {
        ...message,
        sibling_index: siblings.findIndex((sibling) => sibling.id === message.id) + 1,
        sibling_count: siblings.length,
      };
    });

    res.json({
      conversation: thread,
      messages: annotated,
      all_message_count: messages.length,
    });
  } catch (error) {
    next(error);
  }
});

chatsRouter.patch('/:id', (req, res, next) => {
  try {
    const id = paramOf(req, 'id');
    requireThread(req, id);
    const body = bodyOf(req);

    const fields: Parameters<typeof updateThread>[2] = {};

    if (body['title'] !== undefined) {
      const title = optionalString(body['title'], 'title', MAX_TITLE_LENGTH);
      if (title === undefined) throw badRequest('"title" must not be empty');
      fields.title = title;
    }
    if (typeof body['pinned'] === 'boolean') fields.is_pinned = body['pinned'];
    if (typeof body['archived'] === 'boolean') fields.is_archived = body['archived'];

    if (body['temporary'] !== undefined) {
      if (typeof body['temporary'] !== 'boolean') {
        throw badRequest('"temporary" must be a boolean');
      }
      // Converting a Temporary Chat to a regular one keeps the transcript but
      // drops the retention deadline.
      fields.is_temporary = body['temporary'];
      fields.expires_at = body['temporary'] ? temporaryExpiry() : null;
    }

    // Organization tools (Section 15.2): tags, favourites, folders, projects.
    let organized = false;
    if (body['tags'] !== undefined) {
      if (!Array.isArray(body['tags'])) throw badRequest('"tags" must be an array of strings');
      const tags = body['tags']
        .filter((value): value is string => typeof value === 'string')
        .map((value) => value.trim())
        .filter((value) => value !== '' && value.length <= 40)
        .slice(0, 20);
      setConversationTags(id, req.ownerId, tags);
      organized = true;
    }
    if (body['favorite'] !== undefined) {
      if (typeof body['favorite'] !== 'boolean') throw badRequest('"favorite" must be a boolean');
      updateConversationOrganization(id, req.ownerId, { isFavorite: body['favorite'] });
      organized = true;
    }
    if (body['folderId'] !== undefined) {
      const folderId = body['folderId'];
      if (folderId !== null && typeof folderId !== 'string') {
        throw badRequest('"folderId" must be a string or null');
      }
      updateConversationOrganization(id, req.ownerId, { folderId: folderId ?? null });
      organized = true;
    }
    if (body['projectId'] !== undefined) {
      const userId = req.userId;
      if (!userId) throw new HttpError(401, 'Sign in required', { code: 'auth_required' });
      const projectId = body['projectId'];
      if (projectId !== null && typeof projectId !== 'string') {
        throw badRequest('"projectId" must be a string or null');
      }
      if (typeof projectId === 'string') requireProjectWrite(projectId, userId);
      setConversationProject(id, req.ownerId, projectId ?? null);
      organized = true;
    }

    if (Object.keys(fields).length === 0 && !organized) {
      throw badRequest(
        'Provide at least one of title, pinned, archived, temporary, tags, favorite, folderId or projectId',
      );
    }

    if (Object.keys(fields).length > 0) updateThread(id, req.ownerId, fields);
    res.json({ conversation: getThread(id, req.ownerId) });
  } catch (error) {
    next(error);
  }
});

chatsRouter.delete('/:id', (req, res, next) => {
  try {
    const id = paramOf(req, 'id');
    const permanent = queryBool(req, 'permanent') === true;

    const ok = permanent ? purgeThread(id, req.ownerId) : trashThread(id, req.ownerId);
    if (!ok) throw notFound('Conversation not found');
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

/**
 * Bulk actions (Section 15.2): delete, archive or export many owned chats.
 *
 * `filterOwnedThreadIds` runs first, so an id belonging to another account is
 * silently dropped rather than acted on or reported — the same 404-shaped
 * isolation the single-chat routes use.
 */
chatsRouter.post('/:id/restore', (req, res, next) => {
  try {
    const id = paramOf(req, 'id');
    if (!restoreThread(id, req.ownerId)) throw notFound('Conversation not found in trash');
    res.json({ conversation: getThread(id, req.ownerId) });
  } catch (error) {
    next(error);
  }
});

chatsRouter.get('/:id/export', (req, res, next) => {
  try {
    const thread = requireThread(req, paramOf(req, 'id'));
    const formatRaw = queryString(req, 'format') ?? 'markdown';
    if (!isExportFormat(formatRaw)) {
      throw badRequest('"format" must be one of json, markdown, txt, html or pdf');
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

    const safeName = thread.title.replace(/[^a-z0-9-_]+/gi, '-').replace(/^-+|-+$/g, '') || 'conversation';
    if (req.userId !== undefined) {
      recordActivity({
        userId: req.userId,
        type: 'file_export',
        title: `Conversation exported as ${formatRaw}`,
        status: 'completed',
        entityType: 'conversation',
        entityId: thread.id,
        metadata: { format: formatRaw },
      });
    }
    res.setHeader('Content-Type', result.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}.${result.extension}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.status(200).send(result.body);
  } catch (error) {
    next(error);
  }
});

/**
 * Attachment bundle (Section 16): every file attached to this branch, plus a
 * manifest, as one ZIP. Files are read through the same blob store the library
 * uses, and only the caller's own uploads are included.
 */
chatsRouter.get('/:id/attachments', (req, res, next) => {
  try {
    const thread = requireThread(req, paramOf(req, 'id'));
    const messages = pathToLeaf(listThreadMessages(thread.id), thread.active_leaf_message_id);
    const entries: Array<{ name: string; data: string | Uint8Array }> = [];
    const manifest: Array<Record<string, unknown>> = [];
    const seen = new Set<string>();

    for (const message of messages) {
      for (const attachment of listMessageAttachments(message.id)) {
        const fileId = attachment.uploaded_file_id;
        if (!fileId || seen.has(fileId)) continue;
        const file = getUploadedFile(fileId, req.ownerId);
        if (!file) continue;
        const bytes = readBlob(file.storage_key);
        if (bytes === null) continue;
        seen.add(fileId);
        entries.push({ name: `attachments/${file.original_filename}`, data: bytes });
        manifest.push({
          message_id: message.id,
          file_id: file.id,
          filename: file.original_filename,
          mime_type: file.mime_type,
          size_bytes: file.size_bytes,
        });
      }
    }

    if (entries.length === 0) throw notFound('This conversation has no downloadable attachments');

    entries.push({
      name: 'manifest.json',
      data: `${JSON.stringify({ conversation: thread.title, files: manifest }, null, 2)}\n`,
    });

    const safeName = thread.title.replace(/[^a-z0-9-_]+/gi, '-').replace(/^-+|-+$/g, '') || 'conversation';
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', `attachment; filename="${safeName}-attachments.zip"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.status(200).send(buildZipArchive(entries));
  } catch (error) {
    next(error);
  }
});

chatsRouter.post('/:id/fork', (req, res, next) => {
  try {
    const thread = requireThread(req, paramOf(req, 'id'));
    const forked = forkThread({
      thread,
      messages: listThreadMessages(thread.id),
      ownerId: req.ownerId,
    });
    res.status(201).json({ conversation: forked });
  } catch (error) {
    next(error);
  }
});

// ---------------------------------------------------------------------------
// Branches
// ---------------------------------------------------------------------------

chatsRouter.get('/:id/branches/:messageId', (req, res, next) => {
  try {
    const thread = requireThread(req, paramOf(req, 'id'));
    const message = getThreadMessage(paramOf(req, 'messageId'), thread.id);
    if (!message) throw notFound('Message not found');

    const siblings = siblingsOf(thread.id, message.parent_message_id);
    res.json({
      parent_message_id: message.parent_message_id,
      current: message.id,
      index: siblings.findIndex((sibling) => sibling.id === message.id) + 1,
      count: siblings.length,
      siblings: siblings.map((sibling) => ({
        id: sibling.id,
        role: sibling.role,
        content: sibling.content,
        model_identifier: sibling.model_identifier,
        created_at: sibling.created_at,
      })),
    });
  } catch (error) {
    next(error);
  }
});

/** Switches the reader to another sibling, making it the active branch. */
chatsRouter.post('/:id/branch', (req, res, next) => {
  try {
    const thread = requireThread(req, paramOf(req, 'id'));
    const messageId = bodyOf(req)['messageId'];
    if (typeof messageId !== 'string' || messageId === '') {
      throw badRequest('"messageId" is required');
    }

    const message = getThreadMessage(messageId, thread.id);
    if (!message) throw notFound('Message not found');

    setActiveLeaf(thread.id, req.ownerId, message.id);
    res.json({ conversation: getThread(thread.id, req.ownerId), active_leaf_message_id: message.id });
  } catch (error) {
    next(error);
  }
});

// ---------------------------------------------------------------------------
// Sharing
// ---------------------------------------------------------------------------

chatsRouter.post('/:id/shares', async (req, res, next) => {
  try {
    const thread = requireThread(req, paramOf(req, 'id'));
    const body = bodyOf(req);

    const visibility = body['visibility'] ?? 'public';
    if (visibility !== 'public' && visibility !== 'password_protected') {
      throw badRequest('"visibility" must be public or password_protected');
    }

    const password = optionalString(body['password'], 'password', 200);
    if (visibility === 'password_protected' && password === undefined) {
      throw badRequest('A password is required for a password-protected share');
    }

    let messageId: string | null = null;
    if (body['messageId'] !== undefined && body['messageId'] !== null) {
      if (typeof body['messageId'] !== 'string') {
        throw badRequest('"messageId" must be a string when provided');
      }
      const message = getThreadMessage(body['messageId'], thread.id);
      if (!message) throw notFound('Message not found');
      messageId = message.id;
    }

    let expiresAt: string | undefined;
    const expiresInHours = body['expiresInHours'];
    if (expiresInHours !== undefined && expiresInHours !== null) {
      if (
        typeof expiresInHours !== 'number' ||
        !Number.isFinite(expiresInHours) ||
        expiresInHours <= 0 ||
        expiresInHours > 24 * 365
      ) {
        throw badRequest('"expiresInHours" must be a number between 1 and 8760');
      }
      expiresAt = new Date(Date.now() + expiresInHours * 60 * 60 * 1000).toISOString();
    }

    const redactPii = body['redactPii'] !== false;

    const share = createConversationShare({
      conversationId: thread.id,
      ...(messageId !== null ? { messageId } : {}),
      shareToken: createShareToken(),
      visibility,
      ...(password !== undefined ? { passwordHash: await hashPassword(password) } : {}),
      redactPii,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    });

    res.status(201).json({
      share: {
        token: share.share_token,
        visibility: share.visibility,
        message_id: share.message_id ?? null,
        redact_pii: share.redact_pii === 1,
        expires_at: share.expires_at ?? null,
        created_at: share.created_at,
      },
      url: `/share/${share.share_token}`,
    });
  } catch (error) {
    next(error);
  }
});

chatsRouter.get('/:id/shares', (req, res, next) => {
  try {
    const thread = requireThread(req, paramOf(req, 'id'));
    res.json({
      shares: listConversationShares(thread.id).map((share) => ({
        token: share.share_token,
        visibility: share.visibility,
        message_id: share.message_id ?? null,
        redact_pii: share.redact_pii === 1,
        expires_at: share.expires_at ?? null,
        revoked_at: share.revoked_at ?? null,
        created_at: share.created_at,
      })),
    });
  } catch (error) {
    next(error);
  }
});

chatsRouter.delete('/:id/shares/:token', (req, res, next) => {
  try {
    const thread = requireThread(req, paramOf(req, 'id'));
    const token = paramOf(req, 'token');
    if (!isShareToken(token)) throw notFound('Share not found');

    const owned = listConversationShares(thread.id).some(
      (share) => share.share_token === token,
    );
    if (!owned) throw notFound('Share not found');

    revokeConversationShare(token);
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

// ---------------------------------------------------------------------------
// Streaming turns
// ---------------------------------------------------------------------------

interface StreamInput {
  req: Request;
  res: Response;
  thread: ThreadRow;
  /** Parent of the assistant message about to be created. */
  parentId: string | null;
  /** Model context, already ending with the user turn. */
  history: ChatMessage[];
  target: InferenceTarget;
  parameters: ChatParameters;
  /** Present when this turn also created a user message. */
  userMessageId?: string;
}

/** Maps stored rows to the provider-facing message list. */
function toChatMessages(rows: ThreadMessageRow[]): ChatMessage[] {
  return rows
    .filter((row) => row.role === 'user' || row.role === 'assistant')
    .filter((row) => row.content.trim() !== '')
    .slice(-MAX_HISTORY)
    .map((row) => ({ role: row.role as 'user' | 'assistant', content: row.content }));
}

/** Runs one assistant turn, streaming it over SSE and recording the outcome. */
async function streamAssistant(input: StreamInput): Promise<void> {
  const { req, res, thread, parentId, history, target, parameters } = input;

  const assistant = addThreadMessage({
    conversationId: thread.id,
    parentMessageId: parentId,
    role: 'assistant',
    content: '',
    status: 'processing',
    modelIdentifier: target.upstreamModel,
    credentialSource: target.credentialSource,
  });

  const isPlatformFree = target.credentialSource === 'platform_free';
  const usageKey = usageKeyFor({ userId: req.userId, ownerId: req.ownerId });
  let slotHeld = false;

  if (isPlatformFree) {
    if (!acquirePlatformSlot(usageKey)) {
      updateThreadMessage(assistant.id, thread.id, { status: 'failed' });
      throw new HttpError(
        429,
        'You already have the maximum number of free requests in flight. Please wait for one to finish.',
        { code: 'concurrency_limit' },
      );
    }
    slotHeld = true;
  } else if (req.userId !== undefined) {
    // BYOK skips the daily cap but still gets an anti-abuse concurrency budget.
    if (!acquirePlatformSlot(usageKey, concurrencyLimit(req.userId))) {
      updateThreadMessage(assistant.id, thread.id, { status: 'failed' });
      throw new HttpError(
        429,
        'You already have the maximum number of requests in flight. Please wait for one to finish.',
        { code: 'concurrency_limit' },
      );
    }
    slotHeld = true;
  }

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  const send = (event: string, data: unknown): void => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  send('meta', {
    conversationId: thread.id,
    messageId: assistant.id,
    ...(input.userMessageId !== undefined ? { userMessageId: input.userMessageId } : {}),
    parentMessageId: parentId,
    model: target.upstreamModel,
    credentialSource: target.credentialSource,
  });

  const abort = new AbortController();
  res.on('close', () => abort.abort());

  let answer = '';
  let failed = false;

  try {
    for await (const chunk of target.provider.streamChat({
      messages: history,
      model: target.upstreamModel,
      ...(Object.keys(parameters).length > 0 ? { parameters } : {}),
      signal: abort.signal,
    })) {
      answer += chunk;
      send('delta', { text: chunk });
    }
  } catch (streamError) {
    failed = true;
    const cancelled = abort.signal.aborted;

    updateThreadMessage(assistant.id, thread.id, {
      content: answer,
      status: cancelled ? 'cancelled' : 'failed',
    });

    if (!cancelled) {
      console.error('[chats] provider stream failed', streamError);
      const message =
        streamError instanceof Error && streamError.message.trim() !== ''
          ? streamError.message
          : 'The assistant failed to finish this response.';
      send('error', { message, code: 'upstream_error', messageId: assistant.id });
    }
  } finally {
    if (slotHeld) releasePlatformSlot(usageKey);
  }

  if (!failed) {
    updateThreadMessage(assistant.id, thread.id, {
      content: answer,
      status: 'completed',
      token_output: Math.ceil(answer.length / 4),
    });
    setActiveLeaf(thread.id, req.ownerId, assistant.id);

    if (req.userId !== undefined) {
      recordTurnUsage({
        userId: req.userId,
        credentialSource: target.credentialSource,
        conversationId: thread.id,
        modelIdentifier: target.upstreamModel,
        inputChars: history.reduce((total, message) => total + message.content.length, 0),
        outputChars: answer.length,
      });
    }

    send('done', { messageId: assistant.id, content: answer, status: 'completed' });
  }

  res.end();
}

/** Parses and validates the parts of a turn body shared by every endpoint. */
function readTurnBody(req: Request): {
  message: string;
  parentMessageId?: string;
  parameters: unknown;
  attachments: unknown;
  model?: string;
} {
  const body = bodyOf(req);
  const message = body['message'];

  if (typeof message !== 'string' || message.trim() === '') {
    throw badRequest('"message" is required and must be a non-empty string');
  }
  if (message.length > MAX_MESSAGE_LENGTH) {
    throw badRequest(`"message" must be at most ${MAX_MESSAGE_LENGTH} characters`);
  }

  const parentMessageId = optionalString(body['parentMessageId'], 'parentMessageId', 64);
  const model = optionalString(body['model'], 'model', 200);

  return {
    message: message.trim(),
    ...(parentMessageId !== undefined ? { parentMessageId } : {}),
    parameters: body['parameters'],
    attachments: body['attachments'],
    ...(model !== undefined ? { model } : {}),
  };
}

/** Shared pre-flight: parameters, catalogue gating, credential and free limits. */
function prepareTurn(input: {
  req: Request;
  model: string | undefined;
  parameters: unknown;
}): { target: InferenceTarget; parameters: ChatParameters; platformFree: boolean } {
  const parameters = parseChatParametersOrThrow(input.parameters);

  if (parameters.streaming === false) {
    throw badRequest(
      'This endpoint streams its answer; omit parameters.streaming or send true.',
      { code: 'unsupported_streaming' },
    );
  }

  const target = resolveInferenceTarget({
    model: input.model,
    headers: input.req.headers,
    userId: input.req.userId,
  });

  if (target.catalogModel !== undefined) {
    const gate = validateForModel(parameters, descriptorCapabilities(target.catalogModel));
    if (!gate.ok) {
      throw badRequest(gate.error ?? 'Unsupported parameter.', { code: 'unsupported_parameter' });
    }
  }

  const platformFree = target.credentialSource === 'platform_free';
  if (platformFree) {
    const daily = checkPlatformFreeDailyLimit({
      userId: input.req.userId,
      ownerId: input.req.ownerId,
    });
    if (!daily.allowed) {
      throw new HttpError(
        429,
        `You have reached today's free message limit (${daily.limit}). Add your own API key in Settings to keep chatting.`,
        { code: 'daily_limit_reached', extra: { limit: daily.limit, used: daily.used } },
      );
    }
  }

  if (input.req.userId !== undefined) {
    assertTurnQuota({
      userId: input.req.userId,
      credentialSource: target.credentialSource,
      modelIdentifier: target.upstreamModel,
    });
  }

  return { target, parameters, platformFree };
}

/** POST /api/chats/:id/messages — a normal turn, extending the active branch. */
chatsRouter.post('/:id/messages', ownerLimiter, ipLimiter, async (req, res, next) => {
  try {
    const thread = requireThread(req, paramOf(req, 'id'));
    if (thread.is_temporary === 1 && thread.expires_at !== null) {
      if (Date.parse(thread.expires_at) <= Date.now()) {
        purgeThread(thread.id, req.ownerId);
        throw notFound('Conversation not found');
      }
    }

    const turn = readTurnBody(req);
    const attachment = parseAttachments(turn.attachments);
    const promptText =
      attachment.documentText !== ''
        ? `${documentBlock(attachment.documentName, attachment.documentText)}\n\n${turn.message}`
        : turn.message;

    const { target, parameters } = prepareTurn({
      req,
      model: turn.model,
      parameters: turn.parameters,
    });

    const messages = listThreadMessages(thread.id);
    let parentId: string | null;
    if (turn.parentMessageId !== undefined) {
      const parent = getThreadMessage(turn.parentMessageId, thread.id);
      if (!parent) throw notFound('Parent message not found');
      parentId = parent.id;
    } else {
      const path = pathToLeaf(messages, thread.active_leaf_message_id);
      parentId = path.length > 0 ? (path[path.length - 1]?.id ?? null) : null;
    }

    const ancestorPath = pathToLeaf(messages, parentId);
    const history: ChatMessage[] = [
      ...toChatMessages(ancestorPath),
      {
        role: 'user',
        content: promptText,
        ...(attachment.images.length > 0 ? { images: attachment.images } : {}),
      },
    ];

    // Persist what the user typed, never the injected document text.
    const userMessage = addThreadMessage({
      conversationId: thread.id,
      parentMessageId: parentId,
      role: 'user',
      content: turn.message,
      status: 'completed',
      credentialSource: target.credentialSource,
    });

    if (ancestorPath.length === 0 && thread.title === 'New chat') {
      updateThread(thread.id, req.ownerId, { title: turn.message.slice(0, 60) });
    }

    await streamAssistant({
      req,
      res,
      thread,
      parentId: userMessage.id,
      history,
      target,
      parameters,
      userMessageId: userMessage.id,
    });
  } catch (error) {
    next(error);
  }
});

/** POST /api/chats/:id/regenerate — a sibling assistant answer, no new user row. */
chatsRouter.post('/:id/regenerate', ownerLimiter, ipLimiter, async (req, res, next) => {
  try {
    const thread = requireThread(req, paramOf(req, 'id'));
    const body = bodyOf(req);
    const messageId = optionalString(body['messageId'], 'messageId', 64);

    const messages = listThreadMessages(thread.id);
    const path = pathToLeaf(messages, thread.active_leaf_message_id);
    const targetMessage =
      messageId !== undefined
        ? getThreadMessage(messageId, thread.id)
        : [...path].reverse().find((message) => message.role === 'assistant');

    if (!targetMessage) throw notFound('Message not found');
    if (targetMessage.role !== 'assistant') {
      throw badRequest('Only an assistant message can be regenerated');
    }

    const parentId = targetMessage.parent_message_id;
    if (parentId === null) throw badRequest('This message has no prompt to regenerate from');

    const userMessage = getThreadMessage(parentId, thread.id);
    if (!userMessage) throw notFound('Prompt message not found');

    const { target, parameters } = prepareTurn({
      req,
      model: optionalString(body['model'], 'model', 200),
      parameters: body['parameters'],
    });

    const history = toChatMessages(pathToLeaf(messages, userMessage.id));
    setActiveLeaf(thread.id, req.ownerId, targetMessage.id);

    await streamAssistant({
      req,
      res,
      thread,
      parentId: userMessage.id,
      history,
      target,
      parameters,
      userMessageId: userMessage.id,
    });
  } catch (error) {
    next(error);
  }
});

/** POST /api/chats/:id/continue — extends a truncated answer. */
chatsRouter.post('/:id/continue', ownerLimiter, ipLimiter, async (req, res, next) => {
  try {
    const thread = requireThread(req, paramOf(req, 'id'));
    const body = bodyOf(req);
    const messageId = optionalString(body['messageId'], 'messageId', 64);

    const messages = listThreadMessages(thread.id);
    const path = pathToLeaf(messages, thread.active_leaf_message_id);
    const targetMessage =
      messageId !== undefined
        ? getThreadMessage(messageId, thread.id)
        : [...path].reverse().find((message) => message.content.trim() !== '');

    if (!targetMessage) throw notFound('Message not found');
    if (targetMessage.role !== 'assistant') {
      throw badRequest('Only an assistant message can be continued');
    }

    const { target, parameters } = prepareTurn({
      req,
      model: optionalString(body['model'], 'model', 200),
      parameters: body['parameters'],
    });

    const history: ChatMessage[] = [
      ...toChatMessages(pathToLeaf(messages, targetMessage.id)),
      {
        role: 'user',
        content:
          'Continue the previous answer from exactly where it stopped. Do not repeat what was already written.',
      },
    ];

    await streamAssistant({
      req,
      res,
      thread,
      parentId: targetMessage.id,
      history,
      target,
      parameters,
    });
  } catch (error) {
    next(error);
  }
});

/** POST /api/chats/:id/messages/:messageId/resend — edit a prompt and re-answer. */
chatsRouter.post('/:id/messages/:messageId/resend', ownerLimiter, ipLimiter, async (req, res, next) => {
  try {
    const thread = requireThread(req, paramOf(req, 'id'));
    const body = bodyOf(req);
    const messageId = paramOf(req, 'messageId');

    const original = getThreadMessage(messageId, thread.id);
    if (!original) throw notFound('Message not found');
    if (original.role !== 'user') throw badRequest('Only a user message can be edited');

    const content = body['message'] ?? body['content'];
    if (typeof content !== 'string' || content.trim() === '') {
      throw badRequest('"message" is required and must be a non-empty string');
    }
    if (content.length > MAX_MESSAGE_LENGTH) {
      throw badRequest(`"message" must be at most ${MAX_MESSAGE_LENGTH} characters`);
    }

    const { target, parameters } = prepareTurn({
      req,
      model: optionalString(body['model'], 'model', 200),
      parameters: body['parameters'],
    });

    const messages = listThreadMessages(thread.id);
    const parentId = original.parent_message_id;

    // A sibling prompt under the same parent: the original branch is untouched.
    const edited = addThreadMessage({
      conversationId: thread.id,
      parentMessageId: parentId,
      role: 'user',
      content: content.trim(),
      status: 'completed',
      credentialSource: target.credentialSource,
    });

    const history: ChatMessage[] = [
      ...toChatMessages(pathToLeaf(messages, parentId)),
      { role: 'user', content: content.trim() },
    ];

    await streamAssistant({
      req,
      res,
      thread,
      parentId: edited.id,
      history,
      target,
      parameters,
      userMessageId: edited.id,
    });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/chats/:id/compare
 *
 * Runs one prompt against up to three models and stores each answer as a
 * sibling of the same prompt, so the comparison survives a reload and the
 * branch switcher can revisit it. Non-streaming: the client gets the finished
 * answers in one JSON response.
 */
chatsRouter.post('/:id/compare', ownerLimiter, ipLimiter, async (req, res, next) => {
  try {
    const thread = requireThread(req, paramOf(req, 'id'));
    const body = bodyOf(req);

    const prompt = body['prompt'];
    if (typeof prompt !== 'string' || prompt.trim() === '') {
      throw badRequest('"prompt" is required and must be a non-empty string');
    }
    if (prompt.length > MAX_MESSAGE_LENGTH) {
      throw badRequest(`"prompt" must be at most ${MAX_MESSAGE_LENGTH} characters`);
    }

    const modelIds = body['modelIds'];
    if (!Array.isArray(modelIds) || modelIds.length < 2) {
      throw badRequest('"modelIds" must list at least two models');
    }
    if (modelIds.length > MAX_COMPARE_MODELS) {
      throw badRequest(`At most ${MAX_COMPARE_MODELS} models can be compared at once`);
    }
    if (!modelIds.every((id): id is string => typeof id === 'string' && id !== '')) {
      throw badRequest('"modelIds" must contain model ids');
    }

    const parameters = parseChatParametersOrThrow(body['parameters']);
    const messages = listThreadMessages(thread.id);
    const path = pathToLeaf(messages, thread.active_leaf_message_id);
    const parentId = path.length > 0 ? (path[path.length - 1]?.id ?? null) : null;

    const userMessage = addThreadMessage({
      conversationId: thread.id,
      parentMessageId: parentId,
      role: 'user',
      content: prompt.trim(),
      status: 'completed',
    });

    const history: ChatMessage[] = [
      ...toChatMessages(path),
      { role: 'user', content: prompt.trim() },
    ];

    const results: {
      modelId: string;
      messageId: string | null;
      content: string;
      status: string;
      error?: string;
    }[] = [];

    let firstAssistantId: string | null = null;

    for (const modelId of modelIds) {
      try {
        const target = resolveInferenceTarget({
          model: modelId,
          headers: req.headers,
          userId: req.userId,
        });
        if (target.catalogModel !== undefined) {
          const gate = validateForModel(parameters, descriptorCapabilities(target.catalogModel));
          if (!gate.ok) {
            results.push({
              modelId,
              messageId: null,
              content: '',
              status: 'failed',
              error: gate.error ?? 'Unsupported parameter.',
            });
            continue;
          }
        }

        const answer = addThreadMessage({
          conversationId: thread.id,
          parentMessageId: userMessage.id,
          role: 'assistant',
          content: '',
          status: 'processing',
          modelIdentifier: target.upstreamModel,
          credentialSource: target.credentialSource,
        });

        let text = '';
        try {
          for await (const chunk of target.provider.streamChat({
            messages: history,
            model: target.upstreamModel,
            ...(Object.keys(parameters).length > 0 ? { parameters } : {}),
          })) {
            text += chunk;
          }
        } catch (streamError) {
          const message =
            streamError instanceof Error && streamError.message.trim() !== ''
              ? streamError.message
              : 'The model failed to answer.';
          updateThreadMessage(answer.id, thread.id, { content: text, status: 'failed' });
          results.push({
            modelId,
            messageId: answer.id,
            content: text,
            status: 'failed',
            error: message,
          });
          continue;
        }

        updateThreadMessage(answer.id, thread.id, {
          content: text,
          status: 'completed',
          token_output: Math.ceil(text.length / 4),
        });
        if (firstAssistantId === null) firstAssistantId = answer.id;

        results.push({
          modelId,
          messageId: answer.id,
          content: text,
          status: 'completed',
        });
      } catch (error) {
        results.push({
          modelId,
          messageId: null,
          content: '',
          status: 'failed',
          error: error instanceof Error ? error.message : 'The model could not be resolved.',
        });
      }
    }

    if (firstAssistantId !== null) setActiveLeaf(thread.id, req.ownerId, firstAssistantId);

    res.json({ userMessageId: userMessage.id, results });
  } catch (error) {
    next(error);
  }
});

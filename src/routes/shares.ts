/**
 * Share links for conversations, selected messages, projects, canvas documents
 * and generated images (Section 16).
 *
 *   POST   /api/shares                     create (auth)
 *   GET    /api/shares                     the caller's active links (auth)
 *   DELETE /api/shares/:token              revoke immediately (auth, owner)
 *   POST   /api/shares/:token/verify       check a password
 *   GET    /api/shares/:token              the public read-only payload
 *
 * The token alone decides access; a password-protected share additionally needs
 * its password. Expiry and revocation are enforced in the lookup, so a dead
 * link answers 404 exactly like a nonexistent one. When `redact_pii` is set,
 * emails, phone numbers, API keys, bearer tokens and IP addresses are masked
 * before anything leaves the server.
 */

import { Router } from 'express';
import type { Request } from 'express';
import { hashPassword, verifyPassword } from '../auth/password.ts';
import {
  createConversationShare,
  getConversationByIdOnly,
  getConversationShareByToken,
  listSharesByUser,
  recordShareView,
  revokeShareForUser,
  type ConversationShareRow,
} from '../db/repositories/conversations.ts';
import { getThread, listThreadMessages, pathToLeaf } from '../db/repositories/threads.ts';
import {
  getCanvasDocument,
  getProjectById,
  type CanvasDocumentRow,
} from '../db/repositories/productivity.ts';
import {
  getImageById,
  getOwnedImage,
  type GeneratedImageRecord,
} from '../db/repositories/images.ts';
import {
  listProjectConversations,
  listProjectFilesDetailed,
} from '../db/repositories/collaboration.ts';
import { requireProjectAccess } from '../services/projects/access.ts';
import { readBlob } from '../services/files/blob-store.ts';
import { toDataUrl } from '../services/images/store.ts';
import { HttpError, badRequest, notFound } from '../middleware/errors.ts';
import { rateLimit } from '../middleware/rate-limit.ts';
import { createShareToken, isShareToken, redactPii } from '../services/share.ts';

export const sharesRouter = Router();

const SHARE_TYPES = ['conversation', 'messages', 'project', 'document', 'image'] as const;
type ShareType = (typeof SHARE_TYPES)[number];

// A share link is public, so guessing tokens is rate limited by IP.
const readLimiter = rateLimit({
  windowMs: 60_000,
  max: 60,
  code: 'rate_limited',
  message: 'Too many requests. Please try again shortly.',
});

function requireUser(req: Request): string {
  const userId = req.userId;
  if (!userId) throw new HttpError(401, 'Sign in required', { code: 'auth_required' });
  return userId;
}

function bodyOf(req: Request): Record<string, unknown> {
  const body = req.body;
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return {};
  return body as Record<string, unknown>;
}

function suppliedPassword(headers: Record<string, unknown>, query: unknown): string {
  if (typeof query === 'string') return query;
  const header = headers['x-share-password'];
  if (typeof header === 'string') return header;
  if (Array.isArray(header) && typeof header[0] === 'string') return header[0];
  return '';
}

function redact(value: string, enabled: boolean): string {
  return enabled ? redactPii(value) : value;
}

function parseShareType(value: unknown): ShareType {
  if (value === undefined || value === null || value === '') return 'conversation';
  if (typeof value !== 'string' || !(SHARE_TYPES as readonly string[]).includes(value)) {
    throw badRequest(`"type" must be one of ${SHARE_TYPES.join(', ')}`);
  }
  return value as ShareType;
}

function optionalString(body: Record<string, unknown>, key: string, max = 500): string | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw badRequest(`"${key}" must be a string when provided`);
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  if (trimmed.length > max) throw badRequest(`"${key}" must be at most ${max} characters`);
  return trimmed;
}

/** The active link as the owner's list shows it. */
function publicShareRow(share: ConversationShareRow) {
  return {
    token: share.share_token,
    type: share.share_type,
    title: share.title ?? null,
    conversation_id: share.conversation_id,
    target_id: share.target_id ?? null,
    visibility: share.visibility,
    redact_pii: share.redact_pii === 1,
    expires_at: share.expires_at ?? null,
    created_at: share.created_at,
    view_count: share.view_count,
    last_viewed_at: share.last_viewed_at ?? null,
    url: `/share/${share.share_token}`,
  };
}

// ---------------------------------------------------------------------------
// Create / list / revoke (authenticated)
// ---------------------------------------------------------------------------

sharesRouter.post('/', readLimiter, async (req, res, next) => {
  try {
    const userId = requireUser(req);
    const body = bodyOf(req);
    let type = parseShareType(body['type']);

    const visibility = body['visibility'] ?? 'public';
    if (visibility !== 'public' && visibility !== 'password_protected') {
      throw badRequest('"visibility" must be public or password_protected');
    }
    const password = optionalString(body, 'password', 200);
    if (visibility === 'password_protected' && password === undefined) {
      throw badRequest('A password is required for a password-protected share');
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
    const title = optionalString(body, 'title', 200);
    const passphrase = password !== undefined ? await hashPassword(password) : undefined;

    let conversationId: string | undefined;
    let messageIds: string[] = [];
    let targetId: string | undefined;
    let resolvedTitle = title;

    if (type === 'conversation' || type === 'messages') {
      const id = optionalString(body, 'conversationId', 64);
      if (id === undefined) throw badRequest('"conversationId" is required');
      const thread = getThread(id, userId);
      if (!thread) throw notFound('Conversation not found');
      conversationId = thread.id;
      resolvedTitle = title ?? thread.title;

      if (body['messageIds'] !== undefined) {
        if (!Array.isArray(body['messageIds'])) throw badRequest('"messageIds" must be an array');
        const all = new Set(listThreadMessages(thread.id).map((message) => message.id));
        messageIds = body['messageIds']
          .filter((value): value is string => typeof value === 'string')
          .filter((value) => all.has(value));
        if (messageIds.length === 0) throw badRequest('None of those messages belong to this conversation');
        if (messageIds.length > 100) throw badRequest('At most 100 messages can be shared at once');
      }
      if (type === 'messages' && messageIds.length === 0) {
        throw badRequest('"messageIds" is required when sharing selected messages');
      }
      if (messageIds.length > 0 && type === 'conversation') {
        // A conversation share with an explicit selection is a messages share.
        type = 'messages';
      }
    } else if (type === 'project') {
      targetId = optionalString(body, 'projectId', 64) ?? optionalString(body, 'targetId', 64);
      if (targetId === undefined) throw badRequest('"projectId" is required');
      const access = requireProjectAccess(targetId, userId);
      if (access.role === 'read_only') {
        throw new HttpError(403, 'Your role on this project is read-only.', { code: 'project_read_only' });
      }
      resolvedTitle = title ?? access.project.name;
    } else if (type === 'document') {
      targetId = optionalString(body, 'documentId', 64) ?? optionalString(body, 'targetId', 64);
      if (targetId === undefined) throw badRequest('"documentId" is required');
      const document = getCanvasDocument(targetId, userId);
      if (!document) throw notFound('Document not found');
      resolvedTitle = title ?? document.title;
    } else {
      targetId = optionalString(body, 'imageId', 64) ?? optionalString(body, 'targetId', 64);
      if (targetId === undefined) throw badRequest('"imageId" is required');
      const image = getOwnedImage(targetId, userId);
      if (!image) throw notFound('Image not found');
      resolvedTitle = title ?? image.prompt.slice(0, 120);
    }

    const share = createConversationShare({
      ...(conversationId !== undefined ? { conversationId } : {}),
      ...(messageIds.length > 0 ? { messageIds } : {}),
      shareType: type,
      ...(targetId !== undefined ? { targetId } : {}),
      ...(resolvedTitle !== undefined ? { title: resolvedTitle } : {}),
      shareToken: createShareToken(),
      visibility,
      ...(passphrase !== undefined ? { passwordHash: passphrase } : {}),
      redactPii,
      ...(expiresAt !== undefined ? { expiresAt } : {}),
    });

    res.status(201).json({ share: publicShareRow(share), url: `/share/${share.share_token}` });
  } catch (error) {
    next(error);
  }
});

sharesRouter.get('/', readLimiter, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const shares = listSharesByUser(userId).map(publicShareRow);
    res.json({ shares, total: shares.length });
  } catch (error) {
    next(error);
  }
});

sharesRouter.delete('/:token', readLimiter, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const token = req.params['token'] as string;
    if (!isShareToken(token)) throw notFound('Share not found');
    if (!revokeShareForUser(token, userId)) throw notFound('Share not found');
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

sharesRouter.post('/:token/verify', readLimiter, async (req, res, next) => {
  try {
    const token = req.params['token'] as string;
    if (!isShareToken(token)) throw notFound('Share not found');
    const share = getConversationShareByToken(token);
    if (!share) throw notFound('Share not found');
    if (share.visibility !== 'password_protected') {
      res.json({ ok: true, protected: false });
      return;
    }
    const password = optionalString(bodyOf(req), 'password', 200) ?? '';
    const valid =
      password !== '' && share.password_hash !== undefined && (await verifyPassword(password, share.password_hash));
    if (!valid) {
      res.status(401).json({
        error: { message: 'Incorrect password.', status: 401, code: 'share_password_invalid' },
      });
      return;
    }
    res.json({ ok: true, protected: true });
  } catch (error) {
    next(error);
  }
});

// ---------------------------------------------------------------------------
// Public read
// ---------------------------------------------------------------------------

function documentPayload(document: CanvasDocumentRow, redactEnabled: boolean) {
  return {
    id: document.id,
    title: redact(document.title, redactEnabled),
    mode: document.mode,
    language: document.language ?? null,
    content: redact(document.content, redactEnabled),
    created_at: document.created_at,
    updated_at: document.updated_at,
  };
}

function imagePayload(image: GeneratedImageRecord, redactEnabled: boolean) {
  const mime = image.format === 'jpg' || image.format === 'jpeg' ? 'image/jpeg' : `image/${image.format}`;
  const bytes = readBlob(image.storage_key);
  return {
    id: image.id,
    prompt: redact(image.prompt, redactEnabled),
    model_identifier: image.model_identifier,
    aspect_ratio: image.aspect_ratio,
    resolution: image.resolution,
    format: image.format,
    created_at: image.created_at,
    data_url: bytes === null ? null : toDataUrl(bytes, mime),
  };
}

sharesRouter.get('/:token', readLimiter, async (req, res, next) => {
  try {
    const token = req.params['token'] ?? '';
    if (!isShareToken(token)) throw notFound('Share not found');

    const share = getConversationShareByToken(token);
    if (!share) throw notFound('Share not found');

    if (share.visibility === 'password_protected') {
      const password = suppliedPassword(req.headers, req.query['password']);
      const valid =
        password !== '' &&
        share.password_hash !== undefined &&
        (await verifyPassword(password, share.password_hash));

      if (!valid) {
        res.status(401).json({
          error: {
            message: 'This conversation is password protected.',
            status: 401,
            code: 'share_password_required',
          },
        });
        return;
      }
    }

    const redactEnabled = share.redact_pii === 1;
    const meta = {
      token: share.share_token,
      type: share.share_type,
      visibility: share.visibility,
      redact_pii: redactEnabled,
      expires_at: share.expires_at ?? null,
      created_at: share.created_at,
      title: share.title !== undefined && share.title !== null ? redact(share.title, redactEnabled) : null,
    };
    res.setHeader('Cache-Control', 'private, no-store');

    if (share.share_type === 'project') {
      const project = share.target_id !== undefined ? getProjectById(share.target_id) : undefined;
      if (!project) throw notFound('Share not found');
      recordShareView(token);
      const chats = listProjectConversations(project.id).map((chat) => ({
        id: chat.id,
        title: redact(chat.title, redactEnabled),
        updated_at: chat.updated_at,
      }));
      const files = listProjectFilesDetailed(project.id, project.owner_id).map((file) => ({
        name: redact(file.original_filename, redactEnabled),
        mime_type: file.mime_type,
        size_bytes: file.size_bytes,
      }));
      res.json({
        share: meta,
        project: {
          name: redact(project.name, redactEnabled),
          description: project.description === null || project.description === undefined
            ? null
            : redact(project.description, redactEnabled),
          icon: project.icon ?? null,
          color: project.color ?? null,
          created_at: project.created_at,
        },
        chats,
        files,
      });
      return;
    }

    if (share.share_type === 'document') {
      const document = share.target_id !== undefined ? getCanvasDocument(share.target_id) : undefined;
      if (!document) throw notFound('Share not found');
      recordShareView(token);
      res.json({ share: meta, document: documentPayload(document, redactEnabled) });
      return;
    }

    if (share.share_type === 'image') {
      const image = share.target_id !== undefined ? getImageById(share.target_id) : undefined;
      if (!image) throw notFound('Share not found');
      recordShareView(token);
      res.json({ share: meta, image: imagePayload(image, redactEnabled) });
      return;
    }

    // conversation / messages
    if (share.conversation_id === null) throw notFound('Share not found');
    const conversation = getConversationByIdOnly(share.conversation_id);
    if (!conversation) throw notFound('Share not found');

    const allMessages = listThreadMessages(conversation.id);
    const selectedIds = (() => {
      try {
        const parsed: unknown = JSON.parse(share.message_ids || '[]');
        return Array.isArray(parsed) ? parsed.filter((value): value is string => typeof value === 'string') : [];
      } catch {
        return [];
      }
    })();

    const selected = selectedIds.length > 0
      ? allMessages.filter((message) => selectedIds.includes(message.id))
      : share.message_id !== undefined && share.message_id !== null
        ? allMessages.filter((message) => message.id === share.message_id)
        : pathToLeaf(allMessages, conversation.active_leaf_message_id ?? null);

    const messages = selected.map((message) => ({
      id: message.id,
      role: message.role,
      content: redact(message.content, redactEnabled),
      model_identifier: message.model_identifier,
      created_at: message.created_at,
    }));

    recordShareView(token);
    res.json({
      share: meta,
      conversation: {
        title: redact(conversation.title, redactEnabled),
        created_at: conversation.created_at,
        updated_at: conversation.updated_at,
      },
      messages,
    });
  } catch (error) {
    next(error);
  }
});

/**
 * Public share links.
 *
 * A share is readable by anyone holding the token, so nothing here trusts the
 * caller's identity: the token alone decides access, and a password-protected
 * share additionally needs its password. Expiry and revocation are enforced in
 * the lookup, so a dead link answers 404 like a nonexistent one.
 *
 * When `redact_pii` is set, the obvious identifiers are masked before the
 * transcript leaves the server.
 */

import { Router } from 'express';
import { verifyPassword } from '../auth/password.ts';
import {
  getConversationByIdOnly,
  getConversationShareByToken,
} from '../db/repositories/conversations.ts';
import { listThreadMessages, pathToLeaf } from '../db/repositories/threads.ts';
import { notFound } from '../middleware/errors.ts';
import { rateLimit } from '../middleware/rate-limit.ts';
import { isShareToken, redactPii } from '../services/share.ts';

export const sharesRouter = Router();

// A share link is public, so guessing tokens is rate limited by IP.
const readLimiter = rateLimit({
  windowMs: 60_000,
  max: 60,
  code: 'rate_limited',
  message: 'Too many requests. Please try again shortly.',
});

function suppliedPassword(headers: Record<string, unknown>, query: unknown): string {
  if (typeof query === 'string') return query;
  const header = headers['x-share-password'];
  if (typeof header === 'string') return header;
  if (Array.isArray(header) && typeof header[0] === 'string') return header[0];
  return '';
}

sharesRouter.get('/:token', readLimiter, async (req, res, next) => {
  try {
    const token = req.params['token'] ?? '';
    if (!isShareToken(token)) throw notFound('Share not found');

    const share = getConversationShareByToken(token);
    if (!share) throw notFound('Share not found');

    const conversation = getConversationByIdOnly(share.conversation_id);
    if (!conversation) throw notFound('Share not found');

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

    const allMessages = listThreadMessages(conversation.id);
    const selected =
      share.message_id !== undefined && share.message_id !== null
        ? allMessages.filter((message) => message.id === share.message_id)
        : pathToLeaf(allMessages, conversation.active_leaf_message_id ?? null);

    const redact = share.redact_pii === 1;
    const messages = selected.map((message) => ({
      id: message.id,
      role: message.role,
      content: redact ? redactPii(message.content) : message.content,
      model_identifier: message.model_identifier,
      created_at: message.created_at,
    }));

    res.setHeader('Cache-Control', 'private, no-store');
    res.json({
      share: {
        token: share.share_token,
        visibility: share.visibility,
        message_id: share.message_id ?? null,
        redact_pii: redact,
        expires_at: share.expires_at ?? null,
        created_at: share.created_at,
      },
      conversation: {
        title: redact ? redactPii(conversation.title) : conversation.title,
        created_at: conversation.created_at,
        updated_at: conversation.updated_at,
      },
      messages,
    });
  } catch (error) {
    next(error);
  }
});

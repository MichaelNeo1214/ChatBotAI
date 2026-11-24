/**
 * Persistent Memory System (Section 8).
 *
 * CRUD for user_memories with category filtering, keyword search, expiration
 * filtering, conflict detection for auto-detected candidates, and strict
 * user_id ownership isolation. Deleting a conversation or clearing chat
 * history never touches user_memories; clearing memories never touches
 * conversations. Temporary Chat isolation is enforced by the caller passing
 * `allowTemporary = false` (the default).
 */

import { Router } from 'express';
import type { Request } from 'express';
import {
  createUserMemory,
  deleteUserMemory,
  clearAllUserMemories,
  findConflictingMemories,
  getUserMemory,
  listUserMemories,
  purgeExpiredMemories,
  updateUserMemory,
} from '../db/repositories/productivity.ts';
import { badRequest, notFound } from '../middleware/errors.ts';
import { rateLimit } from '../middleware/rate-limit.ts';

export const memoriesRouter = Router();

const MEMORY_LIMITER = rateLimit({
  windowMs: 60_000,
  max: 60,
  code: 'rate_limited',
  message: 'Too many memory requests. Please try again shortly.',
});

/** Valid category values. */
const CATEGORIES: readonly string[] = [
  'preferences',
  'projects',
  'learning',
  'work',
  'instructions',
  'general',
];

type UserMemoryCategory =
  | 'preferences'
  | 'projects'
  | 'learning'
  | 'work'
  | 'instructions'
  | 'general';

function queryString(req: Request, key: string): string | undefined {
  const value = req.query[key];
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  return undefined;
}

/** GET /api/memories — list with optional category, status, and search filters. */
memoriesRouter.get('/', MEMORY_LIMITER, (req, res, next) => {
  try {
    const userId = req.userId;
    if (!userId) {
      res.status(401).json({ error: { message: 'Sign in required', status: 401 } });
      return;
    }
    const category = queryString(req, 'category');
    const approvalStatus = queryString(req, 'approvalStatus') ?? 'approved';
    const search = queryString(req, 'search');
    const includeExpired = queryString(req, 'includeExpired');

    const result = listUserMemories({
      userId,
      category: (category ?? undefined) as
        | 'preferences'
        | 'projects'
        | 'learning'
        | 'work'
        | 'instructions'
        | 'general'
        | undefined,
      approvalStatus: approvalStatus as 'approved' | 'pending',
      search,
    });
    const rows = includeExpired === 'true'
      ? result
      : result.filter((r) => r.expires_at === undefined || r.expires_at === '' || r.expires_at > new Date().toISOString());
    res.json({ memories: rows, total: rows.length });
  } catch (error) {
    next(error);
  }
});

/** POST /api/memories — create a memory (manual or auto-detected candidate). */
memoriesRouter.post('/', MEMORY_LIMITER, async (req, res, next) => {
  try {
    const userId = req.userId;
    if (!userId) {
      res.status(401).json({ error: { message: 'Sign in required', status: 401 } });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const { category, content, sourceConversationId, approvalStatus, expiresAt } = body;

    if (typeof content !== 'string' || content.trim() === '') {
      throw badRequest('"content" is required and must be a non-empty string');
    }
    if (category !== undefined && !CATEGORIES.includes(category as string)) {
      throw badRequest(`"category" must be one of ${CATEGORIES.join(', ')}`);
    }
    if (approvalStatus !== undefined && !['approved', 'pending'].includes(approvalStatus as string)) {
      throw badRequest('"approvalStatus" must be "approved" or "pending"');
    }

    // Conflict detection: surface conflicting active memories so the caller can
    // keep existing, overwrite, or keep both.
    const conflicts = findConflictingMemories(userId, (category ?? 'general') as UserMemoryCategory, content.trim());

    const memory = createUserMemory({
      userId,
      category: (category ?? 'general') as UserMemoryCategory,
      content: content.trim(),
      sourceConversationId: typeof sourceConversationId === 'string' ? sourceConversationId : undefined,
      approvalStatus: (approvalStatus ?? 'pending') as 'approved' | 'pending',
      expiresAt: typeof expiresAt === 'string' ? expiresAt : undefined,
    });

    res.status(201).json({ memory, conflicts });
  } catch (error) {
    next(error);
  }
});

/** PATCH /api/memories/:id — edit a memory. */
memoriesRouter.patch('/:id', MEMORY_LIMITER, (req, res, next) => {
  try {
    const userId = req.userId;
    if (!userId) {
      res.status(401).json({ error: { message: 'Sign in required', status: 401 } });
      return;
    }
    const memoryId = req.params['id'] as string | undefined;
    if (!memoryId) throw notFound('Memory not found');

    const body = (req.body ?? {}) as Record<string, unknown>;
    const { category, content, approval_status, expiresAt } = body;

    const existing = getUserMemory(memoryId);
    if (!existing || existing.user_id !== userId) throw notFound('Memory not found');

    const fields: Record<string, unknown> = {};
    if (category !== undefined) fields.category = category;
    if (content !== undefined) fields.content = content;
    if (approval_status !== undefined) fields.approval_status = approval_status;
    if (expiresAt !== undefined) fields.expires_at = expiresAt;

    const ok = updateUserMemory(memoryId, userId, fields);
    if (!ok) throw notFound('Memory not found');

    const updated = getUserMemory(memoryId)!;
    res.json({ memory: updated });
  } catch (error) {
    next(error);
  }
});

/** DELETE /api/memories/:id — delete a single memory. */
memoriesRouter.delete('/:id', MEMORY_LIMITER, (req, res, next) => {
  try {
    const userId = req.userId;
    if (!userId) {
      res.status(401).json({ error: { message: 'Sign in required', status: 401 } });
      return;
    }
    const memoryId = req.params['id'] as string | undefined;
    if (!memoryId) throw notFound('Memory not found');

    const existing = getUserMemory(memoryId);
    if (!existing || existing.user_id !== userId) throw notFound('Memory not found');
    const ok = deleteUserMemory(memoryId, userId);
    if (!ok) throw notFound('Memory not found');
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

/** DELETE /api/memories — clear all memories for the signed-in user. */
memoriesRouter.delete('/', MEMORY_LIMITER, (req, res, next) => {
  try {
    const userId = req.userId;
    if (!userId) {
      res.status(401).json({ error: { message: 'Sign in required', status: 401 } });
      return;
    }
    const count = clearAllUserMemories(userId);
    res.json({ cleared: count });
  } catch (error) {
    next(error);
  }
});

/** POST /api/memories/purge-expired — admin/maintenance: remove expired memories. */
memoriesRouter.post('/purge-expired', MEMORY_LIMITER, (_req, res) => {
  const count = purgeExpiredMemories();
  res.json({ purged: count });
});

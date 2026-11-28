/**
 * Persistent Memory System (Section 8).
 *
 * CRUD for `user_memories` with category filtering, keyword search, expiry,
 * the pending-approval workflow, conflict detection with both versions and an
 * explicit keep/replace/merge resolution, and strict user_id isolation.
 *
 * Separation from chat history is structural, not a convention: memories live
 * in their own table keyed by user, and `source_conversation_id` is
 * `ON DELETE SET NULL`. Deleting a conversation, or clearing the whole history,
 * therefore never deletes a memory; clearing memories never touches a chat.
 * Temporary Chat isolation lives in `services/memory/context.ts` and is applied
 * by the chat route before any read or write.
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
  type UserMemoryRow,
} from '../db/repositories/productivity.ts';
import { getUserSettings } from '../db/repositories/users.ts';
import { HttpError, badRequest, notFound } from '../middleware/errors.ts';
import { rateLimit } from '../middleware/rate-limit.ts';
import { isExpired, memoryGate, recordCandidates } from '../services/memory/context.ts';
import { extractMemoryCandidates, similarity } from '../services/memory/extract.ts';

export const memoriesRouter = Router();

const MEMORY_LIMITER = rateLimit({
  windowMs: 60_000,
  max: 60,
  code: 'rate_limited',
  message: 'Too many memory requests. Please try again shortly.',
});

const CATEGORIES: readonly UserMemoryRow['category'][] = [
  'preferences',
  'projects',
  'learning',
  'work',
  'instructions',
  'general',
];

/** Similarity at or above this is treated as a conflict, not a variant. */
const CONFLICT_THRESHOLD = 0.5;

function queryString(req: Request, key: string): string | undefined {
  const value = req.query[key];
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  return undefined;
}

function requireUser(req: Request): string {
  const userId = req.userId;
  if (!userId) throw new HttpError(401, 'Sign in required', { code: 'auth_required' });
  return userId;
}

/** A memory's public shape: the row plus derived flags the UI renders. */
function publicMemory(memory: UserMemoryRow, now = new Date()) {
  return {
    ...memory,
    project_id: memory.project_id ?? null,
    source_conversation_id: memory.source_conversation_id ?? null,
    expires_at: memory.expires_at ?? null,
    expired: isExpired(memory, now),
  };
}

/** Every pair of approved memories that say conflicting things. */
function conflictPairs(userId: string) {
  const approved = listUserMemories({ userId, approvalStatus: 'approved' }).filter(
    (memory) => !isExpired(memory),
  );
  const pairs: Array<{
    memory: ReturnType<typeof publicMemory>;
    conflict: ReturnType<typeof publicMemory>;
    similarity: number;
  }> = [];
  for (let i = 0; i < approved.length; i += 1) {
    for (let j = i + 1; j < approved.length; j += 1) {
      const a = approved[i]!;
      const b = approved[j]!;
      if (a.category !== b.category) continue;
      const score = similarity(a.content, b.content);
      if (score >= CONFLICT_THRESHOLD && score < 0.95) {
        pairs.push({ memory: publicMemory(a), conflict: publicMemory(b), similarity: score });
      }
    }
  }
  return pairs;
}

/** GET /api/memories — list with optional category, status and search filters. */
memoriesRouter.get('/', MEMORY_LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const category = queryString(req, 'category');
    const status = queryString(req, 'approvalStatus') ?? 'approved';
    const search = queryString(req, 'search');
    const includeExpired = queryString(req, 'includeExpired') === 'true';

    if (category !== undefined && !CATEGORIES.includes(category as UserMemoryRow['category'])) {
      throw badRequest(`"category" must be one of ${CATEGORIES.join(', ')}`);
    }
    if (status !== 'approved' && status !== 'pending' && status !== 'all') {
      throw badRequest('"approvalStatus" must be "approved", "pending" or "all"');
    }

    const rows = listUserMemories({
      userId,
      ...(category !== undefined ? { category: category as UserMemoryRow['category'] } : {}),
      ...(status !== 'all' ? { approvalStatus: status as 'approved' | 'pending' } : {}),
      ...(search !== undefined && search !== '' ? { search } : {}),
    }).filter((row) => includeExpired || !isExpired(row));

    const memories = rows.map((row) => publicMemory(row));
    res.json({
      memories,
      total: memories.length,
      pending: memories.filter((memory) => memory.approval_status === 'pending').length,
    });
  } catch (error) {
    next(error);
  }
});

/** GET /api/memories/conflicts — approved memories that contradict each other. */
memoriesRouter.get('/conflicts', MEMORY_LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    res.json({ conflicts: conflictPairs(userId) });
  } catch (error) {
    next(error);
  }
});

/** POST /api/memories — create one memory, manually or as a candidate. */
memoriesRouter.post('/', MEMORY_LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const { category, content, sourceConversationId, approvalStatus, expiresAt } = body;

    if (typeof content !== 'string' || content.trim() === '') {
      throw badRequest('"content" is required and must be a non-empty string');
    }
    if (content.trim().length > 500) {
      throw badRequest('"content" must be at most 500 characters');
    }
    if (category !== undefined && !CATEGORIES.includes(category as UserMemoryRow['category'])) {
      throw badRequest(`"category" must be one of ${CATEGORIES.join(', ')}`);
    }
    if (approvalStatus !== undefined && !['approved', 'pending'].includes(approvalStatus as string)) {
      throw badRequest('"approvalStatus" must be "approved" or "pending"');
    }
    if (expiresAt !== undefined && expiresAt !== null && typeof expiresAt !== 'string') {
      throw badRequest('"expiresAt" must be an ISO date string or null');
    }

    const chosenCategory = (category ?? 'general') as UserMemoryRow['category'];
    const text = content.trim();

    // Conflicts are reported for the caller to resolve; the memory itself is
    // still created so nothing the user typed is silently dropped.
    const conflicts = findConflictingMemories(userId, chosenCategory, text).map((memory) =>
      publicMemory(memory),
    );

    const memory = createUserMemory({
      userId,
      category: chosenCategory,
      content: text,
      ...(typeof sourceConversationId === 'string'
        ? { sourceConversationId }
        : {}),
      approvalStatus: (approvalStatus ?? 'pending') as 'approved' | 'pending',
      ...(typeof expiresAt === 'string' ? { expiresAt } : {}),
    });

    res.status(201).json({ memory: publicMemory(memory), conflicts });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/memories/extract — auto-detect facts in a user turn.
 *
 * Reserved for the chat pipeline and for clients that want the same detector
 * without a chat turn. The gate is the same one the chat route applies, so a
 * Temporary Chat or a memory-disabled account cannot create candidates.
 */
memoriesRouter.post('/extract', MEMORY_LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const text = typeof body.text === 'string' ? body.text : '';
    if (text.trim() === '') throw badRequest('"text" is required');

    const settings = getUserSettings(userId);
    const gate = memoryGate({
      userId,
      ...(settings !== undefined ? { settings } : {}),
      allowTemporaryMemory: body.allowTemporaryMemory === true,
      ...(typeof body.conversationMemoryEnabled === 'boolean'
        ? { conversationMemoryEnabled: body.conversationMemoryEnabled ? 1 : 0 }
        : {}),
      ...(body.isTemporary === true ? { isTemporary: true } : {}),
    });

    if (!gate.allowed) {
      res.json({ created: [], candidates: [], reason: gate.reason });
      return;
    }

    const candidates = extractMemoryCandidates(text);
    const created = recordCandidates({
      userId,
      text,
      ...(typeof body.conversationId === 'string'
        ? { conversationId: body.conversationId }
        : {}),
    });
    res.status(201).json({
      created: created.map((memory) => publicMemory(memory)),
      candidates,
      reason: gate.reason,
    });
  } catch (error) {
    next(error);
  }
});

/** POST /api/memories/purge-expired — delete expired rows for this account. */
memoriesRouter.post('/purge-expired', MEMORY_LIMITER, (req, res, next) => {
  try {
    requireUser(req);
    res.json({ purged: purgeExpiredMemories() });
  } catch (error) {
    next(error);
  }
});

/** GET /api/memories/:id — one memory. */
memoriesRouter.get('/:id', MEMORY_LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const memoryId = req.params['id'] as string | undefined;
    if (!memoryId) throw notFound('Memory not found');
    const memory = getUserMemory(memoryId);
    if (!memory || memory.user_id !== userId) throw notFound('Memory not found');
    res.json({ memory: publicMemory(memory) });
  } catch (error) {
    next(error);
  }
});

/** PATCH /api/memories/:id — edit a memory. */
memoriesRouter.patch('/:id', MEMORY_LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const memoryId = req.params['id'] as string | undefined;
    if (!memoryId) throw notFound('Memory not found');

    const body = (req.body ?? {}) as Record<string, unknown>;
    const { category, content, approvalStatus, approval_status, expiresAt } = body;

    const existing = getUserMemory(memoryId);
    if (!existing || existing.user_id !== userId) throw notFound('Memory not found');

    if (category !== undefined && !CATEGORIES.includes(category as UserMemoryRow['category'])) {
      throw badRequest(`"category" must be one of ${CATEGORIES.join(', ')}`);
    }
    if (content !== undefined && (typeof content !== 'string' || content.trim() === '')) {
      throw badRequest('"content" must be a non-empty string');
    }

    const fields: Record<string, unknown> = {};
    if (category !== undefined) fields.category = category;
    if (content !== undefined) fields.content = (content as string).trim();
    const status = approvalStatus ?? approval_status;
    if (status !== undefined) {
      if (status !== 'approved' && status !== 'pending') {
        throw badRequest('"approvalStatus" must be "approved" or "pending"');
      }
      fields.approval_status = status;
    }
    // An explicit null clears the expiry (SQLite stores it as NULL).
    if (expiresAt !== undefined) fields.expires_at = expiresAt === null ? null : String(expiresAt);

    if (Object.keys(fields).length === 0) throw badRequest('No recognized memory fields provided');

    if (!updateUserMemory(memoryId, userId, fields)) throw notFound('Memory not found');
    const updated = getUserMemory(memoryId)!;
    const conflicts =
      updated.approval_status === 'approved'
        ? findConflictingMemories(userId, updated.category, updated.content, updated.id).map((m) =>
            publicMemory(m),
          )
        : [];
    res.json({ memory: publicMemory(updated), conflicts });
  } catch (error) {
    next(error);
  }
});

/** POST /api/memories/:id/approve — accept a pending candidate. */
memoriesRouter.post('/:id/approve', MEMORY_LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const memoryId = req.params['id'] as string | undefined;
    if (!memoryId) throw notFound('Memory not found');

    const existing = getUserMemory(memoryId);
    if (!existing || existing.user_id !== userId) throw notFound('Memory not found');
    if (!updateUserMemory(memoryId, userId, { approval_status: 'approved' })) {
      throw notFound('Memory not found');
    }

    const memory = getUserMemory(memoryId)!;
    const conflicts = findConflictingMemories(userId, memory.category, memory.content, memory.id).map(
      (row) => publicMemory(row),
    );
    res.json({ memory: publicMemory(memory), conflicts });
  } catch (error) {
    next(error);
  }
});

/** POST /api/memories/:id/reject — discard a candidate (deletes the row). */
memoriesRouter.post('/:id/reject', MEMORY_LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const memoryId = req.params['id'] as string | undefined;
    if (!memoryId) throw notFound('Memory not found');

    const existing = getUserMemory(memoryId);
    if (!existing || existing.user_id !== userId) throw notFound('Memory not found');
    if (!deleteUserMemory(memoryId, userId)) throw notFound('Memory not found');
    res.json({ rejected: true, id: memoryId });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/memories/:id/resolve — settle a conflict.
 *
 * Body: { strategy: 'keep_existing' | 'replace' | 'merge', conflictId, content? }
 * Both versions are sent by `GET /conflicts` (and by create/approve), so the
 * user always has the pair in front of them when choosing.
 */
memoriesRouter.post('/:id/resolve', MEMORY_LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const memoryId = req.params['id'] as string | undefined;
    if (!memoryId) throw notFound('Memory not found');

    const body = (req.body ?? {}) as Record<string, unknown>;
    const strategy = body.strategy;
    const conflictId = typeof body.conflictId === 'string' ? body.conflictId : '';
    if (!['keep_existing', 'replace', 'merge'].includes(String(strategy))) {
      throw badRequest('"strategy" must be "keep_existing", "replace" or "merge"');
    }
    if (conflictId === '' || conflictId === memoryId) {
      throw badRequest('"conflictId" must name the other memory in the conflict');
    }

    const candidate = getUserMemory(memoryId);
    const conflict = getUserMemory(conflictId);
    if (!candidate || candidate.user_id !== userId) throw notFound('Memory not found');
    if (!conflict || conflict.user_id !== userId) throw notFound('Conflicting memory not found');

    if (strategy === 'keep_existing') {
      // The newer candidate loses; the existing memory is untouched.
      deleteUserMemory(candidate.id, userId);
      res.json({ kept: publicMemory(conflict), removed: candidate.id });
      return;
    }

    if (strategy === 'replace') {
      updateUserMemory(candidate.id, userId, { approval_status: 'approved' });
      deleteUserMemory(conflict.id, userId);
      res.json({ kept: publicMemory(getUserMemory(candidate.id)!), removed: conflict.id });
      return;
    }

    // merge: combine both statements under the candidate, then drop the old row.
    const merged =
      typeof body.content === 'string' && body.content.trim() !== ''
        ? body.content.trim()
        : `${conflict.content} ${candidate.content}`.replace(/\s+/g, ' ').trim();
    updateUserMemory(candidate.id, userId, { content: merged.slice(0, 500), approval_status: 'approved' });
    deleteUserMemory(conflict.id, userId);
    res.json({ kept: publicMemory(getUserMemory(candidate.id)!), removed: conflict.id, merged: true });
  } catch (error) {
    next(error);
  }
});

/** DELETE /api/memories/:id — delete a single memory. */
memoriesRouter.delete('/:id', MEMORY_LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const memoryId = req.params['id'] as string | undefined;
    if (!memoryId) throw notFound('Memory not found');

    const existing = getUserMemory(memoryId);
    if (!existing || existing.user_id !== userId) throw notFound('Memory not found');
    if (!deleteUserMemory(memoryId, userId)) throw notFound('Memory not found');
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

/** DELETE /api/memories — clear every memory for the signed-in user. */
memoriesRouter.delete('/', MEMORY_LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    res.json({ cleared: clearAllUserMemories(userId) });
  } catch (error) {
    next(error);
  }
});

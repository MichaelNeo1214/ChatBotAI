/**
 * Activity Center (Section 19.2).
 *
 *   GET    /api/activity        list (?type=&status=&limit=&offset=)
 *   GET    /api/activity/:id    one event
 *   DELETE /api/activity        clear this account's feed
 *
 * Activity is a record of asynchronous work the platform did on the account's
 * behalf — generations, indexing, scheduled runs. It is read-only apart from
 * clearing it: events are written by the features that produce them, never by
 * the browser.
 */

import { Router } from 'express';
import type { Request } from 'express';
import {
  ACTIVITY_TYPES,
  clearActivityEvents,
  getActivityEvent,
  listActivityEvents,
  type ActivityStatus,
} from '../db/repositories/activity.ts';
import { HttpError, badRequest, notFound } from '../middleware/errors.ts';
import { rateLimit } from '../middleware/rate-limit.ts';

export const activityRouter = Router();

const LIMITER = rateLimit({
  windowMs: 60_000,
  max: 180,
  code: 'rate_limited',
  message: 'Too many activity requests. Please wait a moment.',
});

const STATUSES: readonly ActivityStatus[] = ['pending', 'processing', 'completed', 'failed'];

function requireUser(req: Request): string {
  const userId = req.userId;
  if (!userId) throw new HttpError(401, 'Sign in required', { code: 'auth_required' });
  return userId;
}

function queryString(req: Request, key: string): string | undefined {
  const value = req.query[key];
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  return undefined;
}

function pageSize(req: Request): number {
  const raw = queryString(req, 'limit');
  if (raw === undefined) return 50;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > 200) {
    throw badRequest('"limit" must be an integer between 1 and 200');
  }
  return parsed;
}

function offsetOf(req: Request): number {
  const raw = queryString(req, 'offset');
  if (raw === undefined) return 0;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < 0) throw badRequest('"offset" must be zero or more');
  return parsed;
}

function publicEvent(row: ReturnType<typeof listActivityEvents>[number]) {
  let metadata: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(row.metadata);
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      metadata = parsed as Record<string, unknown>;
    }
  } catch {
    // A malformed metadata cell is reported as empty rather than failing the list.
  }
  return { ...row, metadata, action_url: row.action_url ?? null };
}

activityRouter.get('/', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const type = queryString(req, 'type');
    if (type !== undefined && !(ACTIVITY_TYPES as readonly string[]).includes(type)) {
      throw badRequest(`"type" must be one of ${ACTIVITY_TYPES.join(', ')}`);
    }
    const status = queryString(req, 'status');
    if (status !== undefined && !STATUSES.includes(status as ActivityStatus)) {
      throw badRequest(`"status" must be one of ${STATUSES.join(', ')}`);
    }
    const events = listActivityEvents({
      userId,
      ...(type !== undefined ? { type } : {}),
      ...(status !== undefined ? { status: status as ActivityStatus } : {}),
      limit: pageSize(req),
      offset: offsetOf(req),
    }).map(publicEvent);
    res.json({
      events,
      total: events.length,
      counts: {
        pending: events.filter((event) => event.status === 'pending').length,
        processing: events.filter((event) => event.status === 'processing').length,
        completed: events.filter((event) => event.status === 'completed').length,
        failed: events.filter((event) => event.status === 'failed').length,
      },
    });
  } catch (error) {
    next(error);
  }
});

activityRouter.get('/:id', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const event = getActivityEvent(req.params['id'] as string, userId);
    if (!event) throw notFound('Activity event not found');
    res.json({ event: publicEvent(event) });
  } catch (error) {
    next(error);
  }
});

activityRouter.delete('/', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const deleted = clearActivityEvents(userId);
    res.json({ deleted });
  } catch (error) {
    next(error);
  }
});

/**
 * Notification Center (Sections 7.3 and 19.1).
 *
 *   GET    /api/notifications                 list (?unreadOnly=&category=&limit=&offset=)
 *   GET    /api/notifications/unread-count    badge number
 *   GET    /api/notifications/preferences     channels, categories, quiet hours
 *   PATCH  /api/notifications/preferences     update preferences
 *   POST   /api/notifications/read-all        mark every notification read
 *   DELETE /api/notifications                 clear the history
 *   GET    /api/notifications/subscriptions   web-push subscriptions
 *   POST   /api/notifications/subscriptions   store a browser subscription
 *   DELETE /api/notifications/subscriptions/:id
 *   POST   /api/notifications/:id/read
 *   DELETE /api/notifications/:id
 *
 * Every query is scoped to the signed-in account. A notification id belonging
 * to another account is a 404, never a 403 that would confirm it exists.
 */

import { Router } from 'express';
import type { Request } from 'express';
import {
  clearAllNotifications,
  countUnreadNotifications,
  deleteNotification,
  listNotificationsByUser,
  markAllNotificationsRead,
  markNotificationRead,
} from '../db/repositories/productivity.ts';
import {
  NOTIFICATION_CATEGORIES,
  deletePushSubscription,
  getNotificationPreferences,
  listPushSubscriptions,
  savePushSubscription,
  updateNotificationPreferences,
} from '../db/repositories/activity.ts';
import { HttpError, badRequest, notFound } from '../middleware/errors.ts';
import { rateLimit } from '../middleware/rate-limit.ts';
import { isValidTimeZone } from '../services/tasks/schedule.ts';
import { pushConfigured, sendPushToUser } from '../services/notifications/push.ts';
import { deliverNotification } from '../services/notifications.ts';

export const notificationsRouter = Router();

const LIMITER = rateLimit({
  windowMs: 60_000,
  max: 180,
  code: 'rate_limited',
  message: 'Too many notification requests. Please wait a moment.',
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

function queryString(req: Request, key: string): string | undefined {
  const value = req.query[key];
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  return undefined;
}

/** A bounded page size: the history is a list, not an export. */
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

function truthyFlag(req: Request, key: string): boolean {
  const value = queryString(req, key);
  return value === '1' || value === 'true' || value === 'yes';
}

function publicNotification(row: ReturnType<typeof listNotificationsByUser>[number]) {
  let channels: string[] = ['in_app'];
  try {
    const parsed: unknown = JSON.parse(row.delivery_channels);
    if (Array.isArray(parsed)) channels = parsed.filter((value) => typeof value === 'string');
  } catch {
    // A malformed JSON cell falls back to in-app only.
  }
  return { ...row, delivery_channels: channels, is_read: row.is_read === 1 };
}

notificationsRouter.get('/', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const category = queryString(req, 'category');
    if (category !== undefined && !(NOTIFICATION_CATEGORIES as readonly string[]).includes(category)) {
      throw badRequest(`"category" must be one of ${NOTIFICATION_CATEGORIES.join(', ')}`);
    }
    const notifications = listNotificationsByUser({
      userId,
      unreadOnly: truthyFlag(req, 'unreadOnly'),
      ...(category !== undefined ? { category } : {}),
      limit: pageSize(req),
      offset: offsetOf(req),
    }).map(publicNotification);
    res.json({
      notifications,
      total: notifications.length,
      unread: countUnreadNotifications(userId),
    });
  } catch (error) {
    next(error);
  }
});

// Also unauthenticated, on purpose. A visitor with no session has no bell to
// count, so the honest answer is zero; throwing 401 made every signed-out page
// load report a failed request in the console. The count itself is still
// owner-scoped: only a real session reaches the query. `unreadCount` mirrors
// `unread` for clients that use the longer name.
notificationsRouter.get('/unread-count', LIMITER, (req, res, next) => {
  try {
    if (!req.userId) {
      res.json({ unread: 0, unreadCount: 0 });
      return;
    }
    const userId = req.userId;
    res.json({ unread: countUnreadNotifications(userId), unreadCount: countUnreadNotifications(userId) });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/notifications/test-push
 *
 * Sends one real Web Push message to this account's subscriptions. The result
 * reports the configured state and per-subscription delivery outcome instead of
 * a bare `{ ok: true }`.
 */
notificationsRouter.post('/test-push', LIMITER, async (req, res, next) => {
  try {
    const userId = requireUser(req);
    const body = bodyOf(req);
    const title =
      typeof body['title'] === 'string' && body['title'].trim() !== ''
        ? body['title'].trim().slice(0, 120)
        : 'ChatBotAI test notification';
    const text =
      typeof body['body'] === 'string' && body['body'].trim() !== ''
        ? body['body'].trim().slice(0, 500)
        : 'If you can see this, browser push is working.';

    const delivery = await sendPushToUser(userId, { title, body: text, tag: 'test-push' });
    res.json({
      configured: pushConfigured(),
      subscriptions: listPushSubscriptions(userId).length,
      delivery,
    });
  } catch (error) {
    next(error);
  }
});

notificationsRouter.post('/read-all', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const updated = markAllNotificationsRead(userId);
    res.json({ updated, unread: countUnreadNotifications(userId) });
  } catch (error) {
    next(error);
  }
});

notificationsRouter.delete('/', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const deleted = clearAllNotifications(userId);
    res.json({ deleted, unread: 0 });
  } catch (error) {
    next(error);
  }
});

notificationsRouter.get('/preferences', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const prefs = getNotificationPreferences(userId);
    res.json({
      preferences: {
        channels: {
          in_app: prefs.in_app === 1,
          browser_push: prefs.browser_push === 1,
          email: prefs.email === 1,
        },
        categories: Object.fromEntries(
          NOTIFICATION_CATEGORIES.map((category) => [category, prefs[category] === 1]),
        ),
        quietHours: {
          start: prefs.quiet_hours_start ?? null,
          end: prefs.quiet_hours_end ?? null,
          timezone: prefs.quiet_hours_timezone,
          enabled: prefs.quiet_hours_start !== null && prefs.quiet_hours_start !== undefined,
        },
        updatedAt: prefs.updated_at,
      },
    });
  } catch (error) {
    next(error);
  }
});

const TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;

notificationsRouter.patch('/preferences', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const body = bodyOf(req);
    const fields: Parameters<typeof updateNotificationPreferences>[1] = {};

    const channels = body['channels'];
    if (channels !== undefined) {
      if (typeof channels !== 'object' || channels === null || Array.isArray(channels)) {
        throw badRequest('"channels" must be an object');
      }
      for (const key of ['in_app', 'browser_push', 'email'] as const) {
        const value = (channels as Record<string, unknown>)[key];
        if (value === undefined) continue;
        if (typeof value !== 'boolean') throw badRequest(`"channels.${key}" must be a boolean`);
        fields[key] = value ? 1 : 0;
      }
    }

    const categories = body['categories'];
    if (categories !== undefined) {
      if (typeof categories !== 'object' || categories === null || Array.isArray(categories)) {
        throw badRequest('"categories" must be an object');
      }
      for (const category of NOTIFICATION_CATEGORIES) {
        const value = (categories as Record<string, unknown>)[category];
        if (value === undefined) continue;
        if (typeof value !== 'boolean') throw badRequest(`"categories.${category}" must be a boolean`);
        fields[category] = value ? 1 : 0;
      }
    }

    const quietHours = body['quietHours'];
    if (quietHours !== undefined) {
      if (typeof quietHours !== 'object' || quietHours === null || Array.isArray(quietHours)) {
        throw badRequest('"quietHours" must be an object');
      }
      const source = quietHours as Record<string, unknown>;
      const start = source['start'];
      const end = source['end'];
      const timezone = source['timezone'];

      if (start !== undefined) {
        if (start === null || start === '') {
          fields.quiet_hours_start = null;
        } else if (typeof start === 'string' && TIME_PATTERN.test(start)) {
          fields.quiet_hours_start = start;
        } else {
          throw badRequest('"quietHours.start" must be HH:MM or null');
        }
      }
      if (end !== undefined) {
        if (end === null || end === '') {
          fields.quiet_hours_end = null;
        } else if (typeof end === 'string' && TIME_PATTERN.test(end)) {
          fields.quiet_hours_end = end;
        } else {
          throw badRequest('"quietHours.end" must be HH:MM or null');
        }
      }
      // A start without an end (or the reverse) would make the window
      // meaningless, so the pair is written together.
      if (fields.quiet_hours_start === null) fields.quiet_hours_end = null;
      if (fields.quiet_hours_end === null && fields.quiet_hours_start === undefined) {
        fields.quiet_hours_start = null;
      }
      if (timezone !== undefined) {
        if (typeof timezone !== 'string' || !isValidTimeZone(timezone)) {
          throw badRequest('"quietHours.timezone" must be a valid IANA timezone');
        }
        fields.quiet_hours_timezone = timezone;
      }
    }

    if (Object.keys(fields).length === 0) throw badRequest('No recognized notification preference provided');
    const updated = updateNotificationPreferences(userId, fields);
    res.json({
      preferences: {
        channels: {
          in_app: updated.in_app === 1,
          browser_push: updated.browser_push === 1,
          email: updated.email === 1,
        },
        categories: Object.fromEntries(
          NOTIFICATION_CATEGORIES.map((category) => [category, updated[category] === 1]),
        ),
        quietHours: {
          start: updated.quiet_hours_start ?? null,
          end: updated.quiet_hours_end ?? null,
          timezone: updated.quiet_hours_timezone,
          enabled:
            updated.quiet_hours_start !== null && updated.quiet_hours_start !== undefined,
        },
        updatedAt: updated.updated_at,
      },
    });
  } catch (error) {
    next(error);
  }
});

notificationsRouter.get('/subscriptions', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const subscriptions = listPushSubscriptions(userId).map((row) => ({
      id: row.id,
      endpoint: row.endpoint,
      status: row.status,
      failure_count: row.failure_count,
      last_error: row.last_error ?? null,
      created_at: row.created_at,
    }));
    res.json({ subscriptions, total: subscriptions.length });
  } catch (error) {
    next(error);
  }
});

notificationsRouter.post('/subscriptions', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const body = bodyOf(req);
    const nested = body['subscription'];
    const source =
      typeof nested === 'object' && nested !== null && !Array.isArray(nested)
        ? (nested as Record<string, unknown>)
        : body;

    const endpoint = typeof source['endpoint'] === 'string' ? source['endpoint'].trim() : '';
    if (endpoint === '') throw badRequest('"endpoint" is required');
    let parsed: URL;
    try {
      parsed = new URL(endpoint);
    } catch {
      throw badRequest('"endpoint" must be an absolute https URL');
    }
    if (parsed.protocol !== 'https:') throw badRequest('"endpoint" must be an absolute https URL');
    if (endpoint.length > 2048) throw badRequest('"endpoint" is too long');

    const keysRaw = source['keys'];
    const keys =
      typeof keysRaw === 'object' && keysRaw !== null && !Array.isArray(keysRaw)
        ? (keysRaw as Record<string, unknown>)
        : {};
    const p256dh = typeof keys['p256dh'] === 'string' ? keys['p256dh'] : '';
    const auth = typeof keys['auth'] === 'string' ? keys['auth'] : '';
    if (p256dh === '' || auth === '') throw badRequest('"keys.p256dh" and "keys.auth" are required');
    if (p256dh.length > 512 || auth.length > 512) throw badRequest('Subscription keys are too long');

    const saved = savePushSubscription({ userId, endpoint, p256dh, auth });
    res.status(201).json({
      subscription: {
        id: saved.id,
        endpoint: saved.endpoint,
        status: saved.status,
        created_at: saved.created_at,
      },
    });
  } catch (error) {
    next(error);
  }
});

notificationsRouter.delete('/subscriptions/:id', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const id = req.params['id'] as string;
    if (!deletePushSubscription(id, userId)) throw notFound('Subscription not found');
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/notifications/test-email
 *
 * Enqueues one message for the signed-in account. With no SMTP relay it lands
 * in the dev outbox with status `logged`, which is the observable proof that
 * the adapter ran rather than silently doing nothing.
 */
notificationsRouter.post('/test-email', LIMITER, async (req, res, next) => {
  try {
    const userId = requireUser(req);
    const result = deliverNotification({
      userId,
      category: 'system',
      title: 'ChatBotAI email test',
      body: 'This message proves the email notification transport is wired up.',
      channels: ['in_app', 'email'],
    });
    res.json({ notification: result.notification === null ? null : result.notification.id, delivered: result.created });
  } catch (error) {
    next(error);
  }
});

notificationsRouter.post('/:id/read', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const id = req.params['id'] as string;
    if (!markNotificationRead(id, userId)) throw notFound('Notification not found');
    res.json({ id, read: true, unread: countUnreadNotifications(userId) });
  } catch (error) {
    next(error);
  }
});

notificationsRouter.delete('/:id', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const id = req.params['id'] as string;
    if (!deleteNotification(id, userId)) throw notFound('Notification not found');
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

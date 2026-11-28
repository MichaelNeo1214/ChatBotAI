/**
 * Unified global search and its recent-search history (Section 15.1).
 *
 *   GET    /api/search/global            q + type + date/model/file-type/tag filters
 *   GET    /api/search/global/history    this account's recent queries
 *   DELETE /api/search/global/history    clear the history
 *   DELETE /api/search/global/history/:id
 *
 * The history is per account and bounded: re-running a query moves it to the
 * top rather than duplicating it, and the repository keeps at most 50 entries.
 */

import { Router } from 'express';
import type { Request } from 'express';
import {
  clearSearchHistory,
  deleteSearchHistoryEntry,
  listSearchHistory,
  recordSearch,
} from '../db/repositories/collaboration.ts';
import { HttpError, badRequest, notFound } from '../middleware/errors.ts';
import { rateLimit } from '../middleware/rate-limit.ts';
import {
  GLOBAL_SEARCH_TYPES,
  globalSearch,
  type GlobalSearchType,
} from '../services/search/global.ts';

export const globalSearchRouter = Router();

const LIMITER = rateLimit({
  windowMs: 60_000,
  max: 120,
  code: 'rate_limited',
  message: 'Too many searches. Please wait a moment.',
});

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

function parseType(value: string | undefined): GlobalSearchType {
  if (value === undefined || value === '') return 'all';
  if (!(GLOBAL_SEARCH_TYPES as readonly string[]).includes(value)) {
    throw badRequest(`"type" must be one of ${GLOBAL_SEARCH_TYPES.join(', ')}`);
  }
  return value as GlobalSearchType;
}

globalSearchRouter.get('/', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const q = (queryString(req, 'q') ?? '').trim();
    if (q.length > 200) throw badRequest('"q" must be at most 200 characters');
    const type = parseType(queryString(req, 'type'));

    const dateFrom = queryString(req, 'dateFrom');
    const dateTo = queryString(req, 'dateTo');
    for (const [key, value] of [
      ['dateFrom', dateFrom],
      ['dateTo', dateTo],
    ] as const) {
      if (value !== undefined && value !== '' && Number.isNaN(Date.parse(value))) {
        throw badRequest(`"${key}" must be a date`);
      }
    }

    const limitRaw = queryString(req, 'limit');
    let limit = 20;
    if (limitRaw !== undefined) {
      const parsed = Number.parseInt(limitRaw, 10);
      if (!Number.isInteger(parsed) || parsed < 1 || parsed > 50) {
        throw badRequest('"limit" must be an integer between 1 and 50');
      }
      limit = parsed;
    }

    const tags = (queryString(req, 'tags') ?? '')
      .split(',')
      .map((tag) => tag.trim())
      .filter((tag) => tag !== '')
      .slice(0, 10);

    const model = queryString(req, 'model');
    const fileType = queryString(req, 'fileType');

    const result = globalSearch(userId, {
      q,
      type,
      ...(dateFrom !== undefined && dateFrom !== '' ? { dateFrom } : {}),
      ...(dateTo !== undefined && dateTo !== '' ? { dateTo } : {}),
      ...(model !== undefined && model !== '' ? { model } : {}),
      ...(fileType !== undefined && fileType !== '' ? { fileType } : {}),
      ...(tags.length > 0 ? { tags } : {}),
      limit,
    });

    // Only a real query is worth remembering; an empty keystroke is not.
    if (q !== '') {
      recordSearch({ userId, query: q, scope: type, resultCount: result.total });
    }

    res.setHeader('Cache-Control', 'private, no-store');
    res.json({
      ...result,
      filters: { dateFrom: dateFrom ?? null, dateTo: dateTo ?? null, tags },
    });
  } catch (error) {
    next(error);
  }
});

globalSearchRouter.get('/history', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    res.json({ history: listSearchHistory(userId) });
  } catch (error) {
    next(error);
  }
});

globalSearchRouter.delete('/history', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    res.json({ deleted: clearSearchHistory(userId) });
  } catch (error) {
    next(error);
  }
});

globalSearchRouter.delete('/history/:id', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    if (!deleteSearchHistoryEntry(req.params['id'] as string, userId)) {
      throw notFound('Search history entry not found');
    }
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

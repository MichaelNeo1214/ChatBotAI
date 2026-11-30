/**
 * Web search endpoints.
 *
 *   POST /api/search/web        ranked, deduplicated results for a query
 *   POST /api/search/url-reader clean text of one page
 *   GET  /api/search/favicon    same-origin favicon proxy
 *
 * The favicon proxy exists because the app's CSP is `img-src 'self' data:
 * blob:`; loading `https://example.com/favicon.ico` directly would be blocked.
 * Proxying keeps the policy strict and puts the fetch behind the same SSRF guard
 * as every other outbound request.
 */

import { Router } from 'express';
import type { Request } from 'express';
import { config } from '../config.ts';
import { badRequest, HttpError } from '../middleware/errors.ts';
import { rateLimit } from '../middleware/rate-limit.ts';
import { createHostnameGuard, fetchPublicUrl, SsrfError } from '../services/search/ssrf.ts';
import { ReaderError, readUrl } from '../services/search/url-reader.ts';
import {
  domainAllowed,
  searchWeb,
  type DateRangeKey,
  type SearchMode,
} from '../services/search/web-search.ts';

export const searchRouter = Router();

const MAX_QUERY_LENGTH = 500;
const MAX_DOMAINS = 20;
const MAX_FAVICON_BYTES = 128 * 1024;

const searchLimiter = rateLimit({
  windowMs: 60_000,
  max: 30,
  key: (req) => `search:${req.ownerId}`,
  message: 'Too many searches. Please wait a moment.',
  code: 'rate_limited',
});

function bodyOf(req: Request): Record<string, unknown> {
  const body = req.body;
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return {};
  return body as Record<string, unknown>;
}

function requiredString(value: unknown, field: string, max: number): string {
  if (typeof value !== 'string' || value.trim() === '') throw badRequest(`"${field}" is required`);
  const trimmed = value.trim();
  if (trimmed.length > max) throw badRequest(`"${field}" must be at most ${max} characters`);
  return trimmed;
}

function domainList(value: unknown, field: string): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw badRequest(`"${field}" must be an array of domains`);
  if (value.length > MAX_DOMAINS) throw badRequest(`"${field}" may list at most ${MAX_DOMAINS} domains`);

  const domains = value
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry !== '' && /^[a-z0-9.-]+$/.test(entry));

  return domains.length === 0 ? undefined : domains;
}

function modeOf(value: unknown): SearchMode {
  if (value === undefined || value === null || value === '') return 'web';
  if (value === 'web' || value === 'news' || value === 'images') return value;
  throw badRequest('"mode" must be web, news or images');
}

function dateRangeOf(value: unknown): DateRangeKey {
  if (value === undefined || value === null || value === '') return 'any';
  const allowed: DateRangeKey[] = ['any', 'day', 'week', 'month', 'year', 'custom'];
  if (typeof value === 'string' && (allowed as string[]).includes(value)) return value as DateRangeKey;
  throw badRequest('"dateRange" must be any, day, week, month, year or custom');
}

searchRouter.post('/web', searchLimiter, async (req, res, next) => {
  try {
    if (!config.featureFlags.webSearch) {
      throw new HttpError(400, 'Web search is disabled on this deployment.', { code: 'feature_disabled' });
    }

    const body = bodyOf(req);
    const query = requiredString(body['query'], 'query', MAX_QUERY_LENGTH);
    const mode = modeOf(body['mode']);
    const dateRange = dateRangeOf(body['dateRange']);

    const from = typeof body['from'] === 'string' ? body['from'] : undefined;
    const to = typeof body['to'] === 'string' ? body['to'] : undefined;
    if (dateRange === 'custom') {
      if (from !== undefined && Number.isNaN(Date.parse(from))) throw badRequest('"from" must be a date');
      if (to !== undefined && Number.isNaN(Date.parse(to))) throw badRequest('"to" must be a date');
    }

    const limitRaw = body['limit'];
    const limit =
      typeof limitRaw === 'number' && Number.isFinite(limitRaw) ? Math.min(Math.max(Math.trunc(limitRaw), 1), 20) : undefined;

    const outcome = await searchWeb({
      query,
      mode,
      dateRange,
      ...(from !== undefined ? { from } : {}),
      ...(to !== undefined ? { to } : {}),
      ...(domainList(body['domains'], 'domains') !== undefined
        ? { includeDomains: domainList(body['domains'], 'domains') as string[] }
        : {}),
      ...(domainList(body['excludeDomains'], 'excludeDomains') !== undefined
        ? { excludeDomains: domainList(body['excludeDomains'], 'excludeDomains') as string[] }
        : {}),
      ...(limit !== undefined ? { limit } : {}),
    });

    res.json({
      query,
      mode,
      dateRange,
      results: outcome.results,
      // Image mode gets its own list so a client does not have to filter by
      // `imageUrl !== null` to render a gallery.
      ...(mode === 'images'
        ? {
            images: outcome.results
              .filter((result) => result.imageUrl !== null)
              .map((result) => ({
                title: result.title,
                imageUrl: result.imageUrl,
                thumbnailUrl: result.thumbnailUrl ?? result.imageUrl,
                sourceUrl: result.pageUrl ?? result.url,
                domain: result.domain,
                source: result.source,
              })),
          }
        : {}),
      adapters: outcome.adapters,
      // A partial failure is normal (one provider down); report it without
      // failing the whole search.
      errors: outcome.errors,
      filtered: outcome.filtered,
    });
  } catch (error) {
    next(error);
  }
});

searchRouter.post('/url-reader', searchLimiter, async (req, res, next) => {
  try {
    const url = requiredString(bodyOf(req)['url'], 'url', 2048);

    const page = await readUrl(url);
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({
      page: {
        url: page.url,
        final_url: page.finalUrl,
        domain: page.domain,
        title: page.title,
        description: page.description,
        favicon: page.favicon,
        text: page.text,
        truncated: page.truncated,
      },
    });
  } catch (error) {
    if (error instanceof ReaderError) {
      next(new HttpError(error.status, error.message, { code: error.code }));
      return;
    }
    if (error instanceof SsrfError) {
      next(new HttpError(400, error.message, { code: error.code }));
      return;
    }
    next(error);
  }
});

/**
 * GET /api/search/image?url=...
 *
 * Same-origin image proxy for image search results. The CSP keeps
 * `img-src 'self'`, so a thumbnail from a results provider could not be loaded
 * directly. The URL passes the same SSRF guard as every other outbound fetch,
 * the response must be an image, and the size is capped.
 */
searchRouter.get('/image', searchLimiter, async (req, res) => {
  const raw = typeof req.query['url'] === 'string' ? req.query['url'] : '';
  if (raw === '' || raw.length > 2048) {
    res.status(400).end();
    return;
  }

  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    res.status(400).end();
    return;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    res.status(400).end();
    return;
  }

  try {
    const fetched = await fetchPublicUrl(parsed.toString(), {
      guard: createHostnameGuard(),
      maxBytes: 3 * 1024 * 1024,
      timeoutMs: 8000,
      maxRedirects: 2,
    });
    const type = (fetched.response.headers.get('content-type') ?? '').toLowerCase();
    if (!type.startsWith('image/')) {
      res.status(415).end();
      return;
    }
    res.setHeader('Content-Type', type.split(';')[0] ?? 'image/png');
    res.setHeader('Cache-Control', 'public, max-age=86400');
    res.setHeader('Content-Security-Policy', "default-src 'none'; style-src 'unsafe-inline'");
    res.status(200).end(Buffer.from(fetched.body));
  } catch {
    // A broken thumbnail is not worth an error page; the card removes itself.
    res.status(404).end();
  }
});

/** Same-origin favicon: the CSP allows `img-src 'self'`, nothing else. */
searchRouter.get('/favicon', searchLimiter, async (req, res) => {
  const raw = typeof req.query['domain'] === 'string' ? req.query['domain'].trim().toLowerCase() : '';
  if (raw === '' || !/^[a-z0-9.-]+$/.test(raw) || !domainAllowed(raw, undefined, undefined)) {
    res.status(400).end();
    return;
  }

  try {
    const guard = createHostnameGuard();
    const fetched = await fetchPublicUrl(`https://${raw}/favicon.ico`, {
      guard,
      maxBytes: MAX_FAVICON_BYTES,
      timeoutMs: 5000,
      maxRedirects: 2,
    });

    const type = (fetched.response.headers.get('content-type') ?? '').toLowerCase();
    if (!type.startsWith('image/')) {
      res.status(204).end();
      return;
    }

    res.setHeader('Content-Type', type);
    res.setHeader('Cache-Control', 'public, max-age=604800, immutable');
    res.status(200).end(Buffer.from(fetched.body));
  } catch {
    // A missing icon is not an error worth surfacing; the UI falls back to a
    // letter badge when there is no image.
    res.status(204).end();
  }
});

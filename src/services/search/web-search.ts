/**
 * Multi-source web search.
 *
 * Adapters are tried together and their results merged:
 *
 *   Tavily / Brave / Serper  — used when their API key is configured
 *   SearXNG                  — used when SEARXNG_URL points at an instance
 *   DuckDuckGo Lite          — always available; no key, no account
 *
 * The DuckDuckGo adapter is what makes search work on a fresh clone and what
 * keeps it working when an API key runs out. Its HTML is parsed rather than
 * scraped with a browser: a result link and a snippet are all the pipeline
 * needs, and a markup change degrades to "no results" instead of an exception.
 *
 * Ranking is deterministic and testable: term overlap in the title, snippet and
 * URL, plus a small position bonus, then a hard cap on duplicates.
 */

import { config } from '../../config.ts';
import { createHostnameGuard, type HostnameGuard } from './ssrf.ts';
import { domainOf, neutraliseWebText } from './url-reader.ts';

export type SearchMode = 'web' | 'news' | 'images';
export type DateRangeKey = 'any' | 'day' | 'week' | 'month' | 'year' | 'custom';

export interface SearchRequest {
  query: string;
  mode?: SearchMode;
  dateRange?: DateRangeKey;
  /** ISO dates, used when `dateRange` is "custom". */
  from?: string;
  to?: string;
  includeDomains?: readonly string[];
  excludeDomains?: readonly string[];
  limit?: number;
}

export interface RawSearchResult {
  title: string;
  /** The page a result points at (for image results, the page hosting it). */
  url: string;
  snippet?: string;
  publishedAt?: string | null;
  source: string;
  /** Position within its own adapter's list, used for the ranking bonus. */
  position: number;
  /** Direct image URL when the adapter answered image mode. */
  imageUrl?: string;
  thumbnailUrl?: string;
  /** Explicit source page, kept separate from `url` for image results. */
  pageUrl?: string | null;
}

export interface SearchResult {
  title: string;
  url: string;
  domain: string;
  /** Same-origin path to the favicon proxy, so CSP stays `img-src 'self'`. */
  favicon: string;
  snippet: string;
  publishedAt: string | null;
  source: string;
  score: number;
  /** Image mode only: the picture, its preview, and the page that hosts it. */
  imageUrl: string | null;
  thumbnailUrl: string | null;
  pageUrl: string | null;
}

export interface WebSearchOutcome {
  results: SearchResult[];
  adapters: string[];
  errors: { adapter: string; message: string }[];
  filtered: { outOfDate: number; excludedDomain: number; duplicate: number };
}

export const DEFAULT_RESULT_LIMIT = 8;

// ---------------------------------------------------------------------------
// URL and result hygiene
// ---------------------------------------------------------------------------

const TRACKING_PARAM = /^(utm_|fbclid$|gclid$|mc_cid$|mc_eid$|ref$|ref_src$|igshid$|spm$)/i;

/** A stable key for a result: no fragment, no tracking parameters, no trailing slash. */
export function normaliseUrl(raw: string): string {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    return '';
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';

  parsed.hash = '';

  const keep: [string, string][] = [];
  parsed.searchParams.forEach((value, key) => {
    if (!TRACKING_PARAM.test(key)) keep.push([key, value]);
  });
  keep.sort((left, right) => left[0].localeCompare(right[0]));

  const search = new URLSearchParams(keep).toString();
  const path = parsed.pathname.replace(/\/+$/, '') || '/';
  return `${parsed.hostname.toLowerCase().replace(/^www\./, '')}${path}${search === '' ? '' : `?${search}`}`;
}

export function faviconFor(domain: string): string {
  return `/api/search/favicon?domain=${encodeURIComponent(domain)}`;
}

/** Words that carry meaning in a ranking decision. */
export function queryTerms(query: string): string[] {
  return query
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((term) => term.length > 2);
}

function overlap(terms: readonly string[], text: string): number {
  if (terms.length === 0) return 0;
  const haystack = text.toLowerCase();
  let hits = 0;
  for (const term of terms) {
    if (haystack.includes(term)) hits += 1;
  }
  return hits / terms.length;
}

/** Higher is better. Title matches weigh most; position breaks ties. */
export function scoreResult(result: RawSearchResult, terms: readonly string[]): number {
  const titleScore = overlap(terms, result.title) * 2;
  const snippetScore = overlap(terms, result.snippet ?? '');
  const urlScore = overlap(terms, result.url) * 0.5;
  const positionBonus = 1 / (result.position + 2);
  return titleScore + snippetScore + urlScore + positionBonus;
}

/** Removes results that point at the same page, keeping the best-scored one. */
export function dedupeResults(results: readonly RawSearchResult[]): { kept: RawSearchResult[]; removed: number } {
  const byKey = new Map<string, RawSearchResult>();
  let removed = 0;

  for (const result of results) {
    const key = normaliseUrl(result.url);
    if (key === '') {
      removed += 1;
      continue;
    }
    const existing = byKey.get(key);
    if (existing === undefined) {
      byKey.set(key, result);
      continue;
    }

    removed += 1;
    // Keep the richer record: prefer one that has a date, then a snippet.
    const better =
      (result.publishedAt != null && existing.publishedAt == null) ||
      ((result.snippet ?? '').length > (existing.snippet ?? '').length && result.publishedAt === existing.publishedAt);
    if (better) byKey.set(key, result);
  }

  return { kept: [...byKey.values()], removed };
}

// ---------------------------------------------------------------------------
// Filters
// ---------------------------------------------------------------------------

const RANGE_DAYS: Record<Exclude<DateRangeKey, 'any' | 'custom'>, number> = {
  day: 1,
  week: 7,
  month: 31,
  year: 366,
};

export function withinDateRange(
  publishedAt: string | null | undefined,
  range: DateRangeKey,
  from?: string,
  to?: string,
  now: number = Date.now(),
): boolean {
  if (range === 'any') return true;

  const stamp = publishedAt == null ? Number.NaN : Date.parse(publishedAt);

  if (range === 'custom') {
    const start = from === undefined ? Number.NEGATIVE_INFINITY : Date.parse(from);
    const end = to === undefined ? Number.POSITIVE_INFINITY : Date.parse(to);
    if (Number.isNaN(stamp)) return false;
    return stamp >= (Number.isNaN(start) ? Number.NEGATIVE_INFINITY : start) && stamp <= (Number.isNaN(end) ? Number.POSITIVE_INFINITY : end);
  }

  // An undated result cannot be shown as "last week", but it is still a valid
  // web result; only news mode insists on a date.
  if (Number.isNaN(stamp)) return false;
  return stamp >= now - RANGE_DAYS[range] * 24 * 60 * 60 * 1000;
}

function normaliseDomain(value: string): string {
  return value.trim().toLowerCase().replace(/^www\./, '').replace(/^\./, '');
}

export function domainAllowed(
  domain: string,
  includeDomains: readonly string[] | undefined,
  excludeDomains: readonly string[] | undefined,
): boolean {
  const host = normaliseDomain(domain);
  if (host === '') return false;

  const included =
    includeDomains === undefined || includeDomains.length === 0
      ? true
      : includeDomains.some((entry) => {
          const wanted = normaliseDomain(entry);
          return wanted !== '' && (host === wanted || host.endsWith(`.${wanted}`));
        });

  if (!included) return false;

  const excluded =
    excludeDomains !== undefined &&
    excludeDomains.some((entry) => {
      const blocked = normaliseDomain(entry);
      return blocked !== '' && (host === blocked || host.endsWith(`.${blocked}`));
    });

  return !excluded;
}

/** Reads "2 days ago" or an ISO date out of a snippet. */
export function guessPublishedAt(snippet: string | undefined, now: number = Date.now()): string | null {
  if (snippet === undefined || snippet === '') return null;

  const relative = /\b(\d+)\s*(minute|hour|day|week|month|year)s?\s+ago\b/i.exec(snippet);
  if (relative !== null) {
    const amount = Number.parseInt(relative[1] ?? '0', 10);
    const unit = (relative[2] ?? 'day').toLowerCase();
    const ms: Record<string, number> = {
      minute: 60_000,
      hour: 3_600_000,
      day: 86_400_000,
      week: 604_800_000,
      month: 2_592_000_000,
      year: 31_536_000_000,
    };
    return new Date(now - amount * (ms[unit] ?? ms['day']!)).toISOString();
  }

  const iso = /\b(20\d{2}-\d{2}-\d{2})(?:[T ](\d{2}:\d{2}))?/.exec(snippet);
  if (iso !== null) {
    const parsed = Date.parse(iso[0]);
    return Number.isNaN(parsed) ? null : new Date(parsed).toISOString();
  }

  return null;
}

// ---------------------------------------------------------------------------
// Adapters
// ---------------------------------------------------------------------------

export interface AdapterContext {
  guard: HostnameGuard;
  timeoutMs: number;
  fetchImpl: typeof fetch;
}

export interface SearchAdapter {
  name: string;
  enabled(): boolean;
  search(request: SearchRequest, context: AdapterContext): Promise<RawSearchResult[]>;
}

class AdapterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AdapterError';
  }
}

async function getText(url: string, context: AdapterContext, headers: Record<string, string> = {}): Promise<string> {
  await context.guard.assertPublic(url);

  const response = await context.fetchImpl(url, {
    method: 'GET',
    redirect: 'follow',
    signal: AbortSignal.timeout(context.timeoutMs),
    headers: {
      'User-Agent': 'Mozilla/5.0 (compatible; ChatBotAI/1.0)',
      Accept: 'text/html,application/json;q=0.9,*/*;q=0.5',
      ...headers,
    },
  });

  if (!response.ok) throw new AdapterError(`${url} answered HTTP ${response.status}`);
  return response.text();
}

async function postJson(
  url: string,
  body: unknown,
  context: AdapterContext,
  headers: Record<string, string>,
): Promise<unknown> {
  await context.guard.assertPublic(url);

  const response = await context.fetchImpl(url, {
    method: 'POST',
    redirect: 'error',
    signal: AbortSignal.timeout(context.timeoutMs),
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });

  if (!response.ok) throw new AdapterError(`${url} answered HTTP ${response.status}`);
  return response.json();
}

function ddgTarget(href: string): string {
  let value = href;
  if (value.startsWith('//')) value = `https:${value}`;

  try {
    const parsed = new URL(value);
    const redirected = parsed.searchParams.get('uddg');
    if (redirected !== null && redirected !== '') return redirected;
    return parsed.toString();
  } catch {
    return '';
  }
}

/** DuckDuckGo Lite: result links and snippets are the only markup relied on. */
export const duckDuckGoAdapter: SearchAdapter = {
  name: 'duckduckgo',
  enabled: () => config.search.provider === 'auto' || config.search.provider === 'duckduckgo',
  async search(request, context) {
    const query = request.mode === 'news' ? `${request.query} news` : request.query;
    const url = `https://lite.duckduckgo.com/lite/?q=${encodeURIComponent(query)}`;
    const html = await getText(url, context);

    const results: RawSearchResult[] = [];
    const linkPattern = /<a[^>]+href=["']([^"']+)["'][^>]*class=["'][^"']*result-link[^"']*["'][^>]*>([\s\S]*?)<\/a>/gi;

    for (const match of html.matchAll(linkPattern)) {
      const target = ddgTarget(match[1] ?? '');
      if (target === '') continue;

      results.push({
        title: neutraliseWebText(match[2] ?? '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim(),
        url: target,
        source: 'duckduckgo',
        position: results.length,
      });
    }

    const snippetPattern = /class=["'][^"']*result-snippet[^"']*["'][^>]*>([\s\S]*?)<\/td>/gi;
    const snippets = [...html.matchAll(snippetPattern)].map((match) =>
      neutraliseWebText((match[1] ?? '').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim(),
    );

    results.forEach((result, index) => {
      const snippet = snippets[index];
      if (snippet !== undefined) {
        result.snippet = snippet;
        result.publishedAt = guessPublishedAt(snippet);
      }
    });

    return results;
  },
};

export const searxngAdapter: SearchAdapter = {
  name: 'searxng',
  enabled: () => config.search.searxngUrl !== '',
  async search(request, context) {
    const base = config.search.searxngUrl;
    const params = new URLSearchParams({ q: request.query, format: 'json' });
    if (request.mode === 'news') params.set('categories', 'news');
    if (request.mode === 'images') params.set('categories', 'images');

    const body = (await getText(`${base}/search?${params.toString()}`, context, { Accept: 'application/json' })) as string;
    const parsed = JSON.parse(body) as {
      results?: Array<{
        title?: string;
        url?: string;
        content?: string;
        publishedDate?: string;
        img_src?: string;
        thumbnail_src?: string;
      }>;
    };

    return (parsed.results ?? []).map((entry, position) => ({
      title: neutraliseWebText(entry.title ?? '').trim(),
      url: entry.url ?? entry.img_src ?? '',
      snippet: neutraliseWebText(entry.content ?? '').trim(),
      publishedAt: entry.publishedDate ?? null,
      source: 'searxng',
      position,
      ...(entry.img_src !== undefined && entry.img_src !== ''
        ? {
            imageUrl: entry.img_src,
            thumbnailUrl: entry.thumbnail_src ?? entry.img_src,
            pageUrl: entry.url ?? null,
          }
        : {}),
    }));
  },
};

export const tavilyAdapter: SearchAdapter = {
  name: 'tavily',
  enabled: () => config.search.tavilyApiKey !== '',
  async search(request, context) {
    const body = (await postJson(
      'https://api.tavily.com/search',
      {
        api_key: config.search.tavilyApiKey,
        query: request.query,
        search_depth: 'advanced',
        max_results: Math.max(request.limit ?? config.search.maxResults, 5),
        ...(request.mode === 'news' ? { topic: 'news' } : {}),
      },
      context,
      { Authorization: `Bearer ${config.search.tavilyApiKey}` },
    )) as { results?: { title?: string; url?: string; content?: string; published_date?: string }[] };

    return (body.results ?? []).map((entry, position) => ({
      title: neutraliseWebText(entry.title ?? '').trim(),
      url: entry.url ?? '',
      snippet: neutraliseWebText(entry.content ?? '').trim(),
      publishedAt: entry.published_date ?? null,
      source: 'tavily',
      position,
    }));
  },
};

export const braveAdapter: SearchAdapter = {
  name: 'brave',
  enabled: () => config.search.braveApiKey !== '',
  async search(request, context) {
    const params = new URLSearchParams({ q: request.query, count: String(request.limit ?? config.search.maxResults) });
    const endpoint =
      request.mode === 'images'
        ? `https://api.search.brave.com/res/v1/images/search?${params.toString()}`
        : `https://api.search.brave.com/res/v1/web/search?${params.toString()}`;
    const body = (await getText(endpoint, context, {
      Accept: 'application/json',
      'X-Subscription-Token': config.search.braveApiKey,
    })) as string;

    if (request.mode === 'images') {
      const parsed = JSON.parse(body) as {
        results?: Array<{
          title?: string;
          url?: string;
          source?: string;
          thumbnail?: { src?: string };
          properties?: { url?: string };
        }>;
      };
      return (parsed.results ?? []).map((entry, position) => ({
        title: neutraliseWebText(entry.title ?? '').trim(),
        url: entry.properties?.url ?? entry.url ?? '',
        snippet: '',
        source: 'brave',
        position,
        ...(entry.thumbnail?.src !== undefined
          ? {
              imageUrl: entry.properties?.url ?? entry.url ?? '',
              thumbnailUrl: entry.thumbnail.src,
              pageUrl: entry.url ?? null,
            }
          : {}),
      }));
    }

    const parsed = JSON.parse(body) as {
      web?: { results?: { title?: string; url?: string; description?: string; age?: string }[] };
    };

    return (parsed.web?.results ?? []).map((entry, position) => ({
      title: neutraliseWebText(entry.title ?? '').trim(),
      url: entry.url ?? '',
      snippet: neutraliseWebText(entry.description ?? '').trim(),
      publishedAt: entry.age ?? null,
      source: 'brave',
      position,
    }));
  },
};

export const serperAdapter: SearchAdapter = {
  name: 'serper',
  enabled: () => config.search.serperApiKey !== '',
  async search(request, context) {
    const endpoint =
      request.mode === 'images' ? 'https://google.serper.dev/images' : 'https://google.serper.dev/search';
    const body = (await postJson(
      endpoint,
      { q: request.query, num: request.limit ?? config.search.maxResults },
      context,
      { 'X-API-KEY': config.search.serperApiKey },
    )) as {
      organic?: { title?: string; link?: string; snippet?: string; date?: string }[];
      images?: Array<{ title?: string; imageUrl?: string; thumbnailUrl?: string; link?: string; source?: string }>;
    };

    if (request.mode === 'images') {
      return (body.images ?? []).map((entry, position) => ({
        title: neutraliseWebText(entry.title ?? '').trim(),
        url: entry.link ?? entry.imageUrl ?? '',
        snippet: entry.source ?? '',
        source: 'serper',
        position,
        ...(entry.imageUrl !== undefined && entry.imageUrl !== ''
          ? {
              imageUrl: entry.imageUrl,
              thumbnailUrl: entry.thumbnailUrl ?? entry.imageUrl,
              pageUrl: entry.link ?? null,
            }
          : {}),
      }));
    }

    return (body.organic ?? []).map((entry, position) => ({
      title: neutraliseWebText(entry.title ?? '').trim(),
      url: entry.link ?? '',
      snippet: neutraliseWebText(entry.snippet ?? '').trim(),
      publishedAt: entry.date ?? null,
      source: 'serper',
      position,
    }));
  },
};

/** Every adapter considered, in priority order. */
export const ALL_ADAPTERS: readonly SearchAdapter[] = [
  tavilyAdapter,
  braveAdapter,
  serperAdapter,
  searxngAdapter,
  duckDuckGoAdapter,
];

/** The adapters this deployment can actually use. */
export function activeAdapters(): SearchAdapter[] {
  const requested = config.search.provider;
  const chosen = ALL_ADAPTERS.filter((adapter) => {
    if (requested === 'duckduckgo') return adapter.name === 'duckduckgo';
    if (requested === 'auto') return adapter.enabled();
    return adapter.name === requested && adapter.enabled();
  });

  // Never leave the pipeline without a source: an explicitly configured
  // provider that is missing its key still falls back to the keyless adapter.
  if (chosen.length === 0) return [duckDuckGoAdapter];
  if (!chosen.includes(duckDuckGoAdapter) && requested === 'auto') chosen.push(duckDuckGoAdapter);
  return chosen;
}

export interface SearchOptions {
  adapters?: readonly SearchAdapter[];
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
  guard?: HostnameGuard;
  searchConfig?: typeof config.search;
}

/**
 * Runs every active adapter, then filters, deduplicates and ranks.
 *
 * Adapter failures are reported rather than thrown: one provider being down
 * must not turn a search into an error when another answered.
 */
export async function searchWeb(request: SearchRequest, options: SearchOptions = {}): Promise<WebSearchOutcome> {
  const query = request.query.trim();
  const limit = Math.min(Math.max(request.limit ?? config.search.maxResults, 1), 20);

  if (query === '') {
    return { results: [], adapters: [], errors: [], filtered: { outOfDate: 0, excludedDomain: 0, duplicate: 0 } };
  }

  const adapters = options.adapters ?? activeAdapters();
  const context: AdapterContext = {
    guard: options.guard ?? createHostnameGuard(),
    timeoutMs: options.timeoutMs ?? config.search.timeoutMs,
    fetchImpl: options.fetchImpl ?? fetch,
  };

  const settled = await Promise.allSettled(adapters.map((adapter) => adapter.search({ ...request, query }, context)));

  const raw: RawSearchResult[] = [];
  const errors: { adapter: string; message: string }[] = [];
  const used: string[] = [];

  settled.forEach((outcome, index) => {
    const adapter = adapters[index];
    if (adapter === undefined) return;

    if (outcome.status === 'fulfilled') {
      used.push(adapter.name);
      raw.push(...outcome.value);
    } else {
      errors.push({
        adapter: adapter.name,
        message: outcome.reason instanceof Error ? outcome.reason.message : 'Search failed.',
      });
    }
  });

  const range = request.dateRange ?? 'any';
  const terms = queryTerms(query);

  let filtered = { outOfDate: 0, excludedDomain: 0, duplicate: 0 };
  const accepted: RawSearchResult[] = [];

  for (const result of raw) {
    const url = normaliseUrl(result.url);
    if (url === '') {
      filtered.excludedDomain += 1;
      continue;
    }

    const domain = domainOf(result.url);
    if (!domainAllowed(domain, request.includeDomains, request.excludeDomains)) {
      filtered.excludedDomain += 1;
      continue;
    }

    const published = result.publishedAt ?? guessPublishedAt(result.snippet);
    if (!withinDateRange(published, range, request.from, request.to)) {
      filtered.outOfDate += 1;
      continue;
    }

    accepted.push({ ...result, url: result.url, publishedAt: published ?? null });
  }

  const deduped = dedupeResults(accepted);
  filtered = { ...filtered, duplicate: deduped.removed };

  const ranked = deduped.kept
    .map((result) => ({ result, score: scoreResult(result, terms) }))
    .sort((left, right) => right.score - left.score || left.result.position - right.result.position)
    .slice(0, limit);

  return {
    results: ranked.map((entry) => {
      const domain = domainOf(entry.result.url);
      return {
        title: entry.result.title !== '' ? entry.result.title : domain,
        url: entry.result.url,
        domain,
        favicon: faviconFor(domain),
        snippet: entry.result.snippet ?? '',
        publishedAt: entry.result.publishedAt ?? null,
        source: entry.result.source,
        score: Math.round(entry.score * 1000) / 1000,
        imageUrl: entry.result.imageUrl ?? null,
        thumbnailUrl: entry.result.thumbnailUrl ?? null,
        pageUrl: entry.result.pageUrl ?? null,
      };
    }),
    adapters: used,
    errors,
    filtered,
  };
}

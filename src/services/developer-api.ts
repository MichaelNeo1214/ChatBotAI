/**
 * Public Developer API primitives (Section 25).
 *
 * Keys are `cb_live_…`, shown once and stored only as SHA-256. The middleware
 * resolves a Bearer key to an active account, enforces a sliding-window rate
 * limit, and writes a request/error log when the response finishes.
 */

import { createHash, createHmac, randomBytes } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import {
  addDeveloperRequestLog,
  findDeveloperApiKeyByHash,
  listEnabledWebhooksForEvent,
  touchDeveloperApiKey,
  updateWebhookDelivery,
  type DeveloperApiKeyRow,
  type DeveloperToolRow,
  type DeveloperWebhookRow,
} from '../db/repositories/developer.ts';
import { findUserById } from '../db/repositories/users.ts';
import { decryptApiKey, encryptApiKey } from '../security/byok.ts';
import { fetchPublicRequest, SsrfError } from './search/ssrf.ts';
import { HttpError, badRequest } from '../middleware/errors.ts';
import { logApplication } from './application-log.ts';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      developerKey?: DeveloperApiKeyRow;
    }
  }
}

export const DEVELOPER_KEY_PREFIX = 'cb_live_';
export const API_RATE_LIMIT_PER_MINUTE = 60;

export function hashDeveloperKey(plaintext: string): string {
  return createHash('sha256').update(plaintext, 'utf8').digest('hex');
}

export function developerKeyHint(plaintext: string): string {
  if (plaintext.length <= 16) return 'cb_live_...';
  return `${plaintext.slice(0, 12)}...${plaintext.slice(-4)}`;
}

export function generateDeveloperKey(): {
  plaintext: string;
  keyHash: string;
  keyHint: string;
} {
  const plaintext = `${DEVELOPER_KEY_PREFIX}${randomBytes(24).toString('base64url')}`;
  return {
    plaintext,
    keyHash: hashDeveloperKey(plaintext),
    keyHint: developerKeyHint(plaintext),
  };
}

export function publicDeveloperKey(row: DeveloperApiKeyRow) {
  let scopes: string[] = [];
  try {
    const parsed = JSON.parse(row.scopes) as unknown;
    if (Array.isArray(parsed)) scopes = parsed.filter((entry): entry is string => typeof entry === 'string');
  } catch {
    scopes = [];
  }
  return {
    id: row.id,
    name: row.name,
    key_hint: row.key_hint,
    scopes,
    last_used_at: row.last_used_at ?? null,
    revoked_at: row.revoked_at ?? null,
    created_at: row.created_at,
  };
}

// ---------------------------------------------------------------------------
// Sliding-window rate limiting
// ---------------------------------------------------------------------------

const requestWindows = new Map<string, number[]>();

/** Test helper: clear the in-memory windows without restarting the process. */
export function resetDeveloperRateLimits(): void {
  requestWindows.clear();
}

export function developerRateCheck(keyId: string, now = Date.now()): {
  allowed: boolean;
  remaining: number;
  resetSeconds: number;
} {
  const since = now - 60_000;
  const timestamps = (requestWindows.get(keyId) ?? []).filter((entry) => entry > since);
  const allowed = timestamps.length < API_RATE_LIMIT_PER_MINUTE;
  if (allowed) timestamps.push(now);
  requestWindows.set(keyId, timestamps);
  const oldest = timestamps[0] ?? now;
  return {
    allowed,
    remaining: Math.max(0, API_RATE_LIMIT_PER_MINUTE - timestamps.length),
    resetSeconds: Math.max(1, Math.ceil((oldest + 60_000 - now) / 1000)),
  };
}

export function requireDeveloperAuth(req: Request, res: Response, next: NextFunction): void {
  const started = Date.now();
  const header = req.headers.authorization ?? '';
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (!match) {
    res.status(401).json({
      error: {
        message: 'A developer API key is required: Authorization: Bearer cb_live_…',
        status: 401,
        code: 'api_key_required',
      },
    });
    return;
  }

  const token = match[1]!.trim();
  if (!token.startsWith(DEVELOPER_KEY_PREFIX)) {
    res.status(401).json({
      error: { message: 'Invalid API key', status: 401, code: 'invalid_api_key' },
    });
    return;
  }

  const key = findDeveloperApiKeyByHash(hashDeveloperKey(token));
  if (!key || key.revoked_at !== undefined && key.revoked_at !== null) {
    res.status(401).json({
      error: { message: 'Invalid or revoked API key', status: 401, code: 'invalid_api_key' },
    });
    return;
  }
  const user = findUserById(key.user_id);
  if (!user || user.status !== 'active') {
    res.status(403).json({
      error: { message: 'This account cannot use the API', status: 403, code: 'account_inactive' },
    });
    return;
  }

  const rate = developerRateCheck(key.id);
  res.setHeader('X-RateLimit-Limit', String(API_RATE_LIMIT_PER_MINUTE));
  res.setHeader('X-RateLimit-Remaining', String(rate.remaining));
  res.setHeader('X-RateLimit-Reset', String(rate.resetSeconds));
  if (!rate.allowed) {
    res.setHeader('Retry-After', String(rate.resetSeconds));
    addDeveloperRequestLog({
      userId: key.user_id,
      apiKeyId: key.id,
      method: req.method,
      path: req.originalUrl,
      statusCode: 429,
      latencyMs: Date.now() - started,
      error: 'rate_limited',
    });
    res.status(429).json({
      error: { message: 'Rate limit exceeded', status: 429, code: 'rate_limited' },
    });
    return;
  }

  req.developerKey = key;
  req.userId = key.user_id;
  touchDeveloperApiKey(key.id);

  res.on('finish', () => {
    try {
      addDeveloperRequestLog({
        userId: key.user_id,
        apiKeyId: key.id,
        method: req.method,
        path: req.originalUrl.split('?')[0] ?? req.originalUrl,
        statusCode: res.statusCode,
        latencyMs: Date.now() - started,
        ...(res.statusCode >= 400 ? { error: `HTTP ${res.statusCode}` } : {}),
      });
    } catch {
      // The request itself already succeeded or failed on its own merits.
    }
  });

  next();
}

/** Scope check used by routes that mutate rather than read. */
export function requireDeveloperScope(scope: string) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const key = req.developerKey;
    let scopes: string[] = [];
    try {
      const parsed = key ? (JSON.parse(key.scopes) as unknown) : [];
      if (Array.isArray(parsed)) scopes = parsed.filter((entry): entry is string => typeof entry === 'string');
    } catch {
      scopes = [];
    }
    if (scopes.length > 0 && !scopes.includes(scope) && !scopes.includes('*')) {
      res.status(403).json({
        error: { message: `This key lacks the "${scope}" scope`, status: 403, code: 'insufficient_scope' },
      });
      return;
    }
    next();
  };
}

// ---------------------------------------------------------------------------
// HMAC-signed webhooks
// ---------------------------------------------------------------------------

export function signWebhookPayload(secret: string, body: string): string {
  return `sha256=${createHmac('sha256', secret).update(body, 'utf8').digest('hex')}`;
}

/** Encrypts a webhook signing secret; the plaintext never leaves this call. */
export function createWebhookSecret(): { plaintext: string; encrypted: string } {
  const plaintext = `whsec_${randomBytes(24).toString('base64url')}`;
  return { plaintext, encrypted: encryptApiKey(plaintext) };
}

export function webhookView(row: DeveloperWebhookRow) {
  let events: string[] = [];
  try {
    const parsed = JSON.parse(row.events) as unknown;
    if (Array.isArray(parsed)) events = parsed.filter((entry): entry is string => typeof entry === 'string');
  } catch {
    events = [];
  }
  return {
    id: row.id,
    url: row.url,
    events,
    is_enabled: row.is_enabled === 1,
    last_status: row.last_status ?? null,
    last_error: row.last_error ?? null,
    last_delivery_at: row.last_delivery_at ?? null,
    created_at: row.created_at,
  };
}

export interface WebhookEventPayload {
  id: string;
  event: string;
  created_at: string;
  data: Record<string, unknown>;
}

/**
 * Delivers an event to every enabled webhook. Failures are recorded on the
 * webhook row and never fail the API request that triggered them.
 */
export async function deliverDeveloperWebhooks(input: {
  userId: string;
  event: string;
  data: Record<string, unknown>;
}): Promise<void> {
  const hooks = listEnabledWebhooksForEvent(input.userId, input.event);
  if (hooks.length === 0) return;

  const payload: WebhookEventPayload = {
    id: randomBytes(12).toString('hex'),
    event: input.event,
    created_at: new Date().toISOString(),
    data: input.data,
  };
  const body = JSON.stringify(payload);

  await Promise.all(
    hooks.map(async (hook) => {
      try {
        const secret = decryptApiKey(hook.secret_encrypted);
        const result = await fetchPublicRequest(hook.url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'X-Chatbot-Event': input.event,
            'X-Chatbot-Signature': signWebhookPayload(secret, body),
          },
          body,
          timeoutMs: 8_000,
        });
        updateWebhookDelivery({
          id: hook.id,
          userId: input.userId,
          status: result.status,
          ...(result.ok ? {} : { error: `HTTP ${result.status}` }),
        });
        if (!result.ok) {
          logApplication({
            level: 'warn',
            scope: 'developer.webhook',
            message: `Webhook ${hook.id} answered HTTP ${result.status}`,
          });
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : 'Webhook delivery failed';
        updateWebhookDelivery({ id: hook.id, userId: input.userId, error: message });
        logApplication({
          level: 'warn',
          scope: 'developer.webhook',
          message,
          metadata: { webhookId: hook.id, event: input.event },
        });
      }
    }),
  );
}

// ---------------------------------------------------------------------------
// Custom tool execution
// ---------------------------------------------------------------------------

export function validateToolArguments(
  schemaRaw: string,
  args: Record<string, unknown>,
): string | null {
  let schema: Record<string, unknown>;
  try {
    const parsed = JSON.parse(schemaRaw) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return 'The stored parameter schema is not an object';
    }
    schema = parsed as Record<string, unknown>;
  } catch {
    return 'The stored parameter schema is not valid JSON';
  }

  const properties =
    typeof schema['properties'] === 'object' && schema['properties'] !== null
      ? (schema['properties'] as Record<string, unknown>)
      : {};
  const required = Array.isArray(schema['required'])
    ? schema['required'].filter((entry): entry is string => typeof entry === 'string')
    : [];
  for (const key of required) {
    if (args[key] === undefined || args[key] === null || args[key] === '') {
      return `Missing required parameter "${key}"`;
    }
  }
  for (const [key, definition] of Object.entries(properties)) {
    if (args[key] === undefined) continue;
    if (typeof definition !== 'object' || definition === null) continue;
    const expected = (definition as Record<string, unknown>)['type'];
    const actual = Array.isArray(args[key]) ? 'array' : typeof args[key];
    if (
      typeof expected === 'string' &&
      expected !== actual &&
      !(expected === 'number' && actual === 'number') &&
      !(expected === 'integer' && actual === 'number')
    ) {
      return `Parameter "${key}" must be ${expected}`;
    }
  }
  return null;
}

export interface ToolExecutionResult {
  tool: string;
  status: number;
  result: unknown;
}

export async function executeDeveloperTool(input: {
  tool: DeveloperToolRow;
  arguments: Record<string, unknown>;
}): Promise<ToolExecutionResult> {
  if (input.tool.is_enabled !== 1) {
    throw new HttpError(403, 'This tool is disabled', { code: 'tool_disabled' });
  }
  const validation = validateToolArguments(input.tool.parameters_schema, input.arguments);
  if (validation !== null) throw badRequest(validation, { code: 'invalid_tool_arguments' });

  const headers: Record<string, string> = { Accept: 'application/json' };
  if (input.tool.headers_encrypted) {
    try {
      const decrypted = decryptApiKey(input.tool.headers_encrypted);
      const parsed = JSON.parse(decrypted) as unknown;
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof value === 'string' && !/[\r\n]/.test(key)) headers[key] = value;
        }
      }
    } catch {
      throw new HttpError(409, 'This tool’s stored headers cannot be read', {
        code: 'tool_headers_corrupt',
      });
    }
  }

  let url = input.tool.endpoint_url;
  let body: string | undefined;
  if (input.tool.http_method === 'GET') {
    const query = new URLSearchParams();
    for (const [key, value] of Object.entries(input.arguments)) {
      if (value !== undefined && value !== null) query.set(key, String(value));
    }
    const separator = url.includes('?') ? '&' : '?';
    if (query.toString() !== '') url = `${url}${separator}${query.toString()}`;
  } else {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(input.arguments);
  }

  try {
    const response = await fetchPublicRequest(url, {
      method: input.tool.http_method,
      headers,
      ...(body !== undefined ? { body } : {}),
      timeoutMs: 10_000,
      maxBytes: 512 * 1024,
    });
    if (!response.ok) {
      throw new HttpError(502, `The tool endpoint answered HTTP ${response.status}`, {
        code: 'tool_upstream_error',
      });
    }
    return { tool: input.tool.name, status: response.status, result: response.json ?? response.text };
  } catch (error) {
    if (error instanceof SsrfError) {
      throw badRequest(error.message, { code: error.code });
    }
    throw error;
  }
}

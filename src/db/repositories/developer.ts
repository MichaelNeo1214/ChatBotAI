/**
 * Repository for the Public Developer API (Section 25).
 *
 * API keys are stored only as SHA-256 hashes. A key's plaintext exists once, in
 * the creation response, and is never selectable afterwards. Tools and webhooks
 * belong to exactly one developer account on every query.
 */

import { randomUUID } from 'node:crypto';
import type { SQLInputValue } from 'node:sqlite';
import { db } from '../index.ts';
import { toSqlValue } from './sql.ts';

export interface DeveloperApiKeyRow {
  id: string;
  user_id: string;
  name: string;
  key_hash: string;
  key_hint: string;
  scopes: string;
  last_used_at?: string;
  revoked_at?: string;
  created_at: string;
}

export interface DeveloperRequestLogRow {
  id: string;
  user_id: string;
  api_key_id?: string;
  method: string;
  path: string;
  status_code: number;
  latency_ms: number;
  request_id?: string;
  error?: string;
  created_at: string;
}

export interface DeveloperToolRow {
  id: string;
  user_id: string;
  name: string;
  description: string;
  endpoint_url: string;
  http_method: 'GET' | 'POST';
  headers_encrypted?: string;
  parameters_schema: string;
  permissions: string;
  is_enabled: number;
  created_at: string;
  updated_at: string;
}

export interface DeveloperWebhookRow {
  id: string;
  user_id: string;
  url: string;
  events: string;
  secret_encrypted: string;
  is_enabled: number;
  last_status?: number;
  last_error?: string;
  last_delivery_at?: string;
  created_at: string;
  updated_at: string;
}

const NOW_MS = `strftime('%Y-%m-%d %H:%M:%f', 'now')`;

// ---------------------------------------------------------------------------
// API keys
// ---------------------------------------------------------------------------

export function createDeveloperApiKey(input: {
  userId: string;
  name: string;
  keyHash: string;
  keyHint: string;
  scopes: string[];
}): DeveloperApiKeyRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO developer_api_keys (id, user_id, name, key_hash, key_hint, scopes)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(id, input.userId, input.name, input.keyHash, input.keyHint, JSON.stringify(input.scopes));
  const row = getDeveloperApiKey(id);
  if (!row) throw new Error(`Developer key ${id} vanished immediately after insert`);
  return row;
}

export function getDeveloperApiKey(id: string): DeveloperApiKeyRow | undefined {
  return db
    .prepare('SELECT * FROM developer_api_keys WHERE id = ?')
    .get(id) as unknown as DeveloperApiKeyRow | undefined;
}

export function findDeveloperApiKeyByHash(keyHash: string): DeveloperApiKeyRow | undefined {
  return db
    .prepare('SELECT * FROM developer_api_keys WHERE key_hash = ?')
    .get(keyHash) as unknown as DeveloperApiKeyRow | undefined;
}

export function listDeveloperApiKeys(userId: string): DeveloperApiKeyRow[] {
  return db
    .prepare('SELECT * FROM developer_api_keys WHERE user_id = ? ORDER BY created_at DESC')
    .all(userId) as unknown as DeveloperApiKeyRow[];
}

export function revokeDeveloperApiKey(id: string, userId: string): boolean {
  return (
    db
      .prepare(
        `UPDATE developer_api_keys SET revoked_at = ${NOW_MS}
         WHERE id = ? AND user_id = ? AND revoked_at IS NULL`,
      )
      .run(id, userId).changes > 0
  );
}

export function touchDeveloperApiKey(id: string): void {
  db.prepare(
    `UPDATE developer_api_keys SET last_used_at = ${NOW_MS} WHERE id = ?`,
  ).run(id);
}

// ---------------------------------------------------------------------------
// Request / error logs
// ---------------------------------------------------------------------------

export function addDeveloperRequestLog(input: {
  userId: string;
  apiKeyId?: string;
  method: string;
  path: string;
  statusCode: number;
  latencyMs: number;
  requestId?: string;
  error?: string;
}): void {
  db.prepare(
    `INSERT INTO developer_request_logs
       (id, user_id, api_key_id, method, path, status_code, latency_ms, request_id, error)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    randomUUID(),
    input.userId,
    input.apiKeyId ?? null,
    input.method,
    input.path.slice(0, 500),
    input.statusCode,
    Math.max(0, Math.trunc(input.latencyMs)),
    input.requestId ?? null,
    input.error?.slice(0, 1000) ?? null,
  );
}

export function listDeveloperRequestLogs(input: {
  userId: string;
  limit?: number;
  offset?: number;
  errorsOnly?: boolean;
}): DeveloperRequestLogRow[] {
  let sql = 'SELECT * FROM developer_request_logs WHERE user_id = ?';
  const params: SQLInputValue[] = [input.userId];
  if (input.errorsOnly) sql += ' AND status_code >= 400';
  sql += ' ORDER BY created_at DESC LIMIT ? OFFSET ?';
  params.push(input.limit ?? 100, input.offset ?? 0);
  return db.prepare(sql).all(...params) as unknown as DeveloperRequestLogRow[];
}

export function developerUsageSummary(userId: string) {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS requests,
              COALESCE(SUM(CASE WHEN status_code >= 400 THEN 1 ELSE 0 END), 0) AS errors,
              COALESCE(AVG(latency_ms), 0) AS avg_latency_ms
       FROM developer_request_logs WHERE user_id = ?`,
    )
    .get(userId) as Record<string, unknown> | undefined;
  const keys = db
    .prepare(
      `SELECT COUNT(*) AS total,
              COALESCE(SUM(CASE WHEN revoked_at IS NULL THEN 1 ELSE 0 END), 0) AS active
       FROM developer_api_keys WHERE user_id = ?`,
    )
    .get(userId) as Record<string, unknown> | undefined;
  return {
    requests: Number(row?.['requests'] ?? 0),
    errors: Number(row?.['errors'] ?? 0),
    avg_latency_ms: Math.round(Number(row?.['avg_latency_ms'] ?? 0)),
    total_keys: Number(keys?.['total'] ?? 0),
    active_keys: Number(keys?.['active'] ?? 0),
    quota: { requests_per_minute: 60, daily_requests: 10_000 },
  };
}

// ---------------------------------------------------------------------------
// Custom tools
// ---------------------------------------------------------------------------

export function createDeveloperTool(input: {
  userId: string;
  name: string;
  description: string;
  endpointUrl: string;
  httpMethod: 'GET' | 'POST';
  headersEncrypted?: string;
  parametersSchema: string;
  permissions: string[];
}): DeveloperToolRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO developer_tools
       (id, user_id, name, description, endpoint_url, http_method, headers_encrypted,
        parameters_schema, permissions)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.userId,
    input.name,
    input.description,
    input.endpointUrl,
    input.httpMethod,
    input.headersEncrypted ?? null,
    input.parametersSchema,
    JSON.stringify(input.permissions),
  );
  const row = getDeveloperTool(id, input.userId);
  if (!row) throw new Error(`Developer tool ${id} vanished immediately after insert`);
  return row;
}

export function getDeveloperTool(id: string, userId: string): DeveloperToolRow | undefined {
  return db
    .prepare('SELECT * FROM developer_tools WHERE id = ? AND user_id = ?')
    .get(id, userId) as unknown as DeveloperToolRow | undefined;
}

export function getDeveloperToolByName(
  userId: string,
  name: string,
): DeveloperToolRow | undefined {
  return db
    .prepare('SELECT * FROM developer_tools WHERE user_id = ? AND name = ?')
    .get(userId, name) as unknown as DeveloperToolRow | undefined;
}

export function listDeveloperTools(userId: string): DeveloperToolRow[] {
  return db
    .prepare('SELECT * FROM developer_tools WHERE user_id = ? ORDER BY created_at DESC')
    .all(userId) as unknown as DeveloperToolRow[];
}

export function updateDeveloperTool(
  id: string,
  userId: string,
  fields: Partial<{
    description: string;
    endpoint_url: string;
    http_method: 'GET' | 'POST';
    headers_encrypted: string | null;
    parameters_schema: string;
    permissions: string[];
    is_enabled: boolean | number;
  }>,
): boolean {
  const sets: string[] = [];
  const values: SQLInputValue[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    sets.push(`${key} = ?`);
    values.push(key === 'permissions' ? JSON.stringify(value) : toSqlValue(value));
  }
  if (sets.length === 0) return false;
  sets.push(`updated_at = ${NOW_MS}`);
  values.push(id, userId);
  return (
    db
      .prepare(`UPDATE developer_tools SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`)
      .run(...values).changes > 0
  );
}

export function deleteDeveloperTool(id: string, userId: string): boolean {
  return (
    db
      .prepare('DELETE FROM developer_tools WHERE id = ? AND user_id = ?')
      .run(id, userId).changes > 0
  );
}

// ---------------------------------------------------------------------------
// Webhooks
// ---------------------------------------------------------------------------

export function createDeveloperWebhook(input: {
  userId: string;
  url: string;
  events: string[];
  secretEncrypted: string;
}): DeveloperWebhookRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO developer_webhooks (id, user_id, url, events, secret_encrypted)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(id, input.userId, input.url, JSON.stringify(input.events), input.secretEncrypted);
  const row = getDeveloperWebhook(id, input.userId);
  if (!row) throw new Error(`Developer webhook ${id} vanished immediately after insert`);
  return row;
}

export function getDeveloperWebhook(id: string, userId: string): DeveloperWebhookRow | undefined {
  return db
    .prepare('SELECT * FROM developer_webhooks WHERE id = ? AND user_id = ?')
    .get(id, userId) as unknown as DeveloperWebhookRow | undefined;
}

export function listDeveloperWebhooks(userId: string): DeveloperWebhookRow[] {
  return db
    .prepare('SELECT * FROM developer_webhooks WHERE user_id = ? ORDER BY created_at DESC')
    .all(userId) as unknown as DeveloperWebhookRow[];
}

export function listEnabledWebhooksForEvent(
  userId: string,
  event: string,
): DeveloperWebhookRow[] {
  const rows = db
    .prepare('SELECT * FROM developer_webhooks WHERE user_id = ? AND is_enabled = 1')
    .all(userId) as unknown as DeveloperWebhookRow[];
  return rows.filter((row) => {
    try {
      const events = JSON.parse(row.events) as unknown;
      return Array.isArray(events) && (events.includes(event) || events.includes('*'));
    } catch {
      return false;
    }
  });
}

export function updateWebhookDelivery(input: {
  id: string;
  userId: string;
  status?: number;
  error?: string;
}): void {
  db.prepare(
    `UPDATE developer_webhooks
     SET last_status = ?, last_error = ?, last_delivery_at = ${NOW_MS}, updated_at = ${NOW_MS}
     WHERE id = ? AND user_id = ?`,
  ).run(input.status ?? null, input.error?.slice(0, 1000) ?? null, input.id, input.userId);
}

export function deleteDeveloperWebhook(id: string, userId: string): boolean {
  return (
    db
      .prepare('DELETE FROM developer_webhooks WHERE id = ? AND user_id = ?')
      .run(id, userId).changes > 0
  );
}

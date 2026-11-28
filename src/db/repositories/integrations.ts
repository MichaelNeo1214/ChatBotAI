/**
 * User integrations (Section 18).
 *
 * One row per provider and account. The repository never decrypts anything:
 * it stores the ciphertext it is given and returns it unchanged, so the only
 * place a token becomes plaintext is the OAuth/action service that needs it.
 *
 * Every read and write is narrowed by `user_id`; a foreign integration id is
 * indistinguishable from a missing one.
 */

import { randomUUID } from 'node:crypto';
import type { SQLInputValue } from 'node:sqlite';
import { db } from '../index.ts';
import { toSqlValue } from './sql.ts';

const NOW_MS = `strftime('%Y-%m-%d %H:%M:%f', 'now')`;

export type IntegrationAuthType = 'oauth2' | 'api_key' | 'webhook' | 'none';
export type IntegrationStatus = 'connected' | 'pending' | 'error' | 'revoked';

export interface IntegrationRow {
  id: string;
  user_id: string;
  provider: string;
  auth_type: IntegrationAuthType;
  account_label: string | null;
  status: IntegrationStatus;
  scopes: string;
  allowed_resources: string;
  config: string;
  encrypted_access_token: string | null;
  encrypted_refresh_token: string | null;
  encrypted_credentials: string | null;
  token_expires_at: string | null;
  last_sync_at: string | null;
  last_refresh_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface IntegrationLogRow {
  id: string;
  integration_id: string;
  user_id: string;
  action: string;
  status: 'ok' | 'error';
  detail: string;
  created_at: string;
}

export function listIntegrations(userId: string): IntegrationRow[] {
  return db
    .prepare(`SELECT * FROM user_integrations WHERE user_id = ? ORDER BY created_at ASC`)
    .all(userId) as unknown as IntegrationRow[];
}

export function getIntegration(id: string, userId: string): IntegrationRow | undefined {
  return db
    .prepare(`SELECT * FROM user_integrations WHERE id = ? AND user_id = ?`)
    .get(id, userId) as unknown as IntegrationRow | undefined;
}

export function getIntegrationByProvider(
  userId: string,
  provider: string,
): IntegrationRow | undefined {
  return db
    .prepare(`SELECT * FROM user_integrations WHERE user_id = ? AND provider = ?`)
    .get(userId, provider) as unknown as IntegrationRow | undefined;
}

export function createIntegration(input: {
  userId: string;
  provider: string;
  authType: IntegrationAuthType;
  accountLabel?: string | null;
  status?: IntegrationStatus;
  scopes?: string[];
  allowedResources?: string[];
  config?: Record<string, unknown>;
  encryptedAccessToken?: string | null;
  encryptedRefreshToken?: string | null;
  encryptedCredentials?: string | null;
  tokenExpiresAt?: string | null;
}): IntegrationRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO user_integrations
       (id, user_id, provider, auth_type, account_label, status, scopes,
        allowed_resources, config, encrypted_access_token, encrypted_refresh_token,
        encrypted_credentials, token_expires_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.userId,
    input.provider,
    input.authType,
    input.accountLabel ?? null,
    input.status ?? 'connected',
    JSON.stringify(input.scopes ?? []),
    JSON.stringify(input.allowedResources ?? []),
    JSON.stringify(input.config ?? {}),
    input.encryptedAccessToken ?? null,
    input.encryptedRefreshToken ?? null,
    input.encryptedCredentials ?? null,
    input.tokenExpiresAt ?? null,
  );
  const row = getIntegration(id, input.userId);
  if (!row) throw new Error(`Integration ${id} vanished immediately after insert`);
  return row;
}

export interface IntegrationUpdate {
  accountLabel?: string | null;
  status?: IntegrationStatus;
  scopes?: string[];
  allowedResources?: string[];
  config?: Record<string, unknown>;
  encryptedAccessToken?: string | null;
  encryptedRefreshToken?: string | null;
  encryptedCredentials?: string | null;
  tokenExpiresAt?: string | null;
  lastSyncAt?: string | null;
  lastRefreshAt?: string | null;
  lastError?: string | null;
}

const COLUMNS: Record<keyof IntegrationUpdate, string> = {
  accountLabel: 'account_label',
  status: 'status',
  scopes: 'scopes',
  allowedResources: 'allowed_resources',
  config: 'config',
  encryptedAccessToken: 'encrypted_access_token',
  encryptedRefreshToken: 'encrypted_refresh_token',
  encryptedCredentials: 'encrypted_credentials',
  tokenExpiresAt: 'token_expires_at',
  lastSyncAt: 'last_sync_at',
  lastRefreshAt: 'last_refresh_at',
  lastError: 'last_error',
};

const JSON_FIELDS = new Set<keyof IntegrationUpdate>(['scopes', 'allowedResources', 'config']);

export function updateIntegration(
  id: string,
  userId: string,
  fields: IntegrationUpdate,
): IntegrationRow | undefined {
  const sets: string[] = [];
  const params: SQLInputValue[] = [];
  for (const key of Object.keys(COLUMNS) as Array<keyof IntegrationUpdate>) {
    const value = fields[key];
    if (value === undefined) continue;
    sets.push(`${COLUMNS[key]} = ?`);
    params.push(JSON_FIELDS.has(key) ? JSON.stringify(value) : toSqlValue(value));
  }
  if (sets.length === 0) return getIntegration(id, userId);
  sets.push(`updated_at = ${NOW_MS}`);
  params.push(id, userId);
  db.prepare(`UPDATE user_integrations SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`).run(
    ...params,
  );
  return getIntegration(id, userId);
}

/** Removes the row and therefore every encrypted credential in it. */
export function deleteIntegration(id: string, userId: string): boolean {
  return (
    db
      .prepare(`DELETE FROM user_integrations WHERE id = ? AND user_id = ?`)
      .run(id, userId).changes > 0
  );
}

/** Keeps the row for its audit trail but forgets every secret it held. */
export function revokeIntegrationTokens(id: string, userId: string): boolean {
  const result = db
    .prepare(
      `UPDATE user_integrations
          SET status = 'revoked', encrypted_access_token = NULL, encrypted_refresh_token = NULL,
              encrypted_credentials = NULL, token_expires_at = NULL, updated_at = ${NOW_MS}
        WHERE id = ? AND user_id = ?`,
    )
    .run(id, userId);
  return result.changes > 0;
}

export function addIntegrationLog(input: {
  integrationId: string;
  userId: string;
  action: string;
  status?: 'ok' | 'error';
  detail?: Record<string, unknown>;
}): IntegrationLogRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO integration_logs (id, integration_id, user_id, action, status, detail)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.integrationId,
    input.userId,
    input.action,
    input.status ?? 'ok',
    JSON.stringify(input.detail ?? {}),
  );
  const row = db
    .prepare(`SELECT * FROM integration_logs WHERE id = ?`)
    .get(id) as unknown as IntegrationLogRow | undefined;
  if (!row) throw new Error(`Integration log ${id} vanished immediately after insert`);
  return row;
}

export function listIntegrationLogs(
  integrationId: string,
  userId: string,
  limit = 50,
): IntegrationLogRow[] {
  return db
    .prepare(
      `SELECT * FROM integration_logs
        WHERE integration_id = ? AND user_id = ?
        ORDER BY created_at DESC LIMIT ?`,
    )
    .all(integrationId, userId, limit) as unknown as IntegrationLogRow[];
}

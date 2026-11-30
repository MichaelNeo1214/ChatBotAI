/**
 * OAuth2 authorization-code flow for integrations (Section 18.2).
 *
 * Design points that matter:
 *
 *   - `state` is a single-use, 10-minute random value bound to the account and
 *     provider that started the flow. A callback with someone else's state is
 *     rejected before any token is exchanged.
 *   - An unset client id is a development convenience only. In production a
 *     missing integration client id is a 503, never a silently broken flow.
 *   - PKCE (S256) is used even for confidential clients.
 *   - Tokens are encrypted before they touch SQLite and are refreshed in place
 *     when they are within a minute of expiry.
 */

import { createHash, randomBytes } from 'node:crypto';
import { config } from '../../config.ts';
import {
  getIntegration,
  updateIntegration,
  type IntegrationRow,
} from '../../db/repositories/integrations.ts';
import { HttpError } from '../../middleware/errors.ts';
import { decryptApiKey, encryptApiKey } from '../../security/byok.ts';
import {
  getProvider,
  resolveScopes,
  type IntegrationProvider,
} from './providers.ts';

const STATE_TTL_MS = 10 * 60 * 1000;

interface PendingState {
  provider: string;
  userId: string;
  scopes: string[];
  codeVerifier: string;
  createdAt: number;
}

const pending = new Map<string, PendingState>();

function purgeExpired(now = Date.now()): void {
  for (const [state, entry] of pending) {
    if (now - entry.createdAt > STATE_TTL_MS) pending.delete(state);
  }
}

/** Test seam: forget every in-flight authorization. */
export function resetOAuthState(): void {
  pending.clear();
}

function clientEnvironment(provider: IntegrationProvider): {
  clientId: string;
  clientSecret: string;
  authorizeUrl: string;
  tokenUrl: string;
} {
  const key = provider.id.toUpperCase();
  const clientId =
    process.env[`INTEGRATION_${key}_CLIENT_ID`] ??
    process.env['INTEGRATION_OAUTH_CLIENT_ID'] ??
    '';
  const clientSecret =
    process.env[`INTEGRATION_${key}_CLIENT_SECRET`] ??
    process.env['INTEGRATION_OAUTH_CLIENT_SECRET'] ??
    '';

  if ((clientId === '' || clientSecret === '') && config.env === 'production') {
    throw new HttpError(503, `${provider.name} is not configured on this deployment.`, {
      code: 'integration_not_configured',
    });
  }

  return {
    clientId: clientId === '' ? 'chatbotai-development' : clientId,
    clientSecret: clientSecret === '' ? 'chatbotai-development-secret' : clientSecret,
    authorizeUrl: process.env[`INTEGRATION_${key}_AUTHORIZE_URL`] ?? provider.authorizeUrl ?? '',
    tokenUrl: process.env[`INTEGRATION_${key}_TOKEN_URL`] ?? provider.tokenUrl ?? '',
  };
}

/** Canonical public origin; a caller's Host header never chooses it. */
export function integrationBaseUrl(): string {
  const configured = process.env['APP_BASE_URL'];
  if (configured !== undefined && configured !== '') return configured.replace(/\/+$/, '');
  return (config.corsOrigins[0] ?? 'http://localhost:3000').replace(/\/+$/, '');
}

export function redirectUriFor(provider: string): string {
  return `${integrationBaseUrl()}/api/integrations/${provider}/oauth/callback`;
}

function pkcePair(): { verifier: string; challenge: string } {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  return { verifier, challenge };
}

export interface OAuthStart {
  provider: string;
  authorizationUrl: string;
  state: string;
  expiresAt: string;
  scopes: string[];
}

export function startOAuth(input: {
  providerId: string;
  userId: string;
  requestedScopes?: unknown;
}): OAuthStart {
  const provider = getProvider(input.providerId);
  if (provider === undefined) {
    throw new HttpError(404, 'Unknown integration provider', { code: 'unknown_provider' });
  }
  if (provider.authType !== 'oauth2') {
    throw new HttpError(400, `${provider.name} connects with a token, not OAuth.`, {
      code: 'oauth_not_supported',
    });
  }

  const env = clientEnvironment(provider);
  if (env.authorizeUrl === '' || env.tokenUrl === '') {
    throw new HttpError(503, `${provider.name} has no OAuth endpoint configured.`, {
      code: 'integration_not_configured',
    });
  }

  purgeExpired();
  const state = randomBytes(24).toString('base64url');
  const scopes = resolveScopes(provider, input.requestedScopes);
  const { verifier, challenge } = pkcePair();
  pending.set(state, {
    provider: provider.id,
    userId: input.userId,
    scopes,
    codeVerifier: verifier,
    createdAt: Date.now(),
  });

  const url = new URL(env.authorizeUrl);
  url.searchParams.set('client_id', env.clientId);
  url.searchParams.set('redirect_uri', redirectUriFor(provider.id));
  url.searchParams.set('response_type', 'code');
  url.searchParams.set('state', state);
  url.searchParams.set('scope', scopes.join(' '));
  url.searchParams.set('code_challenge', challenge);
  url.searchParams.set('code_challenge_method', 'S256');

  return {
    provider: provider.id,
    authorizationUrl: url.toString(),
    state,
    expiresAt: new Date(Date.now() + STATE_TTL_MS).toISOString(),
    scopes,
  };
}

interface TokenResponse {
  access_token?: unknown;
  refresh_token?: unknown;
  expires_in?: unknown;
  scope?: unknown;
  error?: unknown;
  error_description?: unknown;
}

async function postToken(tokenUrl: string, body: URLSearchParams): Promise<TokenResponse> {
  let response: Response;
  try {
    response = await fetch(tokenUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body,
    });
  } catch (error) {
    throw new HttpError(
      502,
      `The provider could not be reached: ${error instanceof Error ? error.message : 'network error'}`,
      { code: 'oauth_unreachable' },
    );
  }

  const text = await response.text();
  const contentType = response.headers.get('content-type') ?? '';
  let parsed: TokenResponse | null = null;
  if (contentType.includes('application/json') || text.trim().startsWith('{')) {
    try {
      parsed = JSON.parse(text) as TokenResponse;
    } catch {
      parsed = null;
    }
  } else if (text.includes('=')) {
    parsed = Object.fromEntries(new URLSearchParams(text)) as TokenResponse;
  }

  if (!response.ok || parsed === null || typeof parsed.access_token !== 'string') {
    const message =
      typeof parsed?.error_description === 'string'
        ? parsed.error_description
        : typeof parsed?.error === 'string'
          ? parsed.error
          : `token endpoint answered HTTP ${response.status}`;
    throw new HttpError(502, `OAuth exchange failed: ${message}`, {
      code: 'oauth_exchange_failed',
    });
  }
  return parsed;
}

function expiresAtFrom(expiresIn: unknown): string | null {
  if (typeof expiresIn !== 'number' && typeof expiresIn !== 'string') return null;
  const seconds = Number(expiresIn);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  return new Date(Date.now() + seconds * 1000).toISOString().replace('T', ' ').replace('Z', '');
}

function scopesFrom(entry: TokenResponse, fallback: string[]): string[] {
  if (typeof entry.scope === 'string' && entry.scope.trim() !== '') {
    return entry.scope.split(/[\s,]+/).filter(Boolean);
  }
  return fallback;
}

export interface OAuthCompletion {
  userId: string;
  integration: IntegrationRow;
}

export async function completeOAuth(input: {
  providerId: string;
  code: unknown;
  state: unknown;
}): Promise<OAuthCompletion> {
  if (typeof input.state !== 'string' || input.state === '') {
    throw new HttpError(400, 'Missing OAuth state', { code: 'oauth_state_invalid' });
  }
  if (typeof input.code !== 'string' || input.code === '') {
    throw new HttpError(400, 'Missing OAuth code', { code: 'oauth_code_missing' });
  }

  purgeExpired();
  const entry = pending.get(input.state);
  if (entry === undefined || entry.provider !== input.providerId) {
    throw new HttpError(400, 'That sign-in link is invalid or has expired.', {
      code: 'oauth_state_invalid',
    });
  }
  // Single use: consume before the network call so a replay cannot race it.
  pending.delete(input.state);

  const provider = getProvider(entry.provider);
  if (provider === undefined) {
    throw new HttpError(404, 'Unknown integration provider', { code: 'unknown_provider' });
  }
  const env = clientEnvironment(provider);

  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code: input.code,
    client_id: env.clientId,
    client_secret: env.clientSecret,
    redirect_uri: redirectUriFor(provider.id),
    code_verifier: entry.codeVerifier,
  });
  const token = await postToken(env.tokenUrl, body);

  const encryptedAccess = encryptApiKey(String(token.access_token));
  const encryptedRefresh =
    typeof token.refresh_token === 'string' && token.refresh_token !== ''
      ? encryptApiKey(token.refresh_token)
      : null;
  const scopes = scopesFrom(token, entry.scopes);
  const expiresAt = expiresAtFrom(token.expires_in);

  const { createIntegration, getIntegrationByProvider } = await import(
    '../../db/repositories/integrations.ts'
  );
  const existing = getIntegrationByProvider(entry.userId, provider.id);
  const row =
    existing === undefined
      ? createIntegration({
          userId: entry.userId,
          provider: provider.id,
          authType: 'oauth2',
          accountLabel: provider.name,
          status: 'connected',
          scopes,
          encryptedAccessToken: encryptedAccess,
          encryptedRefreshToken: encryptedRefresh,
          tokenExpiresAt: expiresAt,
        })
      : updateIntegration(existing.id, entry.userId, {
          status: 'connected',
          scopes,
          encryptedAccessToken: encryptedAccess,
          encryptedRefreshToken: encryptedRefresh,
          tokenExpiresAt: expiresAt,
          lastError: null,
          lastRefreshAt: new Date().toISOString().replace('T', ' ').replace('Z', ''),
        });

  if (row === undefined) throw new HttpError(500, 'The connection could not be saved.');
  return { userId: entry.userId, integration: row };
}

function parseSqliteDate(value: string | null): number {
  if (value === null) return 0;
  const parsed = Date.parse(value.includes('T') ? value : value.replace(' ', 'T') + 'Z');
  return Number.isNaN(parsed) ? 0 : parsed;
}

export function tokenNeedsRefresh(integration: IntegrationRow, now = Date.now()): boolean {
  if (integration.encrypted_access_token === null) return true;
  if (integration.token_expires_at === null) return false;
  return parseSqliteDate(integration.token_expires_at) - now < 60_000;
}

/**
 * Returns a usable access token, refreshing first when it is expired.
 * The plaintext exists only in this call's stack frame.
 */
export async function getValidAccessToken(
  integration: IntegrationRow,
  userId: string,
): Promise<string> {
  if (!tokenNeedsRefresh(integration)) {
    if (integration.encrypted_access_token === null) {
      throw new HttpError(409, 'This connection has no access token.', {
        code: 'integration_token_missing',
      });
    }
    return decryptApiKey(integration.encrypted_access_token);
  }
  return refreshIntegration(integration, userId);
}

export async function refreshIntegration(
  integration: IntegrationRow,
  userId: string,
): Promise<string> {
  const provider = getProvider(integration.provider);
  if (provider === undefined) {
    throw new HttpError(404, 'Unknown integration provider', { code: 'unknown_provider' });
  }
  if (integration.encrypted_refresh_token === null) {
    updateIntegration(integration.id, userId, {
      status: 'error',
      lastError: 'The access token expired and no refresh token was issued. Reconnect the account.',
    });
    throw new HttpError(409, 'This connection expired. Reconnect the account to continue.', {
      code: 'integration_reconnect_required',
    });
  }

  const env = clientEnvironment(provider);
  const refreshToken = decryptApiKey(integration.encrypted_refresh_token);
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    refresh_token: refreshToken,
    client_id: env.clientId,
    client_secret: env.clientSecret,
  });

  try {
    const token = await postToken(env.tokenUrl, body);
    const encryptedAccess = encryptApiKey(String(token.access_token));
    const encryptedRefresh =
      typeof token.refresh_token === 'string' && token.refresh_token !== ''
        ? encryptApiKey(token.refresh_token)
        : integration.encrypted_refresh_token;
    const nowSql = new Date().toISOString().replace('T', ' ').replace('Z', '');
    updateIntegration(integration.id, userId, {
      status: 'connected',
      encryptedAccessToken: encryptedAccess,
      encryptedRefreshToken: encryptedRefresh,
      tokenExpiresAt: expiresAtFrom(token.expires_in),
      lastRefreshAt: nowSql,
      lastError: null,
    });
    return String(token.access_token);
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Token refresh failed';
    updateIntegration(integration.id, userId, { status: 'error', lastError: message });
    throw error;
  }
}

export function getIntegrationForUser(id: string, userId: string): IntegrationRow {
  const row = getIntegration(id, userId);
  if (row === undefined) throw new HttpError(404, 'Connection not found');
  return row;
}

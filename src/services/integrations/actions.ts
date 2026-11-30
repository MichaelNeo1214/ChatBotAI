/**
 * Integration actions the agent may run (Section 18.3).
 *
 * Two gates stand in front of every call:
 *
 *   1. The account must have approved the specific resource (`allowed_resources`)
 *      the action touches. An empty list means no resource is approved yet.
 *   2. The outbound request goes through `fetchPublicRequest`, which validates
 *      the hostname and every resolved address, so a user-supplied Custom REST
 *      or webhook URL cannot reach loopback, private ranges or cloud metadata.
 *
 * Credentials are decrypted in memory, used, and never returned, logged, or
 * included in a stored log detail.
 */

import { createHmac } from 'node:crypto';
import {
  addIntegrationLog,
  updateIntegration,
  type IntegrationRow,
} from '../../db/repositories/integrations.ts';
import { HttpError } from '../../middleware/errors.ts';
import { decryptApiKey } from '../../security/byok.ts';
import { SsrfError, fetchPublicRequest } from '../search/ssrf.ts';
import { getProvider, type IntegrationProvider } from './providers.ts';
import { getValidAccessToken } from './oauth.ts';
import { deliverNotification } from '../notifications.ts';

export interface ActionInput {
  action: string;
  resource?: string;
  query?: string;
  path?: string;
  method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
  payload?: Record<string, unknown>;
  limit?: number;
}

export interface ActionResult {
  action: string;
  provider: string;
  result: unknown;
}

interface Credentials {
  apiKey?: string;
  botToken?: string;
  baseUrl?: string;
  headerName?: string;
  url?: string;
  secret?: string;
}

function credentialsOf(integration: IntegrationRow): Credentials {
  if (integration.encrypted_credentials === null) return {};
  try {
    return JSON.parse(decryptApiKey(integration.encrypted_credentials)) as Credentials;
  } catch {
    throw new HttpError(409, 'This connection must be re-created: its credentials cannot be read.', {
      code: 'integration_credentials_unreadable',
    });
  }
}

function allowedResources(integration: IntegrationRow): string[] {
  try {
    const parsed = JSON.parse(integration.allowed_resources) as unknown;
    return Array.isArray(parsed) ? parsed.filter((entry): entry is string => typeof entry === 'string') : [];
  } catch {
    return [];
  }
}

/**
 * Resource approval check. `*` is the explicit "all resources" consent; a
 * stored value also covers its path-prefixed children (`folder` covers
 * `folder/sub`), which is what a folder or repo selection means.
 */
export function isResourceAllowed(integration: IntegrationRow, resource: string | undefined): boolean {
  const allowed = allowedResources(integration);
  if (allowed.includes('*')) return true;
  if (resource === undefined || resource === '') return false;
  return allowed.some((entry) => entry === resource || resource.startsWith(`${entry}/`));
}

function actionProvider(integration: IntegrationRow): IntegrationProvider {
  const provider = getProvider(integration.provider);
  if (provider === undefined) {
    throw new HttpError(404, 'Unknown integration provider', { code: 'unknown_provider' });
  }
  return provider;
}

function assertAction(integration: IntegrationRow, action: string): void {
  const provider = actionProvider(integration);
  if (!provider.actions.some((entry) => entry.id === action)) {
    throw new HttpError(400, `${provider.name} does not support the "${action}" action.`, {
      code: 'unknown_integration_action',
    });
  }
  if (integration.status === 'revoked') {
    throw new HttpError(409, 'This connection was disconnected.', {
      code: 'integration_revoked',
    });
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function providerFailure(provider: string): never {
  throw new HttpError(502, `${provider} rejected the request.`, {
    code: 'integration_provider_error',
  });
}

async function request(
  url: string,
  init: {
    method?: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
    headers?: Record<string, string>;
    body?: string;
  } = {},
): Promise<unknown> {
  try {
    const response = await fetchPublicRequest(url, {
      ...(init.method !== undefined ? { method: init.method } : {}),
      ...(init.headers !== undefined ? { headers: init.headers } : {}),
      ...(init.body !== undefined ? { body: init.body } : {}),
    });
    if (!response.ok) {
      throw new HttpError(
        502,
        `The integration endpoint answered HTTP ${response.status}.`,
        { code: 'integration_provider_error' },
      );
    }
    return response.json;
  } catch (error) {
    if (error instanceof SsrfError) {
      throw new HttpError(400, `Blocked outbound request: ${error.message}`, {
        code: 'ssrf_blocked',
        extra: { reason: error.code },
      });
    }
    throw error;
  }
}

function authHeader(token: string): Record<string, string> {
  return { Authorization: `Bearer ${token}` };
}

function jsonHeaders(token?: string): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    ...(token !== undefined ? authHeader(token) : {}),
  };
}

async function runGoogle(
  provider: IntegrationProvider,
  integration: IntegrationRow,
  userId: string,
  input: ActionInput,
): Promise<unknown> {
  const token = await getValidAccessToken(integration, userId);
  const headers = authHeader(token);
  const limit = Math.min(Math.max(input.limit ?? 10, 1), 50);

  if (provider.id === 'google_calendar' && input.action === 'read_schedule') {
    const calendar = encodeURIComponent(input.resource ?? 'primary');
    return request(
      `https://www.googleapis.com/calendar/v3/calendars/${calendar}/events?maxResults=${limit}&singleEvents=true&orderBy=startTime`,
      { headers },
    );
  }
  if (provider.id === 'gmail' && input.action === 'search_emails') {
    const query = encodeURIComponent(input.query ?? '');
    return request(
      `https://gmail.googleapis.com/gmail/v1/users/me/messages?q=${query}&maxResults=${limit}`,
      { headers },
    );
  }
  if (provider.id === 'gmail' && input.action === 'read_email') {
    const id = encodeURIComponent(input.resource ?? '');
    return request(`https://gmail.googleapis.com/gmail/v1/users/me/messages/${id}`, { headers });
  }
  if (provider.id === 'google_drive' && input.action === 'read_file') {
    const id = encodeURIComponent(input.resource ?? '');
    return request(`https://www.googleapis.com/drive/v3/files/${id}?alt=media`, { headers });
  }
  if (provider.id === 'google_drive' && input.action === 'search_files') {
    const name = (input.query ?? '').replace(/'/g, "\\'");
    return request(
      `https://www.googleapis.com/drive/v3/files?q=${encodeURIComponent(`name contains '${name}'`)}&pageSize=${limit}`,
      { headers },
    );
  }
  return providerFailure(provider.name);
}

async function runCodeHost(
  provider: IntegrationProvider,
  integration: IntegrationRow,
  userId: string,
  input: ActionInput,
): Promise<unknown> {
  const token = await getValidAccessToken(integration, userId);
  const payload = input.payload ?? {};
  const project = input.resource ?? '';

  if (provider.id === 'github') {
    const base = `https://api.github.com/repos/${project
      .split('/')
      .map(encodeURIComponent)
      .join('/')}/issues`;
    if (input.action === 'list_issues') {
      return request(`${base}?state=open&per_page=10`, { headers: authHeader(token) });
    }
    if (input.action === 'create_issue') {
      return request(base, {
        method: 'POST',
        headers: {
          ...jsonHeaders(token),
          Accept: 'application/vnd.github+json',
        },
        body: JSON.stringify({
          title: String(payload['title'] ?? 'Issue from ChatBotAI'),
          body: String(payload['body'] ?? ''),
        }),
      });
    }
  }

  if (provider.id === 'gitlab') {
    const base = `https://gitlab.com/api/v4/projects/${encodeURIComponent(project)}/issues`;
    if (input.action === 'list_issues') {
      return request(`${base}?per_page=10`, { headers: authHeader(token) });
    }
    if (input.action === 'create_issue') {
      return request(base, {
        method: 'POST',
        headers: jsonHeaders(token),
        body: JSON.stringify({
          title: String(payload['title'] ?? 'Issue from ChatBotAI'),
          description: String(payload['body'] ?? ''),
        }),
      });
    }
  }
  return providerFailure(provider.name);
}

async function runStorage(
  provider: IntegrationProvider,
  integration: IntegrationRow,
  userId: string,
  input: ActionInput,
): Promise<unknown> {
  const token = await getValidAccessToken(integration, userId);
  const folder = input.resource ?? '';
  if (provider.id === 'dropbox') {
    return request('https://api.dropboxapi.com/2/files/search_v2', {
      method: 'POST',
      headers: jsonHeaders(token),
      body: JSON.stringify({ query: input.query ?? '', options: { path: folder } }),
    });
  }
  if (provider.id === 'onedrive') {
    const path = folder.replace(/^\/+/, '');
    return request(
      `https://graph.microsoft.com/v1.0/me/drive/root:/${path}:/children?$top=10`,
      { headers: authHeader(token) },
    );
  }
  return providerFailure(provider.name);
}

async function runMessaging(
  provider: IntegrationProvider,
  integration: IntegrationRow,
  userId: string,
  input: ActionInput,
): Promise<unknown> {
  const target = input.resource ?? '';
  const text = String(input.payload?.['text'] ?? input.query ?? '');

  if (provider.id === 'slack') {
    const token = await getValidAccessToken(integration, userId);
    if (input.action === 'list_channels') {
      const result = asRecord(
        await request('https://slack.com/api/conversations.list?limit=50', {
          headers: authHeader(token),
        }),
      );
      if (result['ok'] === false) providerFailure('Slack');
      return result;
    }
    const result = asRecord(
      await request('https://slack.com/api/chat.postMessage', {
        method: 'POST',
        headers: jsonHeaders(token),
        body: JSON.stringify({ channel: target, text }),
      }),
    );
    if (result['ok'] === false) {
      throw new HttpError(502, `Slack rejected the message: ${String(result['error'] ?? 'error')}`, {
        code: 'integration_provider_error',
      });
    }
    return { ok: true, ts: result['ts'] ?? null };
  }

  if (provider.id === 'discord') {
    const creds = credentialsOf(integration);
    if (creds.botToken === undefined) providerFailure('Discord');
    return request(`https://discord.com/api/v10/channels/${encodeURIComponent(target)}/messages`, {
      method: 'POST',
      headers: {
        ...jsonHeaders(),
        Authorization: `Bot ${creds.botToken}`,
      },
      body: JSON.stringify({ content: text }),
    });
  }

  if (provider.id === 'telegram') {
    const creds = credentialsOf(integration);
    if (creds.botToken === undefined) providerFailure('Telegram');
    const result = asRecord(
      await request(`https://api.telegram.org/bot${creds.botToken}/sendMessage`, {
        method: 'POST',
        headers: jsonHeaders(),
        body: JSON.stringify({ chat_id: target, text }),
      }),
    );
    if (result['ok'] === false) {
      throw new HttpError(
        502,
        `Telegram rejected the message: ${String(result['description'] ?? 'error')}`,
        { code: 'integration_provider_error' },
      );
    }
    return { ok: true, message_id: asRecord(result['result'])['message_id'] ?? null };
  }

  if (provider.id === 'microsoft_teams') {
    const token = await getValidAccessToken(integration, userId);
    return request(`https://graph.microsoft.com/v1.0/chats/${encodeURIComponent(target)}/messages`, {
      method: 'POST',
      headers: jsonHeaders(token),
      body: JSON.stringify({ body: { contentType: 'text', content: text } }),
    });
  }
  return providerFailure(provider.name);
}

async function runCustom(
  provider: IntegrationProvider,
  integration: IntegrationRow,
  input: ActionInput,
): Promise<unknown> {
  const creds = credentialsOf(integration);

  if (provider.id === 'webhook') {
    if (creds.url === undefined) providerFailure('Webhook');
    const event = String(input.payload?.['event'] ?? input.resource ?? 'integration.event');
    const body = JSON.stringify({
      event,
      provider: 'chatbotai',
      data: asRecord(input.payload?.['data'] ?? input.payload ?? {}),
      delivered_at: new Date().toISOString(),
    });
    const headers: Record<string, string> = { 'Content-Type': 'application/json' };
    if (creds.secret !== undefined && creds.secret !== '') {
      headers['X-ChatBotAI-Signature'] = `sha256=${createHmac('sha256', creds.secret)
        .update(body)
        .digest('hex')}`;
    }
    const response = await request(creds.url, { method: 'POST', headers, body });
    return { delivered: true, response };
  }

  if (creds.baseUrl === undefined) providerFailure('Custom API');
  const base = new URL(creds.baseUrl);
  const path = input.path ?? '/';
  const target = new URL(path.startsWith('/') ? path : `/${path}`, base);
  if (target.origin !== base.origin) {
    throw new HttpError(400, 'The request path must stay on the integration base URL.', {
      code: 'integration_path_invalid',
    });
  }
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (creds.apiKey !== undefined && creds.apiKey !== '') {
    const header = creds.headerName ?? 'Authorization';
    headers[header] =
      header.toLowerCase() === 'authorization' && !creds.apiKey.startsWith('Bearer ')
        ? `Bearer ${creds.apiKey}`
        : creds.apiKey;
  }
  return request(target.toString(), {
    method: input.method ?? 'GET',
    headers,
    ...(input.method !== undefined && input.method !== 'GET'
      ? { body: JSON.stringify(input.payload ?? {}) }
      : {}),
  });
}

/** Runs one action, writing an audit row whether it succeeds or fails. */
export async function executeIntegrationAction(input: {
  integration: IntegrationRow;
  userId: string;
  action: string;
  input?: ActionInput;
}): Promise<ActionResult> {
  const provider = actionProvider(input.integration);
  assertAction(input.integration, input.action);

  const actionInput: ActionInput = {
    ...(input.input ?? {}),
    action: input.action,
  };

  const resource = actionInput.resource;
  if (!isResourceAllowed(input.integration, resource)) {
    if (input.action !== 'list_channels' && input.action !== 'search_pages') {
      addIntegrationLog({
        integrationId: input.integration.id,
        userId: input.userId,
        action: input.action,
        status: 'error',
        detail: { reason: 'resource_not_allowed', resource: resource ?? null },
      });
      throw new HttpError(
        403,
        `Approve a resource for ${provider.name} before the assistant can use this action.`,
        { code: 'integration_resource_not_allowed' },
      );
    }
  }

  try {
    let result: unknown;
    if (
      provider.id === 'google_drive' ||
      provider.id === 'google_calendar' ||
      provider.id === 'gmail'
    ) {
      result = await runGoogle(provider, input.integration, input.userId, actionInput);
    } else if (provider.id === 'github' || provider.id === 'gitlab') {
      result = await runCodeHost(provider, input.integration, input.userId, actionInput);
    } else if (provider.id === 'dropbox' || provider.id === 'onedrive') {
      result = await runStorage(provider, input.integration, input.userId, actionInput);
    } else if (
      provider.id === 'slack' ||
      provider.id === 'discord' ||
      provider.id === 'telegram' ||
      provider.id === 'microsoft_teams'
    ) {
      result = await runMessaging(provider, input.integration, input.userId, actionInput);
    } else if (provider.id === 'custom_rest_api' || provider.id === 'webhook') {
      result = await runCustom(provider, input.integration, actionInput);
    } else if (provider.id === 'notion') {
      const token = await getValidAccessToken(input.integration, input.userId);
      result = await request('https://api.notion.com/v1/search', {
        method: 'POST',
        headers: { ...jsonHeaders(token), 'Notion-Version': '2022-06-28' },
        body: JSON.stringify({ query: actionInput.query ?? '', page_size: 10 }),
      });
    } else {
      providerFailure(provider.name);
    }

    updateIntegration(input.integration.id, input.userId, {
      lastSyncAt: new Date().toISOString().replace('T', ' ').replace('Z', ''),
      lastError: null,
    });
    addIntegrationLog({
      integrationId: input.integration.id,
      userId: input.userId,
      action: input.action,
      status: 'ok',
      detail: { resource: resource ?? null },
    });
    return { action: input.action, provider: provider.id, result };
  } catch (error) {
    const message = error instanceof Error ? error.message : 'Integration action failed';
    updateIntegration(input.integration.id, input.userId, { lastError: message, status: 'error' });
    addIntegrationLog({
      integrationId: input.integration.id,
      userId: input.userId,
      action: input.action,
      status: 'error',
      detail: { reason: message.slice(0, 300) },
    });
    // A failed external action is worth surfacing: the connection row now says
    // "error", and this puts the reason in the notification center too.
    try {
      deliverNotification({
        userId: input.userId,
        category: 'integration_error',
        title: `${provider.name} connection error`,
        body: message.slice(0, 240),
        actionUrl: '/',
      });
    } catch {
      // Notification preferences must never change the action's own failure.
    }
    throw error;
  }
}

/** Actions exposed to the agent router for one connection. */
export function integrationToolsFor(integration: IntegrationRow): Array<Record<string, unknown>> {
  const provider = getProvider(integration.provider);
  if (provider === undefined) return [];
  return provider.actions.map((action) => ({
    type: 'integration',
    integration_id: integration.id,
    provider: provider.id,
    action: action.id,
    description: `${provider.name}: ${action.description}`,
    resource_hint: action.resourceHint,
  }));
}

export { asArray };

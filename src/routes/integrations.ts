/**
 * Integration connections (Sections 18.2 and 18.3).
 *
 *   GET    /api/integrations                          catalogue + account status
 *   GET    /api/integrations/tools                    actions available to the agent
 *   POST   /api/integrations/:provider/oauth/start    begin OAuth2
 *   GET    /api/integrations/:provider/oauth/callback complete OAuth2
 *   POST   /api/integrations/:provider/oauth/callback complete OAuth2 (fetch)
 *   POST   /api/integrations/:provider/connect        token / webhook / custom REST
 *   PATCH  /api/integrations/:id/permissions          approve resources and scopes
 *   POST   /api/integrations/:id/refresh              refresh an expiring token
 *   POST   /api/integrations/:id/disconnect           revoke and purge secrets
 *   DELETE /api/integrations/:id                      remove the connection and logs
 *   GET    /api/integrations/:id/logs                 audit trail
 *   POST   /api/integrations/:id/actions/:action      run an agent action
 *
 * The serialized connection never contains a token, secret or header value —
 * only whether credentials exist and which resources were approved.
 */

import { Router } from 'express';
import type { Request, Response } from 'express';
import {
  addIntegrationLog,
  createIntegration,
  deleteIntegration,
  getIntegration,
  getIntegrationByProvider,
  listIntegrationLogs,
  listIntegrations,
  revokeIntegrationTokens,
  updateIntegration,
  type IntegrationRow,
} from '../db/repositories/integrations.ts';
import { HttpError, badRequest } from '../middleware/errors.ts';
import { rateLimit } from '../middleware/rate-limit.ts';
import { encryptApiKey, keyHint } from '../security/byok.ts';
import { SsrfError, createHostnameGuard } from '../services/search/ssrf.ts';
import {
  executeIntegrationAction,
  integrationToolsFor,
  type ActionInput,
} from '../services/integrations/actions.ts';
import {
  completeOAuth,
  getValidAccessToken,
  refreshIntegration,
  startOAuth,
} from '../services/integrations/oauth.ts';
import {
  getProvider,
  isProviderId,
  PROVIDERS,
  providerSummary,
  resolveScopes,
  type IntegrationProvider,
} from '../services/integrations/providers.ts';

export const integrationsRouter = Router();

const LIMITER = rateLimit({
  windowMs: 60_000,
  max: 120,
  code: 'rate_limited',
  message: 'Too many integration requests. Please wait a moment.',
});
integrationsRouter.use(LIMITER);

function requireUser(req: Request): string {
  const userId = req.userId;
  if (!userId) throw new HttpError(401, 'Sign in required', { code: 'auth_required' });
  return userId;
}

function stringArray(value: unknown, field: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw badRequest(`"${field}" must be an array of strings.`);
  const strings = value.filter((entry): entry is string => typeof entry === 'string');
  if (strings.length !== value.length) {
    throw badRequest(`"${field}" must be an array of strings.`);
  }
  return [...new Set(strings.map((entry) => entry.trim()).filter((entry) => entry !== ''))].slice(
    0,
    200,
  );
}

function parseJson(value: string, fallback: unknown): unknown {
  try {
    return JSON.parse(value) as unknown;
  } catch {
    return fallback;
  }
}

/** Public shape of a connection. Secrets are replaced by a boolean. */
export function serializeIntegration(row: IntegrationRow): Record<string, unknown> {
  const provider = getProvider(row.provider);
  return {
    id: row.id,
    provider: row.provider,
    provider_name: provider?.name ?? row.provider,
    auth_type: row.auth_type,
    account_label: row.account_label,
    status: row.status,
    scopes: parseJson(row.scopes, []),
    allowed_resources: parseJson(row.allowed_resources, []),
    config: parseJson(row.config, {}),
    has_credentials: row.encrypted_credentials !== null,
    has_refresh_token: row.encrypted_refresh_token !== null,
    token_expires_at: row.token_expires_at,
    last_sync_at: row.last_sync_at,
    last_refresh_at: row.last_refresh_at,
    last_error: row.last_error,
    created_at: row.created_at,
    updated_at: row.updated_at,
    resource_label: provider?.resourceLabel ?? 'Resources',
    actions: provider?.actions ?? [],
  };
}

function requireProvider(providerId: string): IntegrationProvider {
  const provider = getProvider(providerId);
  if (provider === undefined) {
    throw new HttpError(404, 'Unknown integration provider', { code: 'unknown_provider' });
  }
  return provider;
}

function requireIntegration(id: string, userId: string): IntegrationRow {
  const row = getIntegration(id, userId);
  if (row === undefined) throw new HttpError(404, 'Connection not found');
  return row;
}

integrationsRouter.get('/', (req, res) => {
  const userId = requireUser(req);
  const rows = listIntegrations(userId);
  const byProvider = new Map(rows.map((row) => [row.provider, row]));

  res.json({
    providers: PROVIDERS.map((provider) => {
      const row = byProvider.get(provider.id);
      return {
        ...providerSummary(provider),
        connected: row !== undefined && row.status !== 'revoked',
        connection: row === undefined ? null : serializeIntegration(row),
      };
    }),
    integrations: rows.map(serializeIntegration),
  });
});

integrationsRouter.get('/tools', (req, res) => {
  const userId = requireUser(req);
  const connected = listIntegrations(userId).filter((row) => row.status === 'connected');
  const tools = connected.flatMap((row) => integrationToolsFor(row));
  res.json({ tools, count: tools.length });
});

// OAuth routes must be registered before `/:id/...` routes so a provider named
// like an id can never be mistaken for a connection.
integrationsRouter.post('/:provider/oauth/start', (req, res) => {
  const userId = requireUser(req);
  const provider = requireProvider(req.params.provider ?? '');
  const body = req.body as Record<string, unknown> | undefined;
  const start = startOAuth({
    providerId: provider.id,
    userId,
    requestedScopes: body?.['scopes'],
  });
  res.status(201).json(start);
});

function callbackHtml(ok: boolean, message: string): string {
  const payload = JSON.stringify({ source: 'chatbotai-integration', ok, message });
  return `<!doctype html><meta charset="utf-8"><title>${ok ? 'Connected' : 'Connection failed'}</title>
<body style="font-family:system-ui;padding:2rem">
<h1>${ok ? 'Connected' : 'Connection failed'}</h1><p>${message}</p>
<script>
  try { window.opener && window.opener.postMessage(${payload}, window.location.origin); } catch (e) {}
  setTimeout(function () { window.close(); }, 1200);
</script></body>`;
}

async function handleCallback(req: Request, res: Response): Promise<void> {
  const provider = requireProvider(req.params.provider ?? '');
  const source = (req.method === 'GET' ? req.query : req.body) as Record<string, unknown>;
  const wantsHtml =
    req.query['redirect'] === '1' ||
    (req.headers.accept ?? '').includes('text/html');

  try {
    const result = await completeOAuth({
      providerId: provider.id,
      code: source['code'],
      state: source['state'],
    });
    addIntegrationLog({
      integrationId: result.integration.id,
      userId: result.userId,
      action: 'oauth_connect',
      status: 'ok',
      detail: { provider: provider.id },
    });
    if (wantsHtml) {
      res.type('html').send(callbackHtml(true, `${provider.name} is connected.`));
      return;
    }
    res.json({ connected: true, integration: serializeIntegration(result.integration) });
  } catch (error) {
    if (wantsHtml && error instanceof HttpError) {
      res.status(error.status).type('html').send(callbackHtml(false, error.message));
      return;
    }
    throw error;
  }
}

integrationsRouter.get('/:provider/oauth/callback', (req, res, next) => {
  handleCallback(req, res).catch(next);
});
integrationsRouter.post('/:provider/oauth/callback', (req, res, next) => {
  handleCallback(req, res).catch(next);
});

integrationsRouter.post('/:provider/connect', async (req, res, next) => {
  try {
    const userId = requireUser(req);
    const provider = requireProvider(req.params.provider ?? '');
    if (provider.authType === 'oauth2') {
      throw badRequest(`${provider.name} must be connected with OAuth.`, {
        code: 'oauth_required',
      });
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const guard = createHostnameGuard();
    const credentials: Record<string, string> = {};

    for (const field of provider.credentialFields) {
      const raw = body[field.key];
      if (raw === undefined || raw === null || raw === '') {
        if (field.required) {
          throw badRequest(`"${field.key}" is required for ${provider.name}.`);
        }
        continue;
      }
      if (typeof raw !== 'string' || raw.length > 4096) {
        throw badRequest(`"${field.key}" must be a string under 4096 characters.`);
      }
      if (field.type === 'url') {
        try {
          const url = await guard.assertPublic(raw);
          credentials[field.key] = url.toString();
        } catch (error) {
          if (error instanceof SsrfError) {
            throw new HttpError(400, `That URL was blocked: ${error.message}`, {
              code: 'ssrf_blocked',
              extra: { reason: error.code },
            });
          }
          throw error;
        }
      } else {
        credentials[field.key] = raw.trim();
      }
    }

    if (Object.keys(credentials).length === 0) {
      throw badRequest('A connection needs at least one credential.');
    }

    const encryptedCredentials = encryptApiKey(JSON.stringify(credentials));
    const scopes = resolveScopes(provider, body['scopes']);
    const allowedResources = stringArray(body['allowed_resources'], 'allowed_resources');
    const config =
      typeof body['config'] === 'object' && body['config'] !== null
        ? (body['config'] as Record<string, unknown>)
        : {};
    const accountLabel =
      typeof body['account_label'] === 'string' && body['account_label'].trim() !== ''
        ? body['account_label'].trim().slice(0, 120)
        : provider.name;

    const existing = getIntegrationByProvider(userId, provider.id);
    const row =
      existing === undefined
        ? createIntegration({
            userId,
            provider: provider.id,
            authType: provider.authType,
            accountLabel,
            status: 'connected',
            scopes,
            allowedResources,
            config,
            encryptedCredentials,
          })
        : updateIntegration(existing.id, userId, {
            accountLabel,
            status: 'connected',
            scopes,
            allowedResources,
            config,
            encryptedCredentials,
            lastError: null,
          });

    if (row === undefined) throw new HttpError(500, 'The connection could not be saved.');
    addIntegrationLog({
      integrationId: row.id,
      userId,
      action: 'credential_connect',
      status: 'ok',
      detail: { provider: provider.id, credential_hint: keyHint(provider.id) },
    });
    res.status(existing === undefined ? 201 : 200).json({
      connected: true,
      integration: serializeIntegration(row),
    });
  } catch (error) {
    next(error);
  }
});

integrationsRouter.patch('/:id/permissions', (req, res, next) => {
  try {
    const userId = requireUser(req);
    const integration = requireIntegration(req.params.id, userId);
    const body = (req.body ?? {}) as Record<string, unknown>;

    if (body['allowed_resources'] === undefined && body['scopes'] === undefined) {
      throw badRequest('Send "allowed_resources" and/or "scopes".');
    }

    const fields: Parameters<typeof updateIntegration>[2] = {};
    if (body['allowed_resources'] !== undefined) {
      const resources = stringArray(body['allowed_resources'], 'allowed_resources');
      // A wildcard is only accepted when the client says so explicitly.
      fields.allowedResources = body['allow_all'] === true ? ['*'] : resources.filter((r) => r !== '*');
    }
    if (body['scopes'] !== undefined) {
      const requested = stringArray(body['scopes'], 'scopes');
      const granted = parseJson(integration.scopes, []) as string[];
      const extra = requested.filter((scope) => !granted.includes(scope));
      if (extra.length > 0) {
        throw badRequest('A connection cannot gain scopes that were not granted.', {
          code: 'scope_not_granted',
          extra: { extra },
        });
      }
      fields.scopes = requested;
    }

    const updated = updateIntegration(integration.id, userId, fields);
    if (updated === undefined) throw new HttpError(404, 'Connection not found');
    addIntegrationLog({
      integrationId: integration.id,
      userId,
      action: 'update_permissions',
      status: 'ok',
      detail: {
        resources: fields.allowedResources ?? parseJson(updated.allowed_resources, []),
      },
    });
    res.json({ integration: serializeIntegration(updated) });
  } catch (error) {
    next(error);
  }
});

integrationsRouter.post('/:id/refresh', async (req, res, next) => {
  try {
    const userId = requireUser(req);
    const integration = requireIntegration(req.params.id, userId);
    if (integration.auth_type !== 'oauth2') {
      throw badRequest('Only OAuth connections have a token to refresh.', {
        code: 'refresh_not_supported',
      });
    }
    await refreshIntegration(integration, userId);
    const updated = requireIntegration(integration.id, userId);
    addIntegrationLog({
      integrationId: integration.id,
      userId,
      action: 'token_refresh',
      status: 'ok',
    });
    res.json({ refreshed: true, integration: serializeIntegration(updated) });
  } catch (error) {
    next(error);
  }
});

integrationsRouter.post('/:id/disconnect', (req, res, next) => {
  try {
    const userId = requireUser(req);
    const integration = requireIntegration(req.params.id, userId);
    revokeIntegrationTokens(integration.id, userId);
    addIntegrationLog({
      integrationId: integration.id,
      userId,
      action: 'disconnect',
      status: 'ok',
    });
    const updated = requireIntegration(integration.id, userId);
    res.json({ disconnected: true, integration: serializeIntegration(updated) });
  } catch (error) {
    next(error);
  }
});

integrationsRouter.delete('/:id', (req, res, next) => {
  try {
    const userId = requireUser(req);
    const integration = requireIntegration(req.params.id, userId);
    deleteIntegration(integration.id, userId);
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

integrationsRouter.get('/:id/logs', (req, res, next) => {
  try {
    const userId = requireUser(req);
    const integration = requireIntegration(req.params.id, userId);
    const logs = listIntegrationLogs(integration.id, userId).map((row) => ({
      id: row.id,
      action: row.action,
      status: row.status,
      detail: parseJson(row.detail, {}),
      created_at: row.created_at,
    }));
    res.json({ logs, count: logs.length });
  } catch (error) {
    next(error);
  }
});

integrationsRouter.post('/:id/actions/:action', async (req, res, next) => {
  try {
    const userId = requireUser(req);
    const integration = requireIntegration(req.params.id, userId);
    const body = (req.body ?? {}) as Record<string, unknown>;
    const result = await executeIntegrationAction({
      integration,
      userId,
      action: req.params.action,
      input: body as unknown as ActionInput,
    });
    res.json(result);
  } catch (error) {
    next(error);
  }
});

/** Used by the connection screen after a callback to prove a token works. */
integrationsRouter.get('/:id/token-check', async (req, res, next) => {
  try {
    const userId = requireUser(req);
    const integration = requireIntegration(req.params.id, userId);
    const token = await getValidAccessToken(integration, userId);
    res.json({ valid: token.length > 0, expires_at: integration.token_expires_at });
  } catch (error) {
    next(error);
  }
});

export { isProviderId };

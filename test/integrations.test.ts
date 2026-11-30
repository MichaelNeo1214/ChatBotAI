import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { after, before, describe, it } from 'node:test';
import { uniqueDbPath, type CookieJar, type TestServer } from './helpers.ts';

process.env.DATABASE_PATH = uniqueDbPath();
process.env.AI_PROVIDER = 'mock';
process.env.BYOK_ENCRYPTION_KEY = randomBytes(32).toString('base64');
process.env.CHAT_RATE_LIMIT_PER_OWNER = '1000';
process.env.CHAT_RATE_LIMIT_PER_IP = '1000';
process.env.PLATFORM_FREE_DAILY_MESSAGE_CAP = '1000';
process.env.INTEGRATION_GITHUB_TOKEN_URL = 'https://oauth.example.test/token';
process.env.INTEGRATION_GITHUB_AUTHORIZE_URL = 'https://oauth.example.test/authorize';

const realFetch = globalThis.fetch;
let tokenCalls = 0;
let actionCalls: string[] = [];

globalThis.fetch = async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
  const url =
    typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  if (url.startsWith('https://oauth.example.test/token')) {
    tokenCalls += 1;
    const body = new URLSearchParams(String(init?.body ?? ''));
    const grant = body.get('grant_type');
    return new Response(
      JSON.stringify({
        access_token: grant === 'refresh_token' ? 'refreshed-access-token' : 'gho_test_access',
        refresh_token: 'ghr_test_refresh',
        expires_in: 3600,
        scope: 'read:user public_repo',
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }
  if (url.startsWith('https://8.8.8.8')) {
    actionCalls.push(url);
    return new Response(JSON.stringify({ ok: true, items: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  }
  return realFetch(input, init);
};

let server: TestServer;
let alice: CookieJar;
let bob: CookieJar;
let aliceId = '';

async function errorCode(response: Response): Promise<string | undefined> {
  const body = (await response.json()) as { error?: { code?: string } };
  return body.error?.code;
}

async function signup(target: CookieJar, email: string): Promise<string> {
  const response = await target.post('/api/auth/signup', {
    email,
    name: email.split('@')[0],
    password: 'CorrectHorseBatteryStaple9!',
  });
  assert.equal(response.status, 201, `signup ${email}: ${await response.clone().text()}`);
  const body = (await response.json()) as { user: { id: string } };
  return body.user.id;
}

before(async () => {
  const { createTestServer, jar } = await import('./helpers.ts');
  server = await createTestServer();
  alice = jar({ baseUrl: server.baseUrl, name: 'alice' });
  bob = jar({ baseUrl: server.baseUrl, name: 'bob' });
  aliceId = await signup(alice, 'alice-integrations@example.test');
  await signup(bob, 'bob-integrations@example.test');
});

after(async () => {
  globalThis.fetch = realFetch;
  await server?.close();
});

describe('integration catalogue', () => {
  it('lists all fourteen providers with least-privilege scopes', async () => {
    const response = await alice.get('/api/integrations');
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      providers: Array<{
        id: string;
        auth_type: string;
        scopes: string[];
        actions: unknown[];
        connected: boolean;
        resource_label: string;
      }>;
    };
    const ids = body.providers.map((provider) => provider.id);
    assert.deepEqual(
      ids.sort(),
      [
        'custom_rest_api',
        'discord',
        'dropbox',
        'github',
        'gitlab',
        'gmail',
        'google_calendar',
        'google_drive',
        'microsoft_teams',
        'notion',
        'onedrive',
        'slack',
        'telegram',
        'webhook',
      ].sort(),
    );
    const github = body.providers.find((provider) => provider.id === 'github');
    assert.ok(github);
    assert.equal(github.auth_type, 'oauth2');
    assert.ok(github.scopes.includes('read:user'));
    assert.ok(!github.scopes.includes('admin:org'));
    assert.ok(github.actions.length > 0);
    assert.equal(github.connected, false);
    assert.ok(body.providers.every((provider) => provider.resource_label.length > 0));
  });

  it('requires an account', async () => {
    const guest = await fetch(`${server.baseUrl}/api/integrations`);
    assert.equal(guest.status, 401);
  });
});

describe('credential connections', () => {
  it('encrypts an API token at rest and never returns it', async () => {
    const token = '123456:telegram-test-token-value';
    const response = await alice.post('/api/integrations/telegram/connect', {
      botToken: token,
      allowed_resources: ['42'],
    });
    assert.equal(response.status, 201);
    const text = await response.text();
    assert.ok(!text.includes(token), 'the token must never be echoed');
    const body = JSON.parse(text) as { integration: Record<string, unknown> };
    assert.equal(body.integration.status, 'connected');
    assert.equal(body.integration.has_credentials, true);
    assert.deepEqual(body.integration.allowed_resources, ['42']);

    const { getIntegrationByProvider } = await import('../src/db/repositories/integrations.ts');
    const row = getIntegrationByProvider(aliceId, 'telegram');
    assert.ok(row);
    assert.ok(row.encrypted_credentials);
    assert.notEqual(row.encrypted_credentials, token);
    assert.ok(!row.encrypted_credentials.includes(token));

    const { decryptApiKey } = await import('../src/security/byok.ts');
    const stored = JSON.parse(decryptApiKey(row.encrypted_credentials)) as { botToken: string };
    assert.equal(stored.botToken, token);
  });

  it('rejects loopback, link-local and metadata URLs for Custom REST and webhooks', async () => {
    for (const url of [
      'http://127.0.0.1:9/api',
      'http://169.254.169.254/latest/meta-data',
      'http://10.0.0.5/internal',
    ]) {
      const response = await alice.post('/api/integrations/custom_rest_api/connect', {
        baseUrl: url,
        apiKey: 'secret',
      });
      assert.equal(response.status, 400, url);
      assert.equal(await errorCode(response), 'ssrf_blocked', url);
    }

    const webhook = await alice.post('/api/integrations/webhook/connect', {
      url: 'http://localhost:3000/hook',
      secret: 's',
    });
    assert.equal(webhook.status, 400);
  });

  it('completes a state-verified OAuth flow with narrowed scopes', async () => {
    const start = await alice.post('/api/integrations/github/oauth/start', {
      scopes: ['read:user', 'admin:org', 'repo'],
    });
    assert.equal(start.status, 201);
    const started = (await start.json()) as {
      authorizationUrl: string;
      state: string;
      scopes: string[];
    };
    assert.ok(started.authorizationUrl.startsWith('https://oauth.example.test/authorize?'));
    assert.ok(started.authorizationUrl.includes(`state=${started.state}`));
    assert.ok(!started.authorizationUrl.includes('admin%3Aorg'));
    assert.deepEqual(started.scopes.sort(), ['read:user']);

    const forged = await alice.post('/api/integrations/github/oauth/callback', {
      code: 'code',
      state: 'not-a-real-state',
    });
    assert.equal(forged.status, 400);
    assert.equal(await errorCode(forged), 'oauth_state_invalid');

    const callback = await alice.post('/api/integrations/github/oauth/callback', {
      code: 'good-code',
      state: started.state,
    });
    assert.equal(callback.status, 200);
    const body = (await callback.json()) as {
      connected: boolean;
      integration: { id: string; status: string; has_refresh_token: boolean; scopes: string[] };
    };
    assert.equal(body.connected, true);
    assert.equal(body.integration.status, 'connected');
    assert.equal(body.integration.has_refresh_token, true);
    assert.ok(!('encrypted_access_token' in body.integration));

    const replay = await alice.post('/api/integrations/github/oauth/callback', {
      code: 'good-code',
      state: started.state,
    });
    assert.equal(replay.status, 400, 'a state is single use');
    assert.equal(tokenCalls, 1);

    const { getIntegrationByProvider } = await import('../src/db/repositories/integrations.ts');
    const row = getIntegrationByProvider(aliceId, 'github');
    assert.ok(row?.encrypted_access_token);
    assert.ok(row?.encrypted_refresh_token);
    assert.ok(!row.encrypted_access_token.includes('gho_test_access'));
  });

  it('refreshes an expired token and records the timestamp', async () => {
    const { getIntegrationByProvider, updateIntegration } = await import(
      '../src/db/repositories/integrations.ts'
    );
    const row = getIntegrationByProvider(aliceId, 'github');
    assert.ok(row);
    updateIntegration(row.id, aliceId, { tokenExpiresAt: '2000-01-01 00:00:00.000' });

    const response = await alice.post(`/api/integrations/${row.id}/refresh`, {});
    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      refreshed: boolean;
      integration: { last_refresh_at: string | null; status: string };
    };
    assert.equal(body.refreshed, true);
    assert.ok(body.integration.last_refresh_at);
    assert.equal(body.integration.status, 'connected');
    assert.ok(tokenCalls >= 2);
  });
});

describe('permissions and actions', () => {
  it('refuses an action until a resource is approved, then proxies it safely', async () => {
    const { getIntegrationByProvider } = await import('../src/db/repositories/integrations.ts');
    const github = getIntegrationByProvider(aliceId, 'github');
    assert.ok(github);

    const denied = await alice.post(`/api/integrations/${github.id}/actions/list_issues`, {
      resource: 'octocat/hello-world',
    });
    assert.equal(denied.status, 403);
    assert.equal(await errorCode(denied), 'integration_resource_not_allowed');

    const permissions = await alice.patch(`/api/integrations/${github.id}/permissions`, {
      allowed_resources: ['octocat/hello-world'],
    });
    assert.equal(permissions.status, 200);

    // The provider call is stubbed, but it still has to get through the SSRF
    // guard, so this assertion also proves the guard accepts public hosts.
    const original = globalThis.fetch;
    globalThis.fetch = async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith('https://api.github.com/')) {
        actionCalls.push(url);
        return new Response(JSON.stringify([{ number: 1, title: 'bug' }]), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        });
      }
      return original(input, init);
    };
    try {
      const action = await alice.post(`/api/integrations/${github.id}/actions/list_issues`, {
        resource: 'octocat/hello-world',
      });
      assert.equal(action.status, 200, await action.clone().text());
      const body = (await action.json()) as { provider: string; result: unknown };
      assert.equal(body.provider, 'github');
      assert.ok(Array.isArray(body.result));
    } finally {
      globalThis.fetch = original;
    }

    const logs = await alice.get(`/api/integrations/${github.id}/logs`);
    assert.equal(logs.status, 200);
    const logBody = (await logs.json()) as {
      logs: Array<{ action: string; status: string; detail: Record<string, unknown> }>;
    };
    assert.ok(logBody.logs.some((log) => log.action === 'list_issues' && log.status === 'ok'));
    assert.ok(logBody.logs.some((log) => log.status === 'error'));
    assert.ok(!JSON.stringify(logBody).includes('gho_test_access'));
  });

  it('blocks a stored Custom REST endpoint that points back at loopback', async () => {
    const connect = await alice.post('/api/integrations/custom_rest_api/connect', {
      baseUrl: 'https://8.8.8.8',
      apiKey: 'secret',
      allowed_resources: ['/'],
    });
    assert.equal(connect.status, 201);
    const created = (await connect.json()) as { integration: { id: string } };

    const { getIntegration } = await import('../src/db/repositories/integrations.ts');
    const { encryptApiKey } = await import('../src/security/byok.ts');
    const row = getIntegration(created.integration.id, aliceId);
    assert.ok(row);
    const { updateIntegration } = await import('../src/db/repositories/integrations.ts');
    updateIntegration(row.id, aliceId, {
      encryptedCredentials: encryptApiKey(JSON.stringify({ baseUrl: 'http://127.0.0.1:9' })),
    });

    const action = await alice.post(`/api/integrations/${row.id}/actions/request`, {
      resource: '/',
      path: '/secret',
      method: 'GET',
    });
    assert.equal(action.status, 400);
    assert.equal(await errorCode(action), 'ssrf_blocked');
  });

  it('purges credentials on disconnect and removes the row on delete', async () => {
    const { getIntegrationByProvider, getIntegration } = await import(
      '../src/db/repositories/integrations.ts'
    );
    const telegram = getIntegrationByProvider(aliceId, 'telegram');
    assert.ok(telegram && telegram.encrypted_credentials);

    const disconnect = await alice.post(`/api/integrations/${telegram.id}/disconnect`, {});
    assert.equal(disconnect.status, 200);
    const after = getIntegration(telegram.id, aliceId);
    assert.equal(after?.status, 'revoked');
    assert.equal(after?.encrypted_credentials, null);
    assert.equal(after?.encrypted_access_token, null);

    const removed = await alice.delete(`/api/integrations/${telegram.id}`);
    assert.equal(removed.status, 204);
    assert.equal(getIntegration(telegram.id, aliceId), undefined);
  });

  it('hides another account’s connection and logs behind a 404', async () => {
    const { getIntegrationByProvider } = await import('../src/db/repositories/integrations.ts');
    const github = getIntegrationByProvider(aliceId, 'github');
    assert.ok(github);

    for (const path of [
      `/api/integrations/${github.id}/logs`,
      `/api/integrations/${github.id}/refresh`,
    ]) {
      const response = await bob.post(path, {});
      assert.equal(response.status, 404, path);
    }
    const deleteResponse = await bob.delete(`/api/integrations/${github.id}`);
    assert.equal(deleteResponse.status, 404);
  });
});

import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { CookieJar, TestServer } from './helpers.ts';

// The admin bootstrap reads ADMIN_EMAILS at config load, so it must be set
// before anything under src/ is imported.
process.env.DATABASE_PATH = path.join(tmpdir(), `chatbotai-admin-${randomUUID()}.db`);
process.env.AI_PROVIDER = 'mock';
process.env.ADMIN_EMAILS = 'admin@example.com';
process.env.CHAT_RATE_LIMIT_PER_OWNER = '1000';
process.env.CHAT_RATE_LIMIT_PER_IP = '1000';
process.env.BYOK_ENCRYPTION_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64');

const { CookieJar: Jar, createTestServer } = await import('./helpers.ts');

let server: TestServer;
let admin: CookieJar;
let normal: CookieJar;
let anonymous: CookieJar;
let adminUser: { id: string; email: string };
let normalUser: { id: string; email: string };

before(async () => {
  server = await createTestServer();
  admin = new Jar({ baseUrl: server.baseUrl, name: 'admin' });
  normal = new Jar({ baseUrl: server.baseUrl, name: 'normal' });
  anonymous = new Jar({ baseUrl: server.baseUrl, name: 'anonymous' });

  const adminRes = await admin.post('/api/auth/signup', {
    email: 'admin@example.com',
    password: 'admin-password-123',
    name: 'Admin',
  });
  assert.equal(adminRes.status, 201);
  adminUser = ((await adminRes.json()) as { user: { id: string; email: string } }).user;

  const normalRes = await normal.post('/api/auth/signup', {
    email: `user.${randomUUID()}@example.com`,
    password: 'member-password-123',
    name: 'Member',
  });
  assert.equal(normalRes.status, 201);
  normalUser = ((await normalRes.json()) as { user: { id: string; email: string } }).user;
});

after(async () => {
  await server.close();
});

describe('admin authorization', () => {
  test('an unauthenticated request is a 401', async () => {
    const res = await anonymous.get('/api/admin/users');
    assert.equal(res.status, 401);
  });

  test('a normal signed-in account is a 403', async () => {
    const res = await normal.get('/api/admin/users');
    assert.equal(res.status, 403);
  });

  test('ADMIN_EMAILS promotes the bootstrap account on first admin request', async () => {
    const res = await admin.get('/api/admin/');
    assert.equal(res.status, 200);
    const body = (await res.json()) as { role: string; admin: { totals: { users: number } } };
    assert.equal(body.role, 'admin');
    assert.ok(body.admin.totals.users >= 2);

    const users = await admin.get('/api/admin/users');
    assert.equal(users.status, 200);
    const list = (await users.json()) as {
      users: { id: string; role: string; custom_quotas: Record<string, unknown> }[];
      total: number;
    };
    const promoted = list.users.find((entry) => entry.id === adminUser.id);
    assert.equal(promoted?.role, 'admin');
    assert.ok(list.total >= 2);
  });
});

describe('user management', () => {
  test('an administrator can search, change a role and custom quotas', async () => {
    const search = await admin.get(`/api/admin/users?search=${encodeURIComponent(normalUser.email)}`);
    assert.equal(search.status, 200);
    const found = (await search.json()) as { users: { id: string; email: string }[] };
    assert.ok(found.users.some((entry) => entry.id === normalUser.id));

    const promoted = await admin.patch(`/api/admin/users/${normalUser.id}`, {
      role: 'admin',
      customQuotas: { dailyMessages: 5 },
    });
    assert.equal(promoted.status, 200);

    const detail = (await promoted.json()) as {
      user: { role: string };
      subscription: { custom_quotas: Record<string, unknown> } | null;
    };
    assert.equal(detail.user.role, 'admin');
    assert.equal(detail.subscription?.custom_quotas?.['dailyMessages'], 5);

    const demoted = await admin.patch(`/api/admin/users/${normalUser.id}`, { role: 'user' });
    assert.equal(demoted.status, 200);
  });

  test('suspending and reactivating a member is auditable, and self-suspend is refused', async () => {
    const suspended = await admin.post(`/api/admin/users/${normalUser.id}/suspend`);
    assert.equal(suspended.status, 200);
    const reactivated = await admin.post(`/api/admin/users/${normalUser.id}/reactivate`);
    assert.equal(reactivated.status, 200);

    const self = await admin.post(`/api/admin/users/${adminUser.id}/suspend`);
    assert.equal(self.status, 409);
    const body = (await self.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'self_lockout');

    const logs = await admin.get('/api/admin/monitoring/logs?limit=100');
    assert.equal(logs.status, 200);
    const audit = (await logs.json()) as { audit: { action: string }[] };
    assert.ok(audit.audit.some((entry) => entry.action === 'admin.user.suspend'));
  });
});

describe('providers, models and monitoring', () => {
  test('a provider credential is encrypted and never serialized back', async () => {
    const created = await admin.post('/api/admin/providers', {
      name: 'Test Provider',
      slug: `test-provider-${randomUUID().slice(0, 8)}`,
      baseUrl: 'https://api.example.invalid/v1',
      apiKey: 'sk-test-secret-value',
    });
    assert.equal(created.status, 201);
    const body = (await created.json()) as {
      provider: Record<string, unknown> & { id: string; has_api_key: boolean };
    };
    assert.equal(body.provider.has_api_key, true);
    assert.ok(!('encrypted_api_key' in body.provider));
    assert.ok(!JSON.stringify(body).includes('sk-test-secret-value'));

    const model = await admin.post('/api/admin/models', {
      providerId: body.provider.id,
      modelIdentifier: 'test/model-a',
      displayName: 'Test Model A',
      supportsVision: true,
    });
    assert.equal(model.status, 201);
    const modelBody = (await model.json()) as {
      model: { id: string; supports_vision: boolean };
    };
    assert.equal(modelBody.model.supports_vision, true);

    const removedModel = await admin.delete(`/api/admin/models/${modelBody.model.id}`);
    assert.equal(removedModel.status, 204);
    const removedProvider = await admin.delete(`/api/admin/providers/${body.provider.id}`);
    assert.equal(removedProvider.status, 204);
  });

  test('monitoring exposes host, database, scheduler and provider health', async () => {
    const res = await admin.get('/api/admin/monitoring/overview');
    assert.equal(res.status, 200);
    const metrics = (await res.json()) as {
      server: { status: string; uptime_seconds: number };
      database: { status: string; integrity: string };
      scheduler: { running: boolean };
      host: { cpu_count: number; memory_used_percent: number };
      providers: unknown[];
      alerts: { history: unknown[] };
    };
    assert.equal(metrics.server.status, 'online');
    assert.equal(metrics.database.integrity, 'ok');
    assert.equal(typeof metrics.scheduler.running, 'boolean');
    assert.ok(metrics.host.cpu_count >= 1);
    assert.ok(Array.isArray(metrics.providers));
    assert.ok(Array.isArray(metrics.alerts.history));
  });
});

describe('CMS', () => {
  test('published content reaches the public endpoint and drafts do not', async () => {
    const slug = `release-${randomUUID().slice(0, 8)}`;
    const created = await admin.post('/api/admin/cms', {
      kind: 'announcement',
      slug,
      title: 'New release',
      body: 'Scheduled tasks are here.',
      status: 'published',
    });
    assert.equal(created.status, 201);
    const content = (await created.json()) as { content: { id: string } };

    const draftSlug = `${slug}-draft`;
    const draft = await admin.post('/api/admin/cms', {
      kind: 'announcement',
      slug: draftSlug,
      title: 'Draft only',
      status: 'draft',
    });
    assert.equal(draft.status, 201);
    const draftContent = (await draft.json()) as { content: { id: string } };

    const published = await anonymous.get('/api/cms/public');
    assert.equal(published.status, 200);
    const body = (await published.json()) as {
      content: { slug: string; status: string }[];
    };
    assert.ok(body.content.some((entry) => entry.slug === slug));
    assert.ok(!body.content.some((entry) => entry.slug === draftSlug));

    assert.equal((await admin.delete(`/api/admin/cms/${content.content.id}`)).status, 204);
    assert.equal((await admin.delete(`/api/admin/cms/${draftContent.content.id}`)).status, 204);
  });
});

describe('dynamic feature flags', () => {
  test('a flag change takes effect for route guards and the UI snapshot', async () => {
    const snapshot = await normal.get('/api/features');
    assert.equal(snapshot.status, 200);
    const beforeFlags = (await snapshot.json()) as { features: Record<string, boolean> };
    assert.equal(beforeFlags.features['ENABLE_WEB_SEARCH'], true);

    const disabled = await admin.patch('/api/admin/feature-flags/ENABLE_WEB_SEARCH', {
      enabled: false,
      rolloutPercentage: 100,
    });
    assert.equal(disabled.status, 200);
    const flagBody = (await disabled.json()) as { flag: { enabled: boolean } };
    assert.equal(flagBody.flag.enabled, false);

    const afterFlags = (await normal.get('/api/features')) as Response;
    const snapshotBody = (await afterFlags.json()) as { features: Record<string, boolean> };
    assert.equal(snapshotBody.features['ENABLE_WEB_SEARCH'], false);

    const blocked = await normal.post('/api/search', { query: 'blocked by flag' });
    assert.equal(blocked.status, 403);
    const blockedBody = (await blocked.json()) as { error: { code: string; feature: string } };
    assert.equal(blockedBody.error.code, 'feature_disabled');
    assert.equal(blockedBody.error.feature, 'ENABLE_WEB_SEARCH');

    const restored = await admin.patch('/api/admin/feature-flags/ENABLE_WEB_SEARCH', {
      enabled: true,
      rolloutPercentage: 100,
    });
    assert.equal(restored.status, 200);
  });

  test('a user override wins, is listed, and can be removed', async () => {
    const res = await admin.post('/api/admin/feature-flags/ENABLE_MEMORY/overrides', {
      scope: 'user',
      scopeId: normalUser.id,
      enabled: false,
    });
    assert.equal(res.status, 201);
    const body = (await res.json()) as { override: { id: string; enabled: boolean } };
    assert.equal(body.override.enabled, false);

    const snapshot = await normal.get('/api/features');
    const features = (await snapshot.json()) as { features: Record<string, boolean> };
    assert.equal(features.features['ENABLE_MEMORY'], false);

    const list = await admin.get('/api/admin/feature-flags/overrides?key=ENABLE_MEMORY');
    assert.equal(list.status, 200);
    const overrides = (await list.json()) as { overrides: { id: string; scope_id: string }[] };
    assert.ok(overrides.overrides.some((entry) => entry.id === body.override.id));

    const removed = await admin.delete(`/api/admin/feature-flags/overrides/${body.override.id}`);
    assert.equal(removed.status, 204);

    const restored = await normal.get('/api/features');
    const restoredFeatures = (await restored.json()) as { features: Record<string, boolean> };
    assert.equal(restoredFeatures.features['ENABLE_MEMORY'], true);
  });

  test('every flag update is written to the audit log', async () => {
    const logs = await admin.get('/api/admin/monitoring/logs?limit=100');
    const body = (await logs.json()) as { audit: { action: string; resource_id?: string }[] };
    assert.ok(
      body.audit.some(
        (entry) =>
          entry.action === 'admin.feature_flag.update' &&
          entry.resource_id === 'ENABLE_WEB_SEARCH',
      ),
    );
  });

  test('an unknown flag is a 404', async () => {
    const res = await admin.patch('/api/admin/feature-flags/ENABLE_NOT_REAL', { enabled: true });
    assert.equal(res.status, 404);
  });
});

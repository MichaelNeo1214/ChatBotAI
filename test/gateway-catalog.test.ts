import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server as HttpServer, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { CookieJar, TestServer } from './helpers.ts';

// The env has to be in place before src/config.ts is evaluated.
process.env.DATABASE_PATH = path.join(tmpdir(), `chatbotai-gateway-${randomUUID()}.db`);
process.env.AI_PROVIDER = 'mock';
process.env.BYOK_ENCRYPTION_KEY = randomBytes(32).toString('base64');
process.env.ALLOW_PRIVATE_PROVIDER_HOSTS = 'true';
// Low on purpose: the daily-cap test needs to reach the ceiling in two turns.
process.env.PLATFORM_FREE_DAILY_MESSAGE_CAP = '2';
// Pinned so the burst limiter never answers before the daily cap does.
process.env.CHAT_RATE_LIMIT_PER_OWNER = '1000';
process.env.CHAT_RATE_LIMIT_PER_IP = '1000';

const { CookieJar: Jar, createTestServer, joinDeltas, payloadsOf, readSse } = await import(
  './helpers.ts'
);

const SECRET = 'sk-stub-0123456789abcdef';

let server: TestServer;
let stub: HttpServer;
let stubBase: string;

/** Requests the stub provider actually received, for credential assertions. */
const seen: { auth: string | undefined; body: { model?: string } }[] = [];

async function handleStub(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');

  if (req.method === 'GET' && url.pathname === '/v1/models') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ object: 'list', data: [{ id: 'stub-model-a' }] }));
    return;
  }

  if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
    let raw = '';
    for await (const chunk of req) raw += String(chunk);
    seen.push({ auth: req.headers.authorization, body: JSON.parse(raw) as { model?: string } });

    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: 'stub reply' } }] })}\n\n`);
    res.write('data: [DONE]\n\n');
    res.end();
    return;
  }

  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: { message: 'not found' } }));
}

before(async () => {
  server = await createTestServer();

  stub = createServer((req, res) => {
    void handleStub(req, res);
  });
  await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
  stubBase = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
});

after(async () => {
  await server.close();
  await new Promise<void>((resolve, reject) => {
    stub.close((error) => (error ? reject(error) : resolve()));
  });
});

let jarCounter = 0;

function freshJar(label: string): CookieJar {
  jarCounter += 1;
  return new Jar({ baseUrl: server.baseUrl, name: `${label}-${jarCounter}` });
}

async function newAccount(label: string): Promise<CookieJar> {
  const jar = freshJar(label);
  const res = await jar.post('/api/auth/signup', {
    name: label,
    email: `${label}.${Date.now()}.${Math.floor(Math.random() * 1e6)}@example.com`,
    password: 'correct-horse-battery',
  });
  assert.equal(res.status, 201);
  return jar;
}

interface CatalogModel {
  id: string;
  credential_source: 'platform_free' | 'user_byok';
  provider_slug: string;
  model_identifier: string;
  display_name: string;
  is_platform_free: boolean;
  is_default: boolean;
  modes: string[];
  supports_vision: boolean;
  supported_params: string[];
  key_hint: string | null;
  key_enabled: boolean;
  max_output_tokens: number;
}

interface CatalogBody {
  models: CatalogModel[];
  credential_sources: { platform_free: boolean; user_byok: boolean };
}

async function catalogOf(jar: CookieJar): Promise<CatalogBody> {
  const res = await jar.get('/api/models');
  assert.equal(res.status, 200);
  return (await res.json()) as CatalogBody;
}

async function platformModelOf(jar: CookieJar): Promise<CatalogModel> {
  const body = await catalogOf(jar);
  const model = body.models.find((entry) => entry.credential_source === 'platform_free');
  assert.ok(model, 'the platform pool must always offer at least one model');
  return model;
}

async function createByokModel(
  jar: CookieJar,
  options: {
    supportedParams?: string[];
    maxOutputTokens?: number;
    modelIdentifier?: string;
  } = {},
): Promise<{ keyId: string; model: CatalogModel }> {
  const keyRes = await jar.post('/api/byok/keys', {
    provider_slug: 'custom',
    label: 'Stub key',
    api_key: SECRET,
    base_url: `${stubBase}/v1`,
  });
  assert.equal(keyRes.status, 201);
  const key = ((await keyRes.json()) as { key: { id: string } }).key;

  const modelRes = await jar.post('/api/byok/models', {
    user_provider_key_id: key.id,
    model_identifier: options.modelIdentifier ?? 'stub-model-a',
    display_name: 'My Stub Model',
    modes: ['fast'],
    ...(options.supportedParams !== undefined
      ? { supported_params: options.supportedParams }
      : {}),
    ...(options.maxOutputTokens !== undefined
      ? { max_output_tokens: options.maxOutputTokens }
      : {}),
  });
  assert.equal(modelRes.status, 201);

  return { keyId: key.id, model: ((await modelRes.json()) as { model: CatalogModel }).model };
}

describe('hybrid model catalog', () => {
  test('offers the platform free pool to a guest, without credentials', async () => {
    const guest = freshJar('guest-catalog');
    const body = await catalogOf(guest);

    assert.ok(body.models.length >= 1);
    assert.equal(body.credential_sources.platform_free, true);
    assert.equal(body.credential_sources.user_byok, false);

    const platform = await platformModelOf(guest);
    assert.equal(platform.is_platform_free, true);
    assert.equal(platform.credential_source, 'platform_free');
    assert.equal(platform.key_hint, null);
    assert.equal(platform.key_enabled, true);
    assert.ok(platform.supported_params.includes('temperature'));

    const serialized = JSON.stringify(body);
    assert.equal(serialized.includes('encrypted_api_key'), false);
    assert.equal(serialized.includes(SECRET), false);
  });

  test('adds a signed-in account\'s BYOK models with their capabilities', async () => {
    const jar = await newAccount('catalog-byok');
    const { model } = await createByokModel(jar, {
      supportedParams: ['temperature', 'max_output_tokens'],
      maxOutputTokens: 2048,
    });

    const body = await catalogOf(jar);
    const mine = body.models.find((entry) => entry.id === model.id);

    assert.ok(mine, 'the caller should see their own model');
    assert.equal(mine.credential_source, 'user_byok');
    assert.equal(mine.provider_slug, 'custom');
    assert.equal(mine.model_identifier, 'stub-model-a');
    assert.equal(mine.key_enabled, true);
    assert.equal(mine.key_hint, 'sk-s...cdef');
    assert.deepEqual(mine.supported_params, ['temperature', 'max_output_tokens']);
    assert.deepEqual(mine.modes, ['fast']);

    assert.equal(body.credential_sources.user_byok, true);
    assert.equal(JSON.stringify(body).includes(SECRET), false);
  });

  test('does not leak another account\'s models into the catalog', async () => {
    const alice = await newAccount('catalog-alice');
    const bob = await newAccount('catalog-bob');
    const { model } = await createByokModel(alice);

    const bobBody = await catalogOf(bob);
    assert.equal(
      bobBody.models.some((entry) => entry.id === model.id),
      false,
    );
  });
});

describe('gateway routing', () => {
  test('streams a platform-free turn and reports the credential source', async () => {
    const jar = await newAccount('gw-platform');
    const platform = await platformModelOf(jar);

    const res = await jar.post('/api/chat', { message: 'Halo', model: platform.id });
    assert.equal(res.status, 200);

    const events = await readSse(res);
    const meta = payloadsOf<{ conversationId: string; model: string; credentialSource: string }>(
      events,
      'meta',
    )[0];

    assert.ok(meta);
    assert.equal(meta.credentialSource, 'platform_free');
    assert.equal(meta.model, platform.display_name);
    assert.ok(joinDeltas(events).length > 0);
  });

  test('routes a BYOK model on the caller\'s own decrypted key', async () => {
    const jar = await newAccount('gw-byok');
    const { model } = await createByokModel(jar);

    const before = seen.length;
    const res = await jar.post('/api/chat', { message: 'Halo', model: model.id });
    assert.equal(res.status, 200);

    const events = await readSse(res);
    assert.equal(joinDeltas(events), 'stub reply');

    const meta = payloadsOf<{ credentialSource: string }>(events, 'meta')[0];
    assert.equal(meta?.credentialSource, 'user_byok');

    const request = seen[before];
    assert.ok(request, 'the stub provider should have been called');
    assert.equal(request.auth, `Bearer ${SECRET}`);
    assert.equal(request.body.model, 'stub-model-a');
  });

  test('never silently falls back to the platform key for a disabled BYOK key', async () => {
    const jar = await newAccount('gw-disabled');
    const { keyId, model } = await createByokModel(jar);

    const patched = await jar.patch(`/api/byok/keys/${keyId}`, { is_enabled: false });
    assert.equal(patched.status, 200);

    // Still listed, flagged so the UI can explain why it is unusable.
    const body = await catalogOf(jar);
    const listed = body.models.find((entry) => entry.id === model.id);
    assert.ok(listed);
    assert.equal(listed.key_enabled, false);

    const before = seen.length;
    const res = await jar.post('/api/chat', { message: 'Halo', model: model.id });
    assert.equal(res.status, 409);
    assert.equal(((await res.json()) as { error: { code?: string } }).error.code, 'byok_key_unavailable');

    // Nothing was sent to the provider, and no platform turn was spent.
    assert.equal(seen.length, before);
  });

  test('enforces the platform free daily cap', async () => {
    const jar = await newAccount('gw-cap');
    const platform = await platformModelOf(jar);

    for (let turn = 0; turn < 2; turn += 1) {
      const res = await jar.post('/api/chat', { message: `turn ${turn}`, model: platform.id });
      assert.equal(res.status, 200);
      await readSse(res);
    }

    const blocked = await jar.post('/api/chat', { message: 'one too many', model: platform.id });
    assert.equal(blocked.status, 429);

    const body = (await blocked.json()) as {
      error: { code?: string; limit?: number; used?: number };
    };
    assert.equal(body.error.code, 'daily_limit_reached');
    assert.equal(body.error.limit, 2);
    assert.equal(body.error.used, 2);
  });

  test('rejects an unknown catalogue id and an unsupported streaming flag', async () => {
    const jar = await newAccount('gw-invalid');

    const unknown = await jar.post('/api/chat', { message: 'Hi', model: randomUUID() });
    assert.equal(unknown.status, 400);
    assert.equal(((await unknown.json()) as { error: { code?: string } }).error.code, 'unknown_model');

    const platform = await platformModelOf(jar);
    const noStream = await jar.post('/api/chat', {
      message: 'Hi',
      model: platform.id,
      parameters: { streaming: false },
    });
    assert.equal(noStream.status, 400);
    assert.equal(
      ((await noStream.json()) as { error: { code?: string } }).error.code,
      'unsupported_streaming',
    );
  });
});

describe('advanced parameter gating', () => {
  test('accepts a parameter the model declares', async () => {
    const jar = await newAccount('param-ok');
    const { model } = await createByokModel(jar, { supportedParams: ['temperature'] });

    const res = await jar.post('/api/chat', {
      message: 'Hi',
      model: model.id,
      parameters: { temperature: 0.5 },
    });
    assert.equal(res.status, 200);
    await readSse(res);
  });

  test('rejects a parameter the model does not declare', async () => {
    const jar = await newAccount('param-bad');
    const { model } = await createByokModel(jar, { supportedParams: ['temperature'] });

    const res = await jar.post('/api/chat', {
      message: 'Hi',
      model: model.id,
      parameters: { seed: 42 },
    });

    assert.equal(res.status, 400);
    const body = (await res.json()) as { error: { code?: string; message: string } };
    assert.equal(body.error.code, 'unsupported_parameter');
    assert.match(body.error.message, /seed/);
  });

  test('rejects an output length above the model\'s own ceiling', async () => {
    const jar = await newAccount('param-max');
    const { model } = await createByokModel(jar, {
      supportedParams: ['max_output_tokens'],
      maxOutputTokens: 100,
    });

    const res = await jar.post('/api/chat', {
      message: 'Hi',
      model: model.id,
      parameters: { max_tokens: 500 },
    });

    assert.equal(res.status, 400);
    const body = (await res.json()) as { error: { code?: string; message: string } };
    assert.equal(body.error.code, 'unsupported_parameter');
    assert.match(body.error.message, /at most 100/);
  });

  test('treats an empty parameter list on a custom model as unrestricted', async () => {
    const jar = await newAccount('param-empty');
    const { model } = await createByokModel(jar, { supportedParams: [] });

    const res = await jar.post('/api/chat', {
      message: 'Hi',
      model: model.id,
      parameters: { temperature: 0.2, frequency_penalty: 0.5 },
    });
    assert.equal(res.status, 200);
    await readSse(res);
  });
});

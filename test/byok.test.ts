import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server as HttpServer, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { CookieJar, TestServer } from './helpers.ts';

// src/config.ts snapshots the environment at import time, so all of this has to
// be in place before the dynamic imports below.
process.env.DATABASE_PATH = path.join(tmpdir(), `chatbotai-byok-${randomUUID()}.db`);
process.env.AI_PROVIDER = 'mock';
process.env.BYOK_ENCRYPTION_KEY = randomBytes(32).toString('base64');
// The connection test needs to reach a stub provider on loopback.
process.env.ALLOW_PRIVATE_PROVIDER_HOSTS = 'true';

const { CookieJar: Jar, createTestServer } = await import('./helpers.ts');
const { decryptApiKey, encryptApiKey, keyHint } = await import('../src/security/byok.ts');
const { getUserProviderKey } = await import('../src/db/repositories/byok.ts');

let server: TestServer;

/** A stand-in provider: `/ok/v1/models` lists models, `/bad/v1/models` rejects. */
let stub: HttpServer;
let stubBase: string;

/** Keys the stub recognises, so the failure test can prove redaction works. */
const SECRET = 'sk-test-0123456789abcdef';

function handleStub(req: IncomingMessage, res: ServerResponse): void {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');

  if (url.pathname === '/ok/v1/models') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(
      JSON.stringify({
        object: 'list',
        data: [{ id: 'stub-model-a' }, { id: 'stub-model-b' }, { id: 'stub-model-a' }],
      }),
    );
    return;
  }

  if (url.pathname === '/bad/v1/models') {
    res.writeHead(401, { 'content-type': 'application/json' });
    // Echoes the credential on purpose: the probe must not forward it.
    res.end(
      JSON.stringify({ error: { message: `Incorrect API key provided: ${SECRET}` } }),
    );
    return;
  }

  res.writeHead(404, { 'content-type': 'application/json' });
  res.end(JSON.stringify({ error: { message: 'not found' } }));
}

before(async () => {
  server = await createTestServer();

  stub = createServer(handleStub);
  await new Promise<void>((resolve) => stub.listen(0, '127.0.0.1', resolve));
  const address = stub.address() as AddressInfo;
  stubBase = `http://127.0.0.1:${address.port}`;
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
  const email = `${label}.${Date.now()}.${Math.floor(Math.random() * 1e6)}@example.com`;
  const res = await jar.post('/api/auth/signup', {
    name: label,
    email,
    password: 'correct-horse-battery',
  });
  assert.equal(res.status, 201);
  return jar;
}

interface KeyBody {
  key: {
    id: string;
    provider_slug: string;
    label: string;
    base_url: string | null;
    key_hint: string;
    is_enabled: boolean;
    last_verified_at: string | null;
    last_error: string | null;
  };
}

interface KeysBody {
  keys: KeyBody['key'][];
}

interface TestBody {
  ok: boolean;
  models: string[];
  error?: string;
  key: KeyBody['key'];
}

interface ModelBody {
  model: {
    id: string;
    user_provider_key_id: string;
    model_identifier: string;
    display_name: string;
    description: string | null;
    modes: string[];
    supported_params: string[];
    supports_vision: boolean;
    supports_json_mode: boolean;
    is_favorite: boolean;
  };
}

interface ModelsBody {
  models: ModelBody['model'][];
}

async function createKey(
  jar: CookieJar,
  overrides: Record<string, unknown> = {},
): Promise<KeyBody['key']> {
  const res = await jar.post('/api/byok/keys', {
    provider_slug: 'openai',
    label: 'Work key',
    api_key: SECRET,
    ...overrides,
  });
  assert.equal(res.status, 201);
  const body = (await res.json()) as KeyBody;
  return body.key;
}

describe('BYOK envelope encryption', () => {
  test('round-trips a key without storing the plaintext', () => {
    const ciphertext = encryptApiKey(SECRET);

    assert.notEqual(ciphertext, SECRET);
    assert.equal(ciphertext.includes(SECRET), false);
    assert.equal(decryptApiKey(ciphertext), SECRET);
  });

  test('uses a fresh IV per encryption', () => {
    assert.notEqual(encryptApiKey(SECRET), encryptApiKey(SECRET));
  });

  test('rejects a tampered ciphertext', () => {
    const ciphertext = encryptApiKey(SECRET);
    const bytes = Buffer.from(ciphertext, 'base64url');
    // Flip a bit inside the ciphertext body, leaving IV and tag intact.
    bytes[bytes.length - 20] = (bytes[bytes.length - 20] ?? 0) ^ 0xff;

    assert.throws(() => decryptApiKey(bytes.toString('base64url')));
  });

  test('rejects a ciphertext encrypted with a different key', () => {
    const other = randomBytes(32).toString('base64');
    assert.notEqual(other, process.env.BYOK_ENCRYPTION_KEY);
    // Sanity: a well-formed but unrelated payload must not decrypt.
    const foreign = Buffer.concat([
      randomBytes(12),
      Buffer.from('sk-foreign-000000000000'),
      randomBytes(16),
    ]).toString('base64url');
    assert.throws(() => decryptApiKey(foreign));
  });

  test('builds a display hint that never contains the whole key', () => {
    const hint = keyHint(SECRET);
    assert.equal(hint, 'sk-t...cdef');
    assert.equal(hint.includes(SECRET), false);
    assert.equal(keyHint('short'), '••••••••');
  });
});

describe('BYOK provider key routes', () => {
  test('requires a signed-in account', async () => {
    const anon = freshJar('anon');
    assert.equal((await anon.get('/api/byok/keys')).status, 401);
    assert.equal((await anon.get('/api/byok/models')).status, 401);
  });

  test('stores the key encrypted and returns only a hint', async () => {
    const jar = await newAccount('create');
    const key = await createKey(jar, { label: 'Personal' });

    assert.equal(key.provider_slug, 'openai');
    assert.equal(key.label, 'Personal');
    assert.equal(key.base_url, 'https://api.openai.com/v1');
    assert.equal(key.key_hint, keyHint(SECRET));
    assert.equal(key.is_enabled, true);

    // Nothing plaintext-shaped, and no ciphertext, crosses the wire.
    const serialized = JSON.stringify(key);
    assert.equal(serialized.includes(SECRET), false);
    assert.equal(Object.prototype.hasOwnProperty.call(key, 'encrypted_api_key'), false);

    const row = getUserProviderKey(key.id);
    assert.ok(row);
    assert.notEqual(row.encrypted_api_key, SECRET);
    assert.equal(row.encrypted_api_key.includes(SECRET), false);
    assert.equal(decryptApiKey(row.encrypted_api_key), SECRET);
  });

  test('lists only hints, never ciphertext', async () => {
    const jar = await newAccount('list');
    const key = await createKey(jar);
    const row = getUserProviderKey(key.id);
    assert.ok(row);

    const res = await jar.get('/api/byok/keys');
    assert.equal(res.status, 200);
    const body = (await res.json()) as KeysBody;
    const text = JSON.stringify(body);

    assert.equal(body.keys.length, 1);
    assert.equal(text.includes(SECRET), false);
    assert.equal(text.includes(row.encrypted_api_key), false);
  });

  test('rotates the key and resets the verification verdict', async () => {
    const jar = await newAccount('rotate');
    const key = await createKey(jar, {
      base_url: `${stubBase}/ok/v1`,
      provider_slug: 'custom',
    });

    const tested = await jar.post(`/api/byok/keys/${key.id}/test`);
    assert.equal(tested.status, 200);
    assert.ok(((await tested.json()) as TestBody).key.last_verified_at);

    const newSecret = 'sk-rotated-9876543210abcdef';
    const res = await jar.patch(`/api/byok/keys/${key.id}`, { api_key: newSecret });
    assert.equal(res.status, 200);
    const body = (await res.json()) as KeyBody;

    assert.equal(body.key.key_hint, keyHint(newSecret));
    assert.equal(body.key.last_verified_at, null);

    const row = getUserProviderKey(key.id);
    assert.ok(row);
    assert.equal(decryptApiKey(row.encrypted_api_key), newSecret);
  });

  test('rejects a non-http base URL', async () => {
    const jar = await newAccount('scheme');
    const res = await jar.post('/api/byok/keys', {
      provider_slug: 'openai',
      api_key: SECRET,
      base_url: 'file:///etc/passwd',
    });

    assert.equal(res.status, 400);
    const body = (await res.json()) as { error: { code?: string } };
    assert.equal(body.error.code, 'invalid_base_url');
  });

  test('requires a base URL for the custom provider', async () => {
    const jar = await newAccount('custom');
    const res = await jar.post('/api/byok/keys', {
      provider_slug: 'custom',
      api_key: SECRET,
    });

    assert.equal(res.status, 400);
    const body = (await res.json()) as { error: { code?: string } };
    assert.equal(body.error.code, 'invalid_base_url');
  });

  test('validates the request body', async () => {
    const jar = await newAccount('invalid');

    assert.equal((await jar.post('/api/byok/keys', { provider_slug: 'openai' })).status, 400);
    assert.equal(
      (await jar.post('/api/byok/keys', { provider_slug: 'not-a-provider', api_key: SECRET }))
        .status,
      400,
    );
    assert.equal(
      (await jar.post('/api/byok/keys', { provider_slug: 'openai', api_key: 'short' })).status,
      400,
    );
  });

  test('deletes a key it owns', async () => {
    const jar = await newAccount('delete');
    const key = await createKey(jar);

    assert.equal((await jar.delete(`/api/byok/keys/${key.id}`)).status, 204);
    assert.equal((await jar.delete(`/api/byok/keys/${key.id}`)).status, 404);
    assert.equal(getUserProviderKey(key.id), undefined);
  });
});

describe('BYOK cross-user isolation', () => {
  test('one account cannot read, change, test or delete another account\'s key', async () => {
    const alice = await newAccount('alice');
    const bob = await newAccount('bob');

    const key = await createKey(alice, {
      base_url: `${stubBase}/ok/v1`,
      provider_slug: 'custom',
    });

    const bobList = (await (await bob.get('/api/byok/keys')).json()) as KeysBody;
    assert.equal(bobList.keys.length, 0);

    assert.equal((await bob.patch(`/api/byok/keys/${key.id}`, { label: 'hijacked' })).status, 404);
    assert.equal((await bob.post(`/api/byok/keys/${key.id}/test`)).status, 404);
    assert.equal((await bob.delete(`/api/byok/keys/${key.id}`)).status, 404);

    // The row is intact and unchanged for its real owner.
    const row = getUserProviderKey(key.id);
    assert.ok(row);
    assert.equal(row.label, 'Work key');

    // A foreign provider key id cannot be used to attach a model either.
    const modelRes = await bob.post('/api/byok/models', {
      user_provider_key_id: key.id,
      model_identifier: 'steal',
      display_name: 'Steal',
    });
    assert.equal(modelRes.status, 404);
  });
});

describe('BYOK connection testing', () => {
  test('reports the models a working key can see and records the verdict', async () => {
    const jar = await newAccount('probe-ok');
    const key = await createKey(jar, {
      provider_slug: 'custom',
      base_url: `${stubBase}/ok/v1`,
    });

    const res = await jar.post(`/api/byok/keys/${key.id}/test`);
    assert.equal(res.status, 200);

    const body = (await res.json()) as TestBody;
    assert.equal(body.ok, true);
    assert.deepEqual(body.models, ['stub-model-a', 'stub-model-b']);
    assert.equal(body.error, undefined);
    assert.ok(body.key.last_verified_at);
    assert.equal(body.key.last_error, null);
  });

  test('reports a failed probe without leaking the key', async () => {
    const jar = await newAccount('probe-bad');
    const key = await createKey(jar, {
      provider_slug: 'custom',
      base_url: `${stubBase}/bad/v1`,
    });

    const res = await jar.post(`/api/byok/keys/${key.id}/test`);
    assert.equal(res.status, 200);

    const raw = await res.text();
    assert.equal(raw.includes(SECRET), false);

    const body = JSON.parse(raw) as TestBody;
    assert.equal(body.ok, false);
    assert.equal(body.models.length, 0);
    assert.ok(body.error?.includes('HTTP 401'));
    assert.ok(body.key.last_error);
    assert.equal(body.key.last_verified_at, null);
  });

  test('reports an unreachable provider as a failure, not a crash', async () => {
    const jar = await newAccount('probe-down');
    // Port 1 on loopback is not listening, so the fetch fails fast.
    const key = await createKey(jar, {
      provider_slug: 'custom',
      base_url: 'http://127.0.0.1:1/v1',
    });

    const res = await jar.post(`/api/byok/keys/${key.id}/test`);
    assert.equal(res.status, 200);

    const body = (await res.json()) as TestBody;
    assert.equal(body.ok, false);
    assert.ok(body.error);
    assert.ok(body.key.last_error);
  });
});

describe('BYOK custom model routes', () => {
  test('creates, lists, updates and deletes a custom model', async () => {
    const jar = await newAccount('models');
    const key = await createKey(jar, {
      provider_slug: 'custom',
      base_url: `${stubBase}/ok/v1`,
    });

    const created = await jar.post('/api/byok/models', {
      user_provider_key_id: key.id,
      model_identifier: 'stub-model-a',
      display_name: 'Stub A',
      description: 'Local test model',
      context_window: 64_000,
      modes: ['fast', 'coding'],
      supported_params: ['temperature', 'max_output_tokens'],
      supports_vision: true,
      supports_json_mode: true,
      is_favorite: true,
    });
    assert.equal(created.status, 201);

    const model = ((await created.json()) as ModelBody).model;
    assert.equal(model.model_identifier, 'stub-model-a');
    assert.deepEqual(model.modes, ['fast', 'coding']);
    assert.deepEqual(model.supported_params, ['temperature', 'max_output_tokens']);
    assert.equal(model.supports_vision, true);
    assert.equal(model.supports_json_mode, true);
    assert.equal(model.is_favorite, true);

    const listed = (await (await jar.get('/api/byok/models')).json()) as ModelsBody;
    assert.equal(listed.models.length, 1);
    assert.equal(listed.models[0]?.id, model.id);

    const patched = await jar.patch(`/api/byok/models/${model.id}`, {
      display_name: 'Stub A (renamed)',
      supports_vision: false,
      modes: ['reasoning'],
    });
    assert.equal(patched.status, 200);
    const updated = ((await patched.json()) as ModelBody).model;
    assert.equal(updated.display_name, 'Stub A (renamed)');
    // The stored flag is 0/1, so this proves the boolean went through the binder.
    assert.equal(updated.supports_vision, false);
    assert.deepEqual(updated.modes, ['reasoning']);

    assert.equal((await jar.delete(`/api/byok/models/${model.id}`)).status, 204);
    assert.deepEqual(((await (await jar.get('/api/byok/models')).json()) as ModelsBody).models, []);
  });

  test('rejects a fallback pointing at another account\'s model', async () => {
    const alice = await newAccount('fallback-alice');
    const bob = await newAccount('fallback-bob');

    const aliceKey = await createKey(alice, { provider_slug: 'custom', base_url: `${stubBase}/ok/v1` });
    const aliceModelRes = await alice.post('/api/byok/models', {
      user_provider_key_id: aliceKey.id,
      model_identifier: 'alice-model',
      display_name: 'Alice model',
    });
    const aliceModel = ((await aliceModelRes.json()) as ModelBody).model;

    const bobKey = await createKey(bob, { provider_slug: 'custom', base_url: `${stubBase}/ok/v1` });
    const res = await bob.post('/api/byok/models', {
      user_provider_key_id: bobKey.id,
      model_identifier: 'bob-model',
      display_name: 'Bob model',
      fallback_user_model_id: aliceModel.id,
    });

    assert.equal(res.status, 400);
    const body = (await res.json()) as { error: { code?: string } };
    assert.equal(body.error.code, 'invalid_fallback');
  });

  test('cannot read or delete another account\'s model', async () => {
    const alice = await newAccount('model-owner');
    const bob = await newAccount('model-other');

    const key = await createKey(alice, { provider_slug: 'custom', base_url: `${stubBase}/ok/v1` });
    const created = await alice.post('/api/byok/models', {
      user_provider_key_id: key.id,
      model_identifier: 'private-model',
      display_name: 'Private',
    });
    const model = ((await created.json()) as ModelBody).model;

    assert.equal((await bob.patch(`/api/byok/models/${model.id}`, { display_name: 'x' })).status, 404);
    assert.equal((await bob.delete(`/api/byok/models/${model.id}`)).status, 404);
    assert.equal(((await (await bob.get('/api/byok/models')).json()) as ModelsBody).models.length, 0);
  });
});

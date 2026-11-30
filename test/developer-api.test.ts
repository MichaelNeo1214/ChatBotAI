import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { CookieJar, TestServer } from './helpers.ts';

process.env.DATABASE_PATH = path.join(tmpdir(), `chatbotai-developer-${randomUUID()}.db`);
process.env.AI_PROVIDER = 'mock';
process.env.CHAT_RATE_LIMIT_PER_OWNER = '1000';
process.env.CHAT_RATE_LIMIT_PER_IP = '1000';
process.env.BYOK_ENCRYPTION_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64');

const { CookieJar: Jar, createTestServer } = await import('./helpers.ts');

let server: TestServer;
let owner: CookieJar;
let plaintextKey = '';
let keyId = '';
let modelId = '';

function bearer(token: string): Record<string, string> {
  return { authorization: `Bearer ${token}` };
}

before(async () => {
  server = await createTestServer();
  owner = new Jar({ baseUrl: server.baseUrl, name: 'developer' });
  const signup = await owner.post('/api/auth/signup', {
    email: `developer.${randomUUID()}@example.com`,
    password: 'developer-password-123',
    name: 'Developer',
  });
  assert.equal(signup.status, 201);
});

after(async () => {
  await server.close();
});

describe('Developer API authentication', () => {
  test('the OpenAPI document is public and declares 3.1', async () => {
    const res = await owner.get('/api/v1/openapi.json');
    assert.equal(res.status, 200);
    const document = (await res.json()) as {
      openapi: string;
      paths: Record<string, unknown>;
    };
    assert.match(document.openapi, /^3\.1\./);
    assert.ok(document.paths['/chat/completions']);
    assert.ok(document.paths['/models']);
  });

  test('no key and an invalid key are both 401', async () => {
    const missing = await owner.get('/api/v1/models');
    assert.equal(missing.status, 401);
    const missingBody = (await missing.json()) as { error: { code: string } };
    assert.equal(missingBody.error.code, 'api_key_required');

    const invalid = await owner.get('/api/v1/models', {
      headers: bearer('cb_live_definitely-not-real'),
    });
    assert.equal(invalid.status, 401);
    const invalidBody = (await invalid.json()) as { error: { code: string } };
    assert.equal(invalidBody.error.code, 'invalid_api_key');
  });

  test('a new key is shown once and stored as a hint only', async () => {
    const created = await owner.post('/api/developer/keys', { name: 'CI key' });
    assert.equal(created.status, 201);
    const body = (await created.json()) as {
      key: { id: string; key_hint: string };
      plaintext_key: string;
      warning: string;
    };
    assert.match(body.plaintext_key, /^cb_live_/);
    assert.ok(body.plaintext_key.length > 24);
    assert.ok(body.key.key_hint.includes('...'));
    assert.equal(body.plaintext_key.includes(body.key.key_hint), false);
    assert.match(body.warning, /again|once/i);
    plaintextKey = body.plaintext_key;
    keyId = body.key.id;

    const listed = await owner.get('/api/developer/keys');
    assert.equal(listed.status, 200);
    const keys = (await listed.json()) as { keys: Array<Record<string, unknown>> };
    assert.ok(keys.keys.some((entry) => entry.id === keyId));
    assert.ok(!JSON.stringify(keys).includes(plaintextKey));
  });

  test('the key resolves to the account and the model catalogue', async () => {
    const me = await owner.get('/api/v1/me', { headers: bearer(plaintextKey) });
    assert.equal(me.status, 200);
    const account = (await me.json()) as { user_id: string; key: { key_hint: string } };
    assert.equal(account.key.key_hint.startsWith('cb_live_'), true);

    const models = await owner.get('/api/v1/models', { headers: bearer(plaintextKey) });
    assert.equal(models.status, 200);
    const catalogue = (await models.json()) as {
      object: string;
      data: { id: string; catalog_id: string; object: string }[];
    };
    assert.equal(catalogue.object, 'list');
    assert.ok(catalogue.data.length >= 1);
    assert.equal(catalogue.data[0]!.object, 'model');
    modelId = catalogue.data[0]!.id;
  });
});

describe('chat completions', () => {
  test('a JSON completion returns an OpenAI-shaped answer', async () => {
    const res = await owner.post(
      '/api/v1/chat/completions',
      {
        model: modelId,
        messages: [
          { role: 'system', content: 'Be brief.' },
          { role: 'user', content: 'Hello developer API' },
        ],
      },
      { headers: bearer(plaintextKey) },
    );
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      object: string;
      choices: { message: { role: string; content: string }; finish_reason: string }[];
      usage: { total_tokens: number };
    };
    assert.equal(body.object, 'chat.completion');
    assert.equal(body.choices[0]?.message.role, 'assistant');
    assert.notEqual(body.choices[0]?.message.content, '');
    assert.equal(body.choices[0]?.finish_reason, 'stop');
    assert.ok(body.usage.total_tokens > 0);

    const logs = await owner.get('/api/developer/logs?limit=20');
    assert.equal(logs.status, 200);
    const logBody = (await logs.json()) as {
      logs: { method: string; path: string; status_code: number }[];
    };
    assert.ok(
      logBody.logs.some(
        (entry) => entry.path === '/api/v1/chat/completions' && entry.status_code === 200,
      ),
    );
  });

  test('stream:true answers with OpenAI-style SSE frames and [DONE]', async () => {
    const res = await owner.post(
      '/api/v1/chat/completions',
      { model: modelId, stream: true, messages: [{ role: 'user', content: 'Stream please' }] },
      { headers: bearer(plaintextKey) },
    );
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') ?? '', /text\/event-stream/);
    const text = await res.text();
    assert.match(text, /"object":"chat\.completion\.chunk"/);
    assert.match(text, /data: \[DONE\]/);

    const frames = text
      .split('\n\n')
      .filter((frame) => frame.startsWith('data: ') && !frame.includes('[DONE]'))
      .map((frame) => JSON.parse(frame.slice(6)) as { choices?: { delta?: { content?: string } }[] });
    const answer = frames
      .map((frame) => frame.choices?.[0]?.delta?.content ?? '')
      .join('');
    assert.notEqual(answer, '');
  });

  test('a malformed request is a 400, not a stream', async () => {
    const res = await owner.post(
      '/api/v1/chat/completions',
      { model: modelId, messages: [] },
      { headers: bearer(plaintextKey) },
    );
    assert.equal(res.status, 400);
    const body = (await res.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'invalid_messages');
  });

  test('a revoked key stops working immediately', async () => {
    const revoke = await owner.delete(`/api/developer/keys/${keyId}`);
    assert.equal(revoke.status, 204);
    const res = await owner.get('/api/v1/models', { headers: bearer(plaintextKey) });
    assert.equal(res.status, 401);
  });
});

describe('custom tools and webhooks', () => {
  test('tool endpoints must be HTTPS and pass the SSRF guard', async () => {
    const insecure = await owner.post('/api/developer/tools', {
      name: 'insecure_tool',
      endpointUrl: 'http://93.184.216.34/tool',
    });
    assert.equal(insecure.status, 400);

    const privateIp = await owner.post('/api/developer/tools', {
      name: 'private_tool',
      endpointUrl: 'https://127.0.0.1/tool',
    });
    assert.equal(privateIp.status, 400);
  });

  test('a tool can be registered, listed and deleted', async () => {
    const created = await owner.post('/api/developer/tools', {
      name: `lookup_${randomUUID().slice(0, 8)}`,
      endpointUrl: 'https://93.184.216.34/tool',
      method: 'POST',
      description: 'Looks something up',
      parametersSchema: {
        type: 'object',
        properties: { q: { type: 'string' } },
        required: ['q'],
      },
    });
    assert.equal(created.status, 201);
    const body = (await created.json()) as {
      tool: { id: string; parameters_schema: { properties: Record<string, unknown> } };
    };
    assert.ok(body.tool.parameters_schema.properties['q']);

    const listed = await owner.get('/api/developer/tools');
    const tools = (await listed.json()) as { tools: { id: string }[] };
    assert.ok(tools.tools.some((entry) => entry.id === body.tool.id));

    const removed = await owner.delete(`/api/developer/tools/${body.tool.id}`);
    assert.equal(removed.status, 204);
  });

  test('executing an unknown tool is a 404 without spending a model turn', async () => {
    const fresh = await owner.post('/api/developer/keys', { name: 'tool key', scopes: ['tools'] });
    const freshBody = (await fresh.json()) as { plaintext_key: string };
    const res = await owner.post(
      '/api/v1/tools/execute',
      { name: 'not_registered', arguments: {} },
      { headers: bearer(freshBody.plaintext_key) },
    );
    assert.equal(res.status, 404);
    const body = (await res.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'unknown_tool');
  });

  test('a webhook is created with a one-time HMAC signing secret', async () => {
    const created = await owner.post('/api/developer/webhooks', {
      url: 'https://93.184.216.34/hooks/chatbot',
      events: ['chat.completed'],
    });
    assert.equal(created.status, 201);
    const body = (await created.json()) as {
      webhook: { id: string; events: string[] };
      signing_secret: string;
    };
    assert.match(body.signing_secret, /^whsec_/);
    assert.deepEqual(body.webhook.events, ['chat.completed']);

    const listed = await owner.get('/api/developer/webhooks');
    const hooks = (await listed.json()) as {
      webhooks: Array<Record<string, unknown>>;
      available_events: string[];
    };
    assert.ok(hooks.webhooks.some((entry) => entry.id === body.webhook.id));
    assert.ok(!JSON.stringify(hooks).includes(body.signing_secret));
    assert.ok(hooks.available_events.includes('chat.completed'));

    const removed = await owner.delete(`/api/developer/webhooks/${body.webhook.id}`);
    assert.equal(removed.status, 204);
  });
});

describe('developer portal docs', () => {
  test('SDK snippets and the playground are account-scoped', async () => {
    const docs = await owner.get('/api/developer/docs');
    assert.equal(docs.status, 200);
    const body = (await docs.json()) as {
      base_url: string;
      openapi: string;
      sdk: Record<string, string>;
    };
    assert.equal(body.base_url, '/api/v1');
    assert.equal(body.openapi, '/api/v1/openapi.json');
    assert.ok(Object.keys(body.sdk).length >= 3);
    assert.ok(Object.values(body.sdk).every((snippet) => snippet.includes('/api/v1')));

    const anonymous = new Jar({ baseUrl: server.baseUrl, name: 'anonymous' });
    const denied = await anonymous.get('/api/developer/keys');
    assert.equal(denied.status, 401);

    const playground = await owner.post('/api/developer/playground', {
      prompt: 'Say hello from the playground',
    });
    assert.equal(playground.status, 200);
    const result = (await playground.json()) as {
      content: string;
      model: string;
      usage: { prompt_tokens: number };
    };
    assert.notEqual(result.content, '');
    assert.ok(result.usage.prompt_tokens > 0);
  });
});

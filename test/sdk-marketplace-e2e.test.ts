import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { CookieJar, TestServer } from './helpers.ts';

process.env.DATABASE_PATH = path.join(mkdtempSync(path.join(tmpdir(), 'chatbotai-sdk-')), 'sdk.db');
process.env.AI_PROVIDER = 'mock';
process.env.CHAT_RATE_LIMIT_PER_OWNER = '1000';
process.env.CHAT_RATE_LIMIT_PER_IP = '1000';
process.env.BYOK_ENCRYPTION_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64');

const { CookieJar: Jar, createTestServer } = await import('./helpers.ts');

let server: TestServer;
let owner: CookieJar;
let member: CookieJar;
let ownerId = '';

before(async () => {
  server = await createTestServer();
  owner = new Jar({ baseUrl: server.baseUrl, name: 'owner' });
  member = new Jar({ baseUrl: server.baseUrl, name: 'member' });

  const ownerSignup = await owner.post('/api/auth/signup', {
    email: `sdk.owner.${randomUUID()}@example.com`,
    password: 'owner-password-123',
    name: 'SDK Owner',
  });
  assert.equal(ownerSignup.status, 201);
  ownerId = ((await ownerSignup.json()) as { user: { id: string } }).user.id;

  const memberSignup = await member.post('/api/auth/signup', {
    email: `sdk.member.${randomUUID()}@example.com`,
    password: 'member-password-123',
    name: 'SDK Member',
  });
  assert.equal(memberSignup.status, 201);
});

after(async () => {
  await server.close();
});

describe('25 packaged client SDKs', () => {
  test('both packages exist, are dependency-free and documented', () => {
    const typescriptPackage = JSON.parse(
      readFileSync('sdk/typescript/package.json', 'utf8'),
    ) as { dependencies: Record<string, string>; exports: Record<string, string>; types: string };
    assert.deepEqual(typescriptPackage.dependencies, {});
    assert.equal(typescriptPackage.exports['.'], './index.ts');
    assert.equal(typescriptPackage.types, './index.ts');

    const typescriptSource = readFileSync('sdk/typescript/index.ts', 'utf8');
    assert.match(typescriptSource, /class ChatbotClient/);
    assert.match(typescriptSource, /async \*stream/);
    assert.match(typescriptSource, /\/v1\/models/);
    assert.match(typescriptSource, /\/v1\/tools\/execute/);

    assert.ok(existsSync('sdk/typescript/README.md'));
    assert.ok(existsSync('sdk/python/README.md'));
    assert.ok(existsSync('sdk/python/chatbot_sdk/__init__.py'));
    assert.ok(existsSync('sdk/python/chatbot_sdk/client.py'));

    const pyproject = readFileSync('sdk/python/pyproject.toml', 'utf8');
    assert.match(pyproject, /dependencies = \[\]/);
    const pythonClient = readFileSync('sdk/python/chatbot_sdk/client.py', 'utf8');
    assert.match(pythonClient, /class ChatbotClient/);
    assert.match(pythonClient, /def stream/);
    assert.match(pythonClient, /execute_tool/);
  });

  test('the portal lists both SDKs and downloads a real zip', async () => {
    const list = await owner.get('/api/developer/sdk');
    assert.equal(list.status, 200);
    const packages = ((await list.json()) as { packages: { language: string; available: boolean; download_path: string }[] }).packages;
    assert.deepEqual(packages.map((entry) => entry.language).sort(), ['python', 'typescript']);
    assert.ok(packages.every((entry) => entry.available && entry.download_path.includes('/download')));

    const download = await owner.get('/api/developer/sdk/typescript/download');
    assert.equal(download.status, 200);
    assert.match(download.headers.get('content-type') ?? '', /application\/zip/);
    const archive = Buffer.from(await download.arrayBuffer());
    assert.equal(archive.subarray(0, 2).toString('latin1'), 'PK');
    assert.ok(archive.length > 1000);
    // The archive carries the package files, not just an empty shell.
    assert.ok(archive.includes(Buffer.from('index.ts')));
    assert.ok(archive.includes(Buffer.from('README.md')));

    const pythonDownload = await owner.get('/api/developer/sdk/python/download');
    assert.equal(pythonDownload.status, 200);
    assert.equal(Buffer.from(await pythonDownload.arrayBuffer()).subarray(0, 2).toString('latin1'), 'PK');
  });
});

describe('25/Phase 4 developer API end to end', () => {
  test('a developer key authenticates /v1/models and /v1/chat/completions', async () => {
    const created = await owner.post('/api/developer/keys', { name: 'SDK e2e key' });
    assert.equal(created.status, 201);
    const keyBody = (await created.json()) as { plaintext_key: string };
    const key = keyBody.plaintext_key;
    assert.match(key, /^cb_live_/);

    const models = await fetch(`${server.baseUrl}/api/v1/models`, {
      headers: { Authorization: `Bearer ${key}` },
    });
    assert.equal(models.status, 200);
    const modelBody = (await models.json()) as { data: { id: string }[] };
    assert.ok(modelBody.data.length > 0);

    const chat = await fetch(`${server.baseUrl}/api/v1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'Say hi.' }] }),
    });
    assert.equal(chat.status, 200);
    const completion = (await chat.json()) as {
      object: string;
      model: string;
      choices: { message: { role: string; content: string }; finish_reason: string }[];
      usage: { total_tokens: number };
    };
    assert.equal(completion.object, 'chat.completion');
    assert.equal(completion.choices[0]?.message.role, 'assistant');
    assert.ok((completion.choices[0]?.message.content ?? '').length > 0);
    assert.ok(completion.usage.total_tokens >= 0);

    // The same endpoint streams OpenAI-style deltas when asked.
    const streamed = await fetch(`${server.baseUrl}/api/v1/chat/completions`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ messages: [{ role: 'user', content: 'Say hi.' }], stream: true }),
    });
    assert.equal(streamed.status, 200);
    assert.match(streamed.headers.get('content-type') ?? '', /text\/event-stream/);
    const sse = await streamed.text();
    assert.match(sse, /data: \{/);
    assert.match(sse, /data: \[DONE\]/);

    const missingKey = await fetch(`${server.baseUrl}/api/v1/models`);
    assert.equal(missingKey.status, 401);
  });
});

describe('Phase 4 assistant marketplace', () => {
  test('finds curated templates by search and category', async () => {
    const byCategory = await member.get('/api/assistants/marketplace?category=coding');
    assert.equal(byCategory.status, 200);
    const coding = ((await byCategory.json()) as { items: { id: string; category: string }[] }).items;
    assert.ok(coding.length >= 2);
    assert.ok(coding.every((item) => item.category === 'coding'));

    const search = await member.get('/api/assistants/marketplace?q=meeting');
    const found = ((await search.json()) as { items: { name: string }[] }).items;
    assert.ok(found.some((item) => /Meeting/.test(item.name)));
  });

  test('a published assistant can be cloned by another account', async () => {
    const created = await owner.post('/api/assistants', {
      name: 'Marketplace Shared Helper',
      description: 'Shared for the install test',
      systemInstruction: 'Answer briefly.',
      visibility: 'public',
      category: 'general',
    });
    assert.equal(created.status, 201);
    const source = ((await created.json()) as { assistant: { id: string } }).assistant;

    const market = await member.get('/api/assistants/marketplace?q=Marketplace Shared Helper');
    const items = ((await market.json()) as { items: { id: string; kind: string }[] }).items;
    assert.ok(items.some((item) => item.id === source.id && item.kind === 'assistant'));

    const install = await member.post(`/api/assistants/${source.id}/install`, {});
    assert.equal(install.status, 201);
    const copy = (await install.json()) as { assistant: { id: string; name: string; creator_id: string }; created: boolean };
    assert.equal(copy.created, true);
    assert.notEqual(copy.assistant.id, source.id);
    assert.equal(copy.assistant.creator_id !== ownerId, true);

    // The clone is private to the installer.
    const library = await member.get('/api/assistants?view=mine');
    const names = ((await library.json()) as { assistants: { name: string }[] }).assistants.map((entry) => entry.name);
    assert.ok(names.includes(copy.assistant.name));
  });

  test('a private assistant cannot be installed by someone else', async () => {
    const created = await owner.post('/api/assistants', {
      name: 'Owner Private Helper',
      visibility: 'private',
      category: 'general',
    });
    assert.equal(created.status, 201);
    const source = ((await created.json()) as { assistant: { id: string } }).assistant;

    const install = await member.post(`/api/assistants/${source.id}/install`, {});
    assert.equal(install.status, 404);
  });
});

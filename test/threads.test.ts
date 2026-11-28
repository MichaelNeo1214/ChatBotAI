import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage, Server as HttpServer, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { CookieJar, SseEvent, TestServer } from './helpers.ts';

process.env.DATABASE_PATH = path.join(tmpdir(), `chatbotai-threads-${randomUUID()}.db`);
process.env.AI_PROVIDER = 'mock';
process.env.BYOK_ENCRYPTION_KEY = randomBytes(32).toString('base64');
process.env.ALLOW_PRIVATE_PROVIDER_HOSTS = 'true';
// Pinned so this suite never trips an unrelated cap.
process.env.CHAT_RATE_LIMIT_PER_OWNER = '1000';
process.env.CHAT_RATE_LIMIT_PER_IP = '1000';
process.env.PLATFORM_FREE_DAILY_MESSAGE_CAP = '1000';

const { CookieJar: Jar, createTestServer, joinDeltas, payloadsOf, readSse } = await import(
  './helpers.ts'
);

const SECRET = 'sk-threads-0123456789abcdef';

let server: TestServer;
let stub: HttpServer;
let stubBase: string;

async function handleStub(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://127.0.0.1');
  if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
    for await (const _chunk of req) {
      // Drain the body; its content is irrelevant to the assertions here.
    }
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
  stub = createServer((req, res) => void handleStub(req, res));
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

interface Thread {
  id: string;
  title: string;
  is_temporary: number;
  is_pinned: number;
  is_archived: number;
  active_leaf_message_id: string | null;
  model: string | null;
  expires_at: string | null;
}

interface ThreadMessage {
  id: string;
  parent_message_id: string | null;
  role: 'user' | 'assistant';
  content: string;
  status: string;
  sibling_index: number;
  sibling_count: number;
}

interface DetailBody {
  conversation: Thread;
  messages: ThreadMessage[];
}

async function createChat(
  jar: CookieJar,
  body: Record<string, unknown> = {},
): Promise<Thread> {
  const res = await jar.post('/api/chats', body);
  assert.equal(res.status, 201);
  const parsed = (await res.json()) as { conversation: Thread };
  return parsed.conversation;
}

async function sendMessage(
  jar: CookieJar,
  id: string,
  message: string,
  extra: Record<string, unknown> = {},
): Promise<SseEvent[]> {
  const res = await jar.post(`/api/chats/${id}/messages`, { message, ...extra });
  if (res.status !== 200) {
    assert.fail(`chat failed with ${res.status}: ${await res.text()}`);
  }
  return readSse(res);
}

async function detail(jar: CookieJar, id: string): Promise<DetailBody> {
  const res = await jar.get(`/api/chats/${id}`);
  assert.equal(res.status, 200);
  return (await res.json()) as DetailBody;
}

async function list(jar: CookieJar, query = ''): Promise<Thread[]> {
  const res = await jar.get(`/api/chats${query}`);
  assert.equal(res.status, 200);
  return ((await res.json()) as { conversations: Thread[] }).conversations;
}

function lastAssistant(messages: ThreadMessage[]): ThreadMessage {
  const found = [...messages].reverse().find((message) => message.role === 'assistant');
  assert.ok(found, 'expected an assistant message');
  return found;
}

describe('message tree streaming', () => {
  test('streams a turn and links both messages into the tree', async () => {
    const jar = freshJar('tree-basic');
    const chat = await createChat(jar);

    const events = await sendMessage(jar, chat.id, 'Hello there');
    const meta = payloadsOf<{ conversationId: string; messageId: string; userMessageId: string }>(
      events,
      'meta',
    )[0];
    assert.ok(meta);
    assert.equal(meta.conversationId, chat.id);
    assert.ok(joinDeltas(events).length > 0);

    const done = payloadsOf<{ messageId: string; status: string }>(events, 'done')[0];
    assert.equal(done?.messageId, meta.messageId);
    assert.equal(done?.status, 'completed');

    const body = await detail(jar, chat.id);
    assert.equal(body.messages.length, 2);

    const user = body.messages[0];
    const assistant = body.messages[1];
    assert.ok(user && assistant);
    assert.equal(user.role, 'user');
    assert.equal(user.content, 'Hello there');
    assert.equal(user.parent_message_id, null);
    assert.equal(assistant.parent_message_id, user.id);
    assert.equal(assistant.status, 'completed');
    assert.equal(body.conversation.active_leaf_message_id, assistant.id);
    // A first turn names the conversation after the prompt.
    assert.equal(body.conversation.title, 'Hello there');
  });

  test('regenerate adds a sibling answer and the branch switcher sees both', async () => {
    const jar = freshJar('tree-regen');
    const chat = await createChat(jar);
    await sendMessage(jar, chat.id, 'Explain trees');

    const first = lastAssistant((await detail(jar, chat.id)).messages);

    const regenRes = await jar.post(`/api/chats/${chat.id}/regenerate`, {
      messageId: first.id,
    });
    assert.equal(regenRes.status, 200);
    const regenEvents = await readSse(regenRes);
    assert.ok(payloadsOf(regenEvents, 'done').length === 1);

    const body = await detail(jar, chat.id);
    const assistants = body.messages.filter((message) => message.role === 'assistant');
    // The active branch shows the new sibling, and both share one parent.
    const active = lastAssistant(body.messages);
    assert.equal(active.sibling_count, 2);
    assert.equal(active.sibling_index, 2);
    assert.equal(active.parent_message_id, first.parent_message_id);
    assert.equal(assistants.length, 1, 'only the active branch is returned');

    const branchRes = await jar.get(`/api/chats/${chat.id}/branches/${active.id}`);
    assert.equal(branchRes.status, 200);
    const branch = (await branchRes.json()) as {
      count: number;
      index: number;
      siblings: { id: string }[];
    };
    assert.equal(branch.count, 2);
    assert.equal(branch.index, 2);
    assert.equal(branch.siblings[0]?.id, first.id);

    // Switching back makes the first answer the active leaf.
    const switchRes = await jar.post(`/api/chats/${chat.id}/branch`, { messageId: first.id });
    assert.equal(switchRes.status, 200);
    assert.equal((await detail(jar, chat.id)).conversation.active_leaf_message_id, first.id);
  });

  test('edit and resend creates a sibling prompt without losing the original', async () => {
    const jar = freshJar('tree-edit');
    const chat = await createChat(jar);
    await sendMessage(jar, chat.id, 'Original prompt');

    const before = await detail(jar, chat.id);
    const originalUser = before.messages[0];
    assert.ok(originalUser);

    const res = await jar.post(`/api/chats/${chat.id}/messages/${originalUser.id}/resend`, {
      message: 'Edited prompt',
    });
    assert.equal(res.status, 200);
    const events = await readSse(res);
    assert.ok(joinDeltas(events).length > 0);

    const after = await detail(jar, chat.id);
    assert.equal(after.messages[0]?.content, 'Edited prompt');
    assert.equal(after.messages[0]?.sibling_count, 2);
    // The original prompt still exists in the tree, reachable as sibling 1.
    const branchRes = await jar.get(`/api/chats/${chat.id}/branches/${after.messages[0]?.id}`);
    const branch = (await branchRes.json()) as { siblings: { content: string }[] };
    assert.equal(branch.siblings.length, 2);
    assert.equal(branch.siblings[0]?.content, 'Original prompt');
    assert.equal(branch.siblings[1]?.content, 'Edited prompt');
  });

  test('continue adds a child answer to a truncated one', async () => {
    const jar = freshJar('tree-continue');
    const chat = await createChat(jar);
    await sendMessage(jar, chat.id, 'Write a long thing');

    const first = lastAssistant((await detail(jar, chat.id)).messages);
    const res = await jar.post(`/api/chats/${chat.id}/continue`, { messageId: first.id });
    assert.equal(res.status, 200);
    await readSse(res);

    const body = await detail(jar, chat.id);
    const last = lastAssistant(body.messages);
    assert.equal(last.parent_message_id, first.id);
    assert.equal(body.messages.length, 3);
  });

  test('fork deep-copies the tree with new ids', async () => {
    const jar = freshJar('tree-fork');
    const chat = await createChat(jar);
    await sendMessage(jar, chat.id, 'Fork me');

    const original = await detail(jar, chat.id);
    const res = await jar.post(`/api/chats/${chat.id}/fork`);
    assert.equal(res.status, 201);
    const forked = ((await res.json()) as { conversation: Thread }).conversation;

    assert.notEqual(forked.id, chat.id);
    assert.match(forked.title, /\(fork\)/);

    const copy = await detail(jar, forked.id);
    assert.equal(copy.messages.length, original.messages.length);
    assert.notEqual(copy.messages[0]?.id, original.messages[0]?.id);
    assert.equal(copy.messages[0]?.content, original.messages[0]?.content);
    assert.equal(copy.messages[1]?.parent_message_id, copy.messages[0]?.id);
  });
});

describe('temporary chat and history actions', () => {
  test('a temporary chat is hidden from the regular list until converted', async () => {
    const jar = freshJar('temp');
    const chat = await createChat(jar, { temporary: true });

    assert.equal(chat.is_temporary, 1);
    assert.ok(chat.expires_at, 'a retention deadline is set');

    const regular = await list(jar);
    assert.equal(regular.some((entry) => entry.id === chat.id), false);

    const temporaryOnly = await list(jar, '?temporary=only');
    assert.equal(temporaryOnly.some((entry) => entry.id === chat.id), true);

    const converted = await jar.patch(`/api/chats/${chat.id}`, { temporary: false });
    assert.equal(converted.status, 200);

    const after = await list(jar);
    assert.equal(after.some((entry) => entry.id === chat.id), true);
  });

  test('pin, archive, trash and restore are reflected in the list', async () => {
    const jar = freshJar('history');
    const chat = await createChat(jar, { title: 'Pinned candidate' });

    assert.equal((await jar.patch(`/api/chats/${chat.id}`, { pinned: true })).status, 200);
    assert.equal((await list(jar, '?pinned=true')).length, 1);

    assert.equal((await jar.patch(`/api/chats/${chat.id}`, { archived: true })).status, 200);
    assert.equal((await list(jar)).length, 0);
    assert.equal((await list(jar, '?scope=archived')).length, 1);

    assert.equal((await jar.delete(`/api/chats/${chat.id}`)).status, 204);
    assert.equal((await list(jar, '?trash=true')).length, 1);

    assert.equal((await jar.post(`/api/chats/${chat.id}/restore`)).status, 200);
    assert.equal((await list(jar, '?scope=archived')).length, 1);
  });

  test('bulk actions only touch the caller\'s own conversations', async () => {
    const owner = freshJar('bulk-owner');
    const stranger = freshJar('bulk-stranger');

    const chats = [await createChat(owner), await createChat(owner)];
    const foreign = await createChat(stranger);

    const res = await owner.post('/api/chats/bulk', {
      action: 'archive',
      ids: [...chats.map((chat) => chat.id), foreign.id],
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { changed: number; ids: string[] };
    assert.equal(body.changed, 2);
    assert.equal(body.ids.includes(foreign.id), false);

    assert.equal((await list(owner, '?scope=archived')).length, 2);
    assert.equal((await list(stranger)).length, 1);
  });

  test('filters by search text, model and sort order', async () => {
    const jar = freshJar('filters');
    await createChat(jar, { title: 'Alpha notes' });
    await createChat(jar, { title: 'Beta notes' });
    await createChat(jar, { title: 'Gamma' });

    assert.equal((await list(jar, '?q=notes')).length, 2);
    assert.equal((await list(jar, '?sort=alphabetical'))[0]?.title, 'Alpha notes');
    assert.equal((await list(jar, '?from=2000-01-01')).length, 3);
    assert.equal((await list(jar, '?to=2000-01-01')).length, 0);
  });
});

describe('export and import', () => {
  test('exports every format, including a real PDF', async () => {
    const jar = freshJar('export');
    const chat = await createChat(jar);
    await sendMessage(jar, chat.id, 'Export this please');

    const json = await jar.get(`/api/chats/${chat.id}/export?format=json`);
    assert.equal(json.status, 200);
    assert.match(json.headers.get('content-type') ?? '', /application\/json/);
    const parsed = (await json.json()) as {
      conversation: { title: string };
      messages: { id: string; role: string; parent_message_id: string | null }[];
    };
    assert.equal(parsed.messages.length, 2);
    assert.equal(parsed.messages[1]?.parent_message_id, parsed.messages[0]?.id);

    const markdown = await jar.get(`/api/chats/${chat.id}/export?format=markdown`);
    assert.match(await markdown.text(), /^# /);

    const txt = await jar.get(`/api/chats/${chat.id}/export?format=txt`);
    assert.match(await txt.text(), /\[User\]/);

    const html = await jar.get(`/api/chats/${chat.id}/export?format=html`);
    assert.match(await html.text(), /<!doctype html>/i);

    const pdf = await jar.get(`/api/chats/${chat.id}/export?format=pdf`);
    assert.equal(pdf.status, 200);
    assert.match(pdf.headers.get('content-type') ?? '', /application\/pdf/);
    const bytes = Buffer.from(await pdf.arrayBuffer());
    assert.equal(bytes.subarray(0, 8).toString('latin1'), '%PDF-1.4');
    assert.match(bytes.toString('latin1'), /%%EOF/);
  });

  test('rejects an unsupported export format', async () => {
    const jar = freshJar('export-bad');
    const chat = await createChat(jar);
    // Slice 3.2 added DOCX and CSV; XML is still not a supported format.
    assert.equal((await jar.get(`/api/chats/${chat.id}/export?format=xml`)).status, 400);
  });

  test('imports a JSON transcript and a Markdown one', async () => {
    const jar = freshJar('import');

    const jsonRes = await jar.post('/api/chats/import', {
      title: 'Imported JSON',
      messages: [
        { role: 'user', content: 'hello' },
        { role: 'assistant', content: 'hi there' },
      ],
    });
    assert.equal(jsonRes.status, 201);
    const imported = ((await jsonRes.json()) as { conversation: Thread }).conversation;
    const body = await detail(jar, imported.id);
    assert.equal(body.conversation.title, 'Imported JSON');
    assert.equal(body.messages.length, 2);
    assert.equal(body.messages[1]?.parent_message_id, body.messages[0]?.id);

    const mdRes = await jar.post('/api/chats/import', {
      content: '# From markdown\n\n## User\nfirst\n\n## Assistant\nsecond\n',
    });
    assert.equal(mdRes.status, 201);
    const md = ((await mdRes.json()) as { conversation: Thread }).conversation;
    const mdBody = await detail(jar, md.id);
    assert.equal(mdBody.conversation.title, 'From markdown');
    assert.equal(mdBody.messages.length, 2);
    assert.equal(mdBody.messages[0]?.content, 'first');
  });

  test('rejects an import with no usable messages', async () => {
    const jar = freshJar('import-bad');
    assert.equal((await jar.post('/api/chats/import', { messages: [] })).status, 400);
    assert.equal((await jar.post('/api/chats/import', {})).status, 400);
  });
});

describe('share links', () => {
  test('shares a conversation publicly with PII redacted', async () => {
    const jar = freshJar('share-public');
    const chat = await createChat(jar);
    await sendMessage(jar, chat.id, 'Email me at someone@example.com about 4111 1111 1111 1111');

    const created = await jar.post(`/api/chats/${chat.id}/shares`, {});
    assert.equal(created.status, 201);
    const share = ((await created.json()) as { share: { token: string; redact_pii: boolean } }).share;
    assert.equal(share.redact_pii, true);

    const read = await freshJar('share-reader').get(`/api/shares/${share.token}`);
    assert.equal(read.status, 200);
    const payload = (await read.json()) as {
      conversation: { title: string };
      messages: { content: string }[];
    };
    assert.equal(payload.messages.length, 2);
    const text = JSON.stringify(payload);
    assert.equal(text.includes('someone@example.com'), false);
    assert.equal(text.includes('4111 1111 1111 1111'), false);
    assert.match(text, /\[redacted\]/);
  });

  test('shares a single message only', async () => {
    const jar = freshJar('share-single');
    const chat = await createChat(jar);
    await sendMessage(jar, chat.id, 'First secret prompt');
    const body = await detail(jar, chat.id);
    const assistant = lastAssistant(body.messages);

    const created = await jar.post(`/api/chats/${chat.id}/shares`, {
      messageId: assistant.id,
      redactPii: false,
    });
    const share = ((await created.json()) as { share: { token: string } }).share;

    const read = await jar.get(`/api/shares/${share.token}`);
    const payload = (await read.json()) as { messages: { role: string }[] };
    assert.equal(payload.messages.length, 1);
    assert.equal(payload.messages[0]?.role, 'assistant');
  });

  test('a password-protected share needs its password', async () => {
    const jar = freshJar('share-password');
    const chat = await createChat(jar);
    await sendMessage(jar, chat.id, 'Protected content');

    const created = await jar.post(`/api/chats/${chat.id}/shares`, {
      visibility: 'password_protected',
      password: 'hunter2',
    });
    assert.equal(created.status, 201);
    const share = ((await created.json()) as { share: { token: string } }).share;

    const denied = await freshJar('share-nopass').get(`/api/shares/${share.token}`);
    assert.equal(denied.status, 401);
    assert.equal(
      ((await denied.json()) as { error: { code?: string } }).error.code,
      'share_password_required',
    );

    const wrong = await freshJar('share-wrong').get(`/api/shares/${share.token}?password=nope`);
    assert.equal(wrong.status, 401);

    const allowed = await freshJar('share-right').get(`/api/shares/${share.token}?password=hunter2`);
    assert.equal(allowed.status, 200);
  });

  test('revoking a link makes it unreadable and only the owner can revoke', async () => {
    const owner = freshJar('share-revoke');
    const chat = await createChat(owner);
    await sendMessage(owner, chat.id, 'Revocable');

    const created = await owner.post(`/api/chats/${chat.id}/shares`, {});
    const token = ((await created.json()) as { share: { token: string } }).share.token;

    const stranger = freshJar('share-stranger');
    assert.equal((await stranger.delete(`/api/chats/${chat.id}/shares/${token}`)).status, 404);

    assert.equal((await owner.delete(`/api/chats/${chat.id}/shares/${token}`)).status, 204);
    assert.equal((await freshJar('share-after').get(`/api/shares/${token}`)).status, 404);
  });

  test('rejects a malformed share token', async () => {
    assert.equal((await freshJar('share-bad').get('/api/shares/not-a-token')).status, 404);
  });
});

describe('compare responses', () => {
  test('stores one sibling answer per model', async () => {
    // BYOK routes require a real account, so this one signs up first.
    const jar = freshJar('compare');
    const signup = await jar.post('/api/auth/signup', {
      name: 'compare',
      email: `compare.${Date.now()}.${Math.floor(Math.random() * 1e6)}@example.com`,
      password: 'correct-horse-battery',
    });
    assert.equal(signup.status, 201);

    const keyRes = await jar.post('/api/byok/keys', {
      provider_slug: 'custom',
      label: 'Compare key',
      api_key: SECRET,
      base_url: `${stubBase}/v1`,
    });
    assert.equal(keyRes.status, 201);
    const key = ((await keyRes.json()) as { key: { id: string } }).key;

    const modelIds: string[] = [];
    for (const identifier of ['stub-model-a', 'stub-model-b']) {
      const res = await jar.post('/api/byok/models', {
        user_provider_key_id: key.id,
        model_identifier: identifier,
        display_name: identifier,
      });
      assert.equal(res.status, 201);
      modelIds.push(((await res.json()) as { model: { id: string } }).model.id);
    }

    const chat = await createChat(jar);
    const res = await jar.post(`/api/chats/${chat.id}/compare`, {
      prompt: 'Compare this',
      modelIds,
    });
    assert.equal(res.status, 200);

    const body = (await res.json()) as {
      results: { status: string; content: string; messageId: string | null }[];
    };
    assert.equal(body.results.length, 2);
    assert.equal(body.results.every((result) => result.status === 'completed'), true);
    assert.equal(body.results[0]?.content, 'stub reply');

    const tree = await detail(jar, chat.id);
    const assistants = tree.messages.filter((message) => message.role === 'assistant');
    assert.equal(assistants.length, 1, 'the active branch shows one of the siblings');
    assert.equal(lastAssistant(tree.messages).sibling_count, 2);
  });
});

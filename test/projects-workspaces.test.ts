/**
 * Projects, workspaces and collaboration RBAC (Sections 10.1–10.3).
 *
 * One HTTP server for the file, torn down in a file-level `after`, so
 * `npm test` exits without a dangling listener.
 */

import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { CookieJar, TestServer } from './helpers.ts';

process.env.DATABASE_PATH = path.join(tmpdir(), `chatbotai-projects-${randomUUID()}.db`);
process.env.AI_PROVIDER = 'mock';
process.env.BYOK_ENCRYPTION_KEY = randomBytes(32).toString('base64');
process.env.CHAT_RATE_LIMIT_PER_OWNER = '1000';
process.env.CHAT_RATE_LIMIT_PER_IP = '1000';
process.env.PLATFORM_FREE_DAILY_MESSAGE_CAP = '1000';

const { CookieJar: Jar, createTestServer } = await import('./helpers.ts');

let server: TestServer;

before(async () => {
  server = await createTestServer();
});

after(async () => {
  await server.close();
});

let counter = 0;

interface Account {
  jar: CookieJar;
  email: string;
  id: string;
}

async function account(label: string): Promise<Account> {
  counter += 1;
  const email = `${label}-${counter}@example.test`;
  const jar = new Jar({ baseUrl: server.baseUrl, name: `${label}-${counter}` });
  const res = await jar.post('/api/auth/signup', {
    email,
    name: `${label} tester`,
    password: 'password123',
  });
  const text = await res.text();
  assert.equal(res.status, 201, text);
  const body = JSON.parse(text) as { user: { id: string } };
  return { jar, email, id: body.user.id };
}

function expectStatus(res: Response, status: number, body: string) {
  assert.equal(res.status, status, body);
}

interface Project {
  id: string;
  name: string;
  role: string;
  is_favorite: boolean;
  custom_instructions?: string;
}

async function createProject(jar: CookieJar, name: string): Promise<Project> {
  const res = await jar.post('/api/projects', { name });
  const text = await res.text();
  expectStatus(res, 201, text);
  return (JSON.parse(text) as { project: Project }).project;
}

async function createChat(jar: CookieJar, title?: string): Promise<string> {
  const res = await jar.post('/api/chats', title === undefined ? {} : { title });
  const text = await res.text();
  expectStatus(res, 201, text);
  return (JSON.parse(text) as { conversation: { id: string } }).conversation.id;
}

describe('projects', () => {
  test('create, list, edit and delete a project', async () => {
    const { jar } = await account('owner');
    const project = await createProject(jar, 'Launch plan');

    const listRes = await jar.get('/api/projects');
    expectStatus(listRes, 200, await listRes.clone().text());
    const list = (await listRes.json()) as { projects: Project[] };
    assert.equal(list.projects.length, 1);
    assert.equal(list.projects[0]?.name, 'Launch plan');

    const patchRes = await jar.patch(`/api/projects/${project.id}`, {
      name: 'Launch plan v2',
      customInstructions: 'Always answer in bullet points.',
      isFavorite: true,
    });
    const patchText = await patchRes.text();
    expectStatus(patchRes, 200, patchText);
    const patched = (JSON.parse(patchText) as { project: Project }).project;
    assert.equal(patched.name, 'Launch plan v2');
    assert.equal(patched.is_favorite, true);

    const detailRes = await jar.get(`/api/projects/${project.id}`);
    expectStatus(detailRes, 200, await detailRes.clone().text());
    const detail = (await detailRes.json()) as {
      project: Project;
      chats: unknown[];
      files: unknown[];
      memories: unknown[];
      members: unknown[];
      activity: Array<{ action: string }>;
    };
    assert.equal(detail.project.custom_instructions, 'Always answer in bullet points.');
    assert.deepEqual(detail.chats, []);
    assert.ok(detail.activity.some((entry) => entry.action === 'updated'));

    const del = await jar.delete(`/api/projects/${project.id}`);
    expectStatus(del, 204, await del.text());
    expectStatus(await jar.get(`/api/projects/${project.id}`), 404, 'deleted project should be gone');
  });

  test('a project holds chats, memories and reports missing files', async () => {
    const { jar } = await account('assign');
    const project = await createProject(jar, 'Research');
    const chatId = await createChat(jar, 'Deep dive');

    expectStatus(
      await jar.post(`/api/projects/${project.id}/chats`, { conversationId: chatId }),
      201,
      'chat should be added',
    );

    const detail = (await (await jar.get(`/api/projects/${project.id}`)).json()) as {
      chats: Array<{ id: string; title: string }>;
    };
    assert.equal(detail.chats.length, 1);
    assert.equal(detail.chats[0]?.id, chatId);

    // Moving through the conversation endpoint is the same writer.
    const second = await createProject(jar, 'Second');
    expectStatus(
      await jar.patch(`/api/conversations/${chatId}/project`, { projectId: second.id }),
      200,
      'chat should move',
    );
    const moved = (await (await jar.get(`/api/projects/${second.id}`)).json()) as {
      chats: Array<{ id: string }>;
    };
    assert.deepEqual(moved.chats.map((chat) => chat.id), [chatId]);

    expectStatus(
      await jar.delete(`/api/projects/${second.id}/chats/${chatId}`),
      204,
      'chat should be removed',
    );
    const emptied = (await (await jar.get(`/api/projects/${second.id}`)).json()) as { chats: unknown[] };
    assert.deepEqual(emptied.chats, []);

    const memoryRes = await jar.post(`/api/projects/${project.id}/memory`, {
      content: 'The client prefers metric units.',
      category: 'projects',
    });
    expectStatus(memoryRes, 201, await memoryRes.clone().text());
    const memoryDetail = (await (await jar.get(`/api/projects/${project.id}`)).json()) as {
      memories: Array<{ content: string }>;
    };
    assert.ok(memoryDetail.memories.some((memory) => memory.content === 'The client prefers metric units.'));

    // A file that is not the caller's own upload is refused, not attached.
    expectStatus(
      await jar.post(`/api/projects/${project.id}/files`, { fileId: 'not-a-real-file' }),
      404,
      'foreign file must be rejected',
    );
  });

  test('members: editor writes, read_only reads, only the owner deletes', async () => {
    const owner = await account('proj-owner');
    const editor = await account('proj-editor');
    const reader = await account('proj-reader');
    const outsider = await account('proj-outsider');
    const project = await createProject(owner.jar, 'Shared');

    const invite = await owner.jar.post(`/api/projects/${project.id}/members`, {
      email: editor.email,
      role: 'editor',
    });
    expectStatus(invite, 201, await invite.clone().text());
    expectStatus(
      await owner.jar.post(`/api/projects/${project.id}/members`, {
        email: reader.email,
        role: 'read_only',
      }),
      201,
      'reader invite',
    );

    // Everyone can read.
    for (const member of [editor, reader]) {
      expectStatus(await member.jar.get(`/api/projects/${project.id}`), 200, 'member read');
      expectStatus(await member.jar.get(`/api/projects/${project.id}/members`), 200, 'member list');
    }

    // Editor may edit and add a chat of their own.
    expectStatus(
      await editor.jar.patch(`/api/projects/${project.id}`, { description: 'edited by a member' }),
      200,
      'editor edit',
    );
    const editorChat = await createChat(editor.jar, 'Editor chat');
    expectStatus(
      await editor.jar.post(`/api/projects/${project.id}/chats`, { conversationId: editorChat }),
      201,
      'editor adds chat',
    );

    // Read-only may not mutate anything.
    expectStatus(
      await reader.jar.patch(`/api/projects/${project.id}`, { name: 'nope' }),
      403,
      'read_only must not edit',
    );
    expectStatus(
      await reader.jar.post(`/api/projects/${project.id}/memory`, { content: 'nope' }),
      403,
      'read_only must not write memory',
    );

    // Member management and deletion stay with the owner.
    expectStatus(
      await editor.jar.post(`/api/projects/${project.id}/members`, {
        email: outsider.email,
        role: 'editor',
      }),
      403,
      'editor must not invite',
    );
    expectStatus(await editor.jar.delete(`/api/projects/${project.id}`), 403, 'editor must not delete');

    // A non-member sees nothing at all.
    expectStatus(await outsider.jar.get(`/api/projects/${project.id}`), 404, 'outsider read');

    // Role changes are applied by the owner.
    const promote = await owner.jar.patch(`/api/projects/${project.id}/members/${reader.id}`, {
      role: 'editor',
    });
    expectStatus(promote, 200, await promote.clone().text());
    expectStatus(
      await reader.jar.patch(`/api/projects/${project.id}`, { description: 'now allowed' }),
      200,
      'promoted member can edit',
    );

    // Revoking takes the access away.
    expectStatus(
      await owner.jar.delete(`/api/projects/${project.id}/members/${reader.id}`),
      204,
      'revoke',
    );
    expectStatus(await reader.jar.get(`/api/projects/${project.id}`), 404, 'revoked member read');

    expectStatus(await owner.jar.delete(`/api/projects/${project.id}`), 204, 'owner delete');
  });
});

describe('workspaces', () => {
  test('a workspace scopes projects and aggregates its dashboard', async () => {
    const { jar } = await account('workspace');
    const created = await jar.post('/api/workspaces', {
      name: 'Studio',
      customInstructions: 'Keep replies short.',
    });
    const createdText = await created.text();
    expectStatus(created, 201, createdText);
    const workspace = (JSON.parse(createdText) as { workspace: { id: string; is_default: number } }).workspace;
    assert.equal(workspace.is_default, 1);

    const projectRes = await jar.post('/api/projects', {
      name: 'Studio site',
      workspaceId: workspace.id,
    });
    expectStatus(projectRes, 201, await projectRes.clone().text());

    const list = (await (await jar.get('/api/workspaces')).json()) as {
      workspaces: Array<{ id: string; summary: { projects: number } }>;
    };
    const found = list.workspaces.find((entry) => entry.id === workspace.id);
    assert.ok(found, 'workspace should be listed');
    assert.equal(found.summary.projects, 1);

    const dashboard = (await (await jar.get(`/api/workspaces/${workspace.id}`)).json()) as {
      role: string;
      projects: Array<{ name: string }>;
      summary: { projects: number };
      activity: unknown[];
    };
    assert.equal(dashboard.role, 'owner');
    assert.deepEqual(dashboard.projects.map((project) => project.name), ['Studio site']);
    assert.equal(dashboard.summary.projects, 1);
  });

  test('workspace roles gate writes', async () => {
    const owner = await account('ws-owner');
    const member = await account('ws-member');
    const outsider = await account('ws-outsider');

    const created = await owner.jar.post('/api/workspaces', { name: 'Team' });
    const workspace = ((await created.json()) as { workspace: { id: string } }).workspace;

    expectStatus(
      await owner.jar.post(`/api/workspaces/${workspace.id}/members`, {
        email: member.email,
        role: 'read_only',
      }),
      201,
      'workspace invite',
    );

    expectStatus(await member.jar.get(`/api/workspaces/${workspace.id}`), 200, 'member read');
    expectStatus(
      await member.jar.patch(`/api/workspaces/${workspace.id}`, { name: 'renamed' }),
      403,
      'read_only workspace write',
    );
    expectStatus(await outsider.jar.get(`/api/workspaces/${workspace.id}`), 404, 'outsider read');
    expectStatus(await member.jar.delete(`/api/workspaces/${workspace.id}`), 403, 'member delete');
    expectStatus(await owner.jar.delete(`/api/workspaces/${workspace.id}`), 204, 'owner delete');
  });
});

describe('project isolation', () => {
  test('one user cannot read or move another user\'s chat into a project', async () => {
    const first = await account('iso-a');
    const second = await account('iso-b');
    const project = await createProject(first.jar, 'Private');
    const foreignChat = await createChat(second.jar, 'Not yours');

    expectStatus(
      await first.jar.post(`/api/projects/${project.id}/chats`, { conversationId: foreignChat }),
      404,
      'foreign chat must not be attached',
    );
    expectStatus(await second.jar.get(`/api/projects/${project.id}`), 404, 'foreign project read');
    expectStatus(await second.jar.delete(`/api/projects/${project.id}`), 404, 'foreign delete');
  });
});

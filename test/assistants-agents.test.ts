/**
 * Custom assistants, agent runs and their RBAC (Sections 9 and 23.3).
 *
 * One HTTP server for the file, torn down in a file-level `after`, so `npm
 * test` exits without a dangling listener.
 */

import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { CookieJar, SseEvent, TestServer } from './helpers.ts';

process.env.DATABASE_PATH = path.join(tmpdir(), `chatbotai-assistants-${randomUUID()}.db`);
process.env.AI_PROVIDER = 'mock';
process.env.BYOK_ENCRYPTION_KEY = randomBytes(32).toString('base64');
process.env.CHAT_RATE_LIMIT_PER_OWNER = '1000';
process.env.CHAT_RATE_LIMIT_PER_IP = '1000';
process.env.PLATFORM_FREE_DAILY_MESSAGE_CAP = '1000';

const { CookieJar: Jar, createTestServer, parseSse } = await import('./helpers.ts');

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

async function json<T>(res: Response): Promise<T> {
  const text = await res.text();
  assert.ok(res.ok, `${res.status} ${text}`);
  return JSON.parse(text) as T;
}

async function runAgent(jar: CookieJar, body: Record<string, unknown>): Promise<SseEvent[]> {
  const res = await jar.post('/api/agents/run', body);
  const text = await res.text();
  assert.equal(res.status, 200, text);
  return parseSse(text);
}

interface AssistantBody {
  id: string;
  name: string;
  visibility: string;
  category: string;
  is_builtin: boolean;
  is_favorite: boolean;
  rating_avg: number;
  rating_count: number;
  tools: Array<{ key: string; enabled: boolean }>;
  conversation_starters: string[];
  behavior_config: Record<string, unknown>;
}

interface LibraryBody {
  assistants: AssistantBody[];
  total: number;
}

interface DetailBody {
  assistant: AssistantBody;
  context: { prompt: string; allowedTools: string[]; starters: string[] };
}

interface AgentDone {
  status: string;
  completed: number;
  failed: number;
  runId: string;
}

interface AgentDetail {
  run: { id: string; status: string; goal: string; plan: { steps: unknown[] } };
  steps: Array<{ kind: string; tool_key: string | null; status: string; error: string | null }>;
  logs: Array<{ kind: string; status: string }>;
}

describe('assistant library', () => {
  test('seeds the six built-in archetypes into Featured, not My Assistants', async () => {
    const user = await account('library');

    const featured = await json<LibraryBody>(await user.jar.get('/api/assistants?view=featured'));
    assert.ok(featured.total >= 6, 'six built-ins are seeded');
    const categories = new Set(featured.assistants.map((assistant) => assistant.category));
    for (const category of ['coding', 'study', 'writing', 'data_analyst', 'research', 'business']) {
      assert.ok(categories.has(category), `featured has a ${category} assistant`);
    }
    assert.ok(featured.assistants.every((assistant) => assistant.is_builtin === true));

    const mine = await json<LibraryBody>(await user.jar.get('/api/assistants?view=mine'));
    assert.equal(mine.total, 0, 'built-ins are not counted as the account\'s own');
  });

  test('creates, previews, edits, duplicates, rates and favourites an assistant', async () => {
    const user = await account('crud');

    const created = await json<{ assistant: AssistantBody }>(
      await user.jar.post('/api/assistants', {
        name: 'Code Reviewer',
        description: 'Reviews diffs for bugs.',
        systemInstruction: 'You review code for correctness and name every risk.',
        behaviorConfig: { temperature: 'precise' },
        responseStyle: 'concise',
        greetingMessage: 'Paste a diff and I will review it.',
        conversationStarters: ['Review this function', 'Find the bug'],
        category: 'coding',
        visibility: 'private',
        tools: ['calculator', 'summarizer'],
      }),
    );
    assert.equal(created.assistant.name, 'Code Reviewer');
    assert.equal(created.assistant.category, 'coding');
    assert.deepEqual(created.assistant.conversation_starters, ['Review this function', 'Find the bug']);
    const enabled = created.assistant.tools.filter((tool) => tool.enabled).map((tool) => tool.key);
    assert.deepEqual(enabled.sort(), ['calculator', 'summarizer']);

    const detail = await json<DetailBody>(await user.jar.get(`/api/assistants/${created.assistant.id}`));
    assert.match(detail.context.prompt, /You review code for correctness/);
    assert.match(detail.context.prompt, /only these tools: calculator, summarizer/);
    assert.deepEqual(detail.context.allowedTools.sort(), ['calculator', 'summarizer']);

    const preview = await json<{ preview: { prompt: string; starters: string[]; greeting: string } }>(
      await user.jar.get(`/api/assistants/${created.assistant.id}/preview`),
    );
    assert.match(preview.preview.prompt, /Code Reviewer/);
    assert.equal(preview.preview.starters.length, 2);
    assert.match(preview.preview.greeting, /Paste a diff/);

    const patched = await json<{ assistant: AssistantBody }>(
      await user.jar.patch(`/api/assistants/${created.assistant.id}`, {
        name: 'Senior Reviewer',
        tools: ['calculator'],
        greetingMessage: 'Show me the diff.',
      }),
    );
    assert.equal(patched.assistant.name, 'Senior Reviewer');
    const enabledAfter = patched.assistant.tools.filter((tool) => tool.enabled).map((tool) => tool.key);
    assert.deepEqual(enabledAfter, ['calculator']);

    const copy = await json<{ assistant: AssistantBody }>(
      await user.jar.post(`/api/assistants/${created.assistant.id}/duplicate`, {}),
    );
    assert.notEqual(copy.assistant.id, created.assistant.id);
    assert.match(copy.assistant.name, /copy/i);
    assert.equal(copy.assistant.visibility, 'private');

    const firstRating = await json<{ rating_avg: number; rating_count: number; my_rating: number }>(
      await user.jar.post(`/api/assistants/${created.assistant.id}/rate`, { rating: 5, feedback: 'Great' }),
    );
    assert.equal(firstRating.rating_avg, 5);
    assert.equal(firstRating.rating_count, 1);

    const secondRating = await json<{ rating_avg: number; rating_count: number }>(
      await user.jar.post(`/api/assistants/${created.assistant.id}/rate`, { rating: 3 }),
    );
    assert.equal(secondRating.rating_avg, 3);
    assert.equal(secondRating.rating_count, 1, 'one rating per user is updated, not duplicated');

    const favourite = await json<{ is_favorite: boolean }>(
      await user.jar.post(`/api/assistants/${created.assistant.id}/favorite`, { favorite: true }),
    );
    assert.equal(favourite.is_favorite, true);
    const favourites = await json<LibraryBody>(await user.jar.get('/api/assistants?view=mine&favorites=1'));
    assert.equal(favourites.total, 1);

    const listed = await json<LibraryBody>(await user.jar.get('/api/assistants?view=mine'));
    assert.equal(listed.total, 2, 'the assistant and its copy are mine');

    const removed = await user.jar.delete(`/api/assistants/${copy.assistant.id}`);
    assert.equal(removed.status, 204);
    const gone = await user.jar.get(`/api/assistants/${copy.assistant.id}`);
    assert.equal(gone.status, 404);
  });

  test('refuses invalid ratings and unknown tool keys', async () => {
    const user = await account('validation');
    const created = await json<{ assistant: AssistantBody }>(
      await user.jar.post('/api/assistants', { name: 'Strict', tools: [] }),
    );
    assert.equal(created.assistant.tools.some((tool) => tool.enabled), false);

    const badRating = await user.jar.post(`/api/assistants/${created.assistant.id}/rate`, { rating: 9 });
    assert.equal(badRating.status, 400);

    const badTool = await user.jar.post('/api/assistants', { name: 'Bad tool', tools: ['teleport'] });
    assert.equal(badTool.status, 400);
  });
});

describe('assistant permissions', () => {
  test('keeps a private assistant invisible and read-only for other accounts', async () => {
    const owner = await account('owner');
    const stranger = await account('stranger');

    const created = await json<{ assistant: AssistantBody }>(
      await owner.jar.post('/api/assistants', {
        name: 'Private Notes',
        systemInstruction: 'Never reveal the vault.',
        visibility: 'private',
      }),
    );

    const hidden = await stranger.jar.get(`/api/assistants/${created.assistant.id}`);
    assert.equal(hidden.status, 404);
    const strangerList = await json<LibraryBody>(await stranger.jar.get('/api/assistants?view=all'));
    assert.equal(strangerList.assistants.some((entry) => entry.id === created.assistant.id), false);

    const edit = await stranger.jar.patch(`/api/assistants/${created.assistant.id}`, { name: 'Stolen' });
    assert.equal(edit.status, 404);

    const madePublic = await json<{ assistant: AssistantBody }>(
      await owner.jar.patch(`/api/assistants/${created.assistant.id}`, { visibility: 'public' }),
    );
    assert.equal(madePublic.assistant.visibility, 'public');

    const visible = await json<DetailBody>(await stranger.jar.get(`/api/assistants/${created.assistant.id}`));
    assert.match(visible.context.prompt, /Never reveal the vault/);
    assert.equal(visible.assistant.is_builtin, false);

    const strangerEdit = await stranger.jar.patch(`/api/assistants/${created.assistant.id}`, { name: 'Stolen' });
    assert.equal(strangerEdit.status, 404);
    const strangerDelete = await stranger.jar.delete(`/api/assistants/${created.assistant.id}`);
    assert.equal(strangerDelete.status, 404);

    const chat = await json<{ conversation: { id: string; assistant_id: string | null }; greeting: string }>(
      await stranger.jar.post(`/api/assistants/${created.assistant.id}/chat`, {}),
    );
    assert.equal(chat.conversation.assistant_id, created.assistant.id);
    assert.equal(chat.greeting, null, 'no greeting was configured');
  });

  test('reports reserved visibility and a foreign assistant chat as 404', async () => {
    const owner = await account('visibility');
    const stranger = await account('outsider');

    const reserved = await owner.jar.post('/api/assistants', { name: 'Fake featured', visibility: 'featured' });
    assert.equal(reserved.status, 400);

    const created = await json<{ assistant: AssistantBody }>(
      await owner.jar.post('/api/assistants', { name: 'Mine only' }),
    );
    const chat = await stranger.jar.post(`/api/assistants/${created.assistant.id}/chat`, {});
    assert.equal(chat.status, 404);
  });

  test('gates tool execution by the assistant switches', async () => {
    const user = await account('gating');
    const created = await json<{ assistant: AssistantBody }>(
      await user.jar.post('/api/assistants', { name: 'Calculator only', tools: ['calculator'] }),
    );

    const allowed = await user.jar.post('/api/tools/calculator/execute', {
      assistantId: created.assistant.id,
      input: { expression: '6 * 7' },
    });
    assert.equal(allowed.status, 200);
    const allowedBody = (await allowed.json()) as { ok: boolean; result: { value: number } };
    assert.equal(allowedBody.ok, true);
    assert.equal(allowedBody.result.value, 42);

    const refused = await user.jar.post('/api/tools/summarizer/execute', {
      assistantId: created.assistant.id,
      input: { text: 'A long text that the assistant did not enable.' },
    });
    assert.equal(refused.status, 403);
    const refusedBody = (await refused.json()) as { error: { code: string } };
    assert.equal(refusedBody.error.code, 'tool_not_allowed');

    const foreign = await user.jar.post('/api/tools/calculator/execute', { assistantId: randomUUID() });
    assert.equal(foreign.status, 404);
  });
});

describe('agent runs', () => {
  test('plans, executes several steps and records an inspectable log', async () => {
    const user = await account('agent');

    const events = await runAgent(user.jar, {
      goal: 'Calculate 2 + 3 and then summarise the outcome.',
      tools: ['calculator', 'summarizer'],
    });
    const plan = events.find(([name]) => name === 'plan')?.[1] as
      | { runId: string; steps: Array<{ toolKey: string }>; refused: unknown[] }
      | undefined;
    assert.ok(plan, 'a plan event arrived');
    assert.deepEqual(plan.steps.map((step) => step.toolKey), ['calculator', 'summarizer']);
    assert.deepEqual(plan.refused, []);

    const completed = events.filter(([name]) => name === 'step_completed');
    assert.equal(completed.length, 2);
    const done = events.find(([name]) => name === 'done')?.[1] as AgentDone | undefined;
    assert.ok(done);
    assert.equal(done.status, 'completed');
    assert.equal(done.completed, 2);
    assert.equal(done.failed, 0);

    const detail = await json<AgentDetail>(await user.jar.get(`/api/agents/runs/${plan.runId}`));
    assert.equal(detail.run.status, 'completed');
    assert.ok(detail.steps.some((step) => step.kind === 'plan'));
    assert.ok(detail.steps.some((step) => step.kind === 'answer'));
    assert.equal(detail.steps.filter((step) => step.kind === 'tool' && step.status === 'completed').length, 2);
    assert.ok(detail.logs.length >= 3);

    const runs = await json<{ runs: Array<{ id: string }> }>(await user.jar.get('/api/agents/runs'));
    assert.ok(runs.runs.some((run) => run.id === plan.runId));
  });

  test('honours the maxSteps budget and records what it dropped', async () => {
    const user = await account('budget');
    const events = await runAgent(user.jar, {
      goal: 'Calculate 1 + 1, summarise it and translate it.',
      tools: ['calculator', 'summarizer', 'translator'],
      maxSteps: 2,
    });
    const plan = events.find(([name]) => name === 'plan')?.[1] as
      | { steps: Array<{ toolKey: string }>; refused: Array<{ key: string; reason: string }>; maxSteps: number }
      | undefined;
    assert.ok(plan);
    assert.equal(plan.maxSteps, 2);
    assert.equal(plan.steps.length, 1, 'one tool step plus the plan itself');
    assert.equal(plan.steps[0]?.toolKey, 'calculator');
    assert.deepEqual(
      plan.refused.map((entry) => entry.reason).sort(),
      ['step_budget_exceeded', 'step_budget_exceeded'],
    );

    const done = events.find(([name]) => name === 'done')?.[1] as AgentDone | undefined;
    assert.equal(done?.completed, 1);
  });

  test('refuses tools the assistant did not enable instead of running them', async () => {
    const user = await account('agent-gate');
    const assistant = await json<{ assistant: AssistantBody }>(
      await user.jar.post('/api/assistants', {
        name: 'Local maths',
        tools: ['calculator'],
        behaviorConfig: { approvalRequired: ['calculator'] },
      }),
    );

    const events = await runAgent(user.jar, {
      goal: 'Calculate 10 / 2',
      tools: ['calculator'],
      assistantId: assistant.assistant.id,
    });
    const plan = events.find(([name]) => name === 'plan')?.[1] as
      | { steps: Array<{ toolKey: string; requiresApproval: boolean }> }
      | undefined;
    assert.ok(plan);
    assert.equal(plan.steps[0]?.requiresApproval, true);

    const blocked = await runAgent(user.jar, {
      goal: 'Summarise this text.',
      tools: ['summarizer'],
      assistantId: assistant.assistant.id,
    });
    const refusedPlan = blocked.find(([name]) => name === 'plan')?.[1] as
      | { refused: Array<{ key: string; reason: string }> }
      | undefined;
    assert.deepEqual(refusedPlan?.refused, [{ key: 'summarizer', reason: 'assistant_tool_disabled' }]);
  });

  test('pauses at a human approval checkpoint, resumes on approve and cancels on reject', async () => {
    const user = await account('approval');
    const assistant = await json<{ assistant: AssistantBody }>(
      await user.jar.post('/api/assistants', {
        name: 'Approval required',
        tools: ['calculator', 'summarizer'],
        behaviorConfig: { approvalRequired: ['calculator'] },
      }),
    );

    const paused = await runAgent(user.jar, {
      goal: 'Calculate 9 * 9 and summarise it.',
      tools: ['calculator', 'summarizer'],
      assistantId: assistant.assistant.id,
    });
    assert.ok(paused.some(([name]) => name === 'approval_required'));
    assert.equal(paused.some(([name]) => name === 'step_completed'), false);
    const pausedPlan = paused.find(([name]) => name === 'plan')?.[1] as { runId: string };
    const approval = paused.find(([name]) => name === 'approval_required')?.[1] as {
      step: { id: string; tool_key: string; status: string };
    };
    assert.equal(approval.step.status, 'awaiting_approval');
    assert.equal(approval.step.tool_key, 'calculator');

    const waiting = await json<AgentDetail>(await user.jar.get(`/api/agents/runs/${pausedPlan.runId}`));
    assert.equal(waiting.run.status, 'awaiting_approval');

    const approved = await json<{
      run: { status: string };
      steps: Array<{ tool_key: string | null; status: string }>;
      events: Array<{ event: string }>;
    }>(
      await user.jar.post(`/api/agents/runs/${pausedPlan.runId}/approve`, {
        decision: 'approve',
        stepId: approval.step.id,
      }),
    );
    assert.equal(approved.run.status, 'completed');
    const calculatorStep = approved.steps.find((step) => step.tool_key === 'calculator');
    assert.equal(calculatorStep?.status, 'completed');
    assert.ok(approved.events.some((entry) => entry.event === 'step_completed'));

    const second = await runAgent(user.jar, {
      goal: 'Calculate 4 * 4',
      tools: ['calculator'],
      assistantId: assistant.assistant.id,
    });
    const secondPlan = second.find(([name]) => name === 'plan')?.[1] as { runId: string };
    const rejected = await json<{ run: { status: string }; steps: Array<{ status: string }> }>(
      await user.jar.post(`/api/agents/runs/${secondPlan.runId}/approve`, { decision: 'reject' }),
    );
    assert.equal(rejected.run.status, 'cancelled');
    assert.ok(rejected.steps.some((step) => step.status === 'rejected'));

    const third = await runAgent(user.jar, {
      goal: 'Calculate 5 * 5',
      tools: ['calculator'],
      assistantId: assistant.assistant.id,
    });
    const thirdPlan = third.find(([name]) => name === 'plan')?.[1] as { runId: string };
    const cancelled = await json<{ cancelled: boolean; run: { status: string } }>(
      await user.jar.post(`/api/agents/runs/${thirdPlan.runId}/cancel`, {}),
    );
    assert.equal(cancelled.cancelled, true);
    assert.equal(cancelled.run.status, 'cancelled');
  });

  test('recovers from a failed tool, then reports an honest failure', async () => {
    const user = await account('recovery');
    const events = await runAgent(user.jar, {
      goal: 'Calculate everything without any digits.',
      tools: ['calculator'],
    });
    assert.ok(events.some(([name]) => name === 'error'), 'the failed step is reported');
    const done = events.find(([name]) => name === 'done')?.[1] as AgentDone | undefined;
    assert.equal(done?.status, 'failed');
    assert.equal(done?.failed, 1);

    const detail = await json<AgentDetail>(await user.jar.get(`/api/agents/runs/${done?.runId}`));
    assert.equal(detail.run.status, 'failed');
    assert.ok(detail.steps.some((step) => step.kind === 'error'), 'a recovery row is recorded');
    const failedStep = detail.steps.find((step) => step.kind === 'tool');
    assert.equal(failedStep?.status, 'failed');
    assert.ok(String(failedStep?.error).length > 0, 'the failure reason is stored');
  });

  test('keeps runs private to their owner', async () => {
    const owner = await account('run-owner');
    const stranger = await account('run-stranger');
    const events = await runAgent(owner.jar, { goal: 'Calculate 3 + 3', tools: ['calculator'] });
    const plan = events.find(([name]) => name === 'plan')?.[1] as { runId: string };

    const read = await stranger.jar.get(`/api/agents/runs/${plan.runId}`);
    assert.equal(read.status, 404);
    const steps = await stranger.jar.get(`/api/agents/runs/${plan.runId}/steps`);
    assert.equal(steps.status, 404);
    const approve = await stranger.jar.post(`/api/agents/runs/${plan.runId}/approve`, { decision: 'approve' });
    assert.equal(approve.status, 404);
    const cancel = await stranger.jar.post(`/api/agents/runs/${plan.runId}/cancel`, {});
    assert.equal(cancel.status, 404);

    const unknown = await owner.jar.get(`/api/agents/runs/${randomUUID()}`);
    assert.equal(unknown.status, 404);
  });

  test('requires a goal and a signed-in session', async () => {
    const user = await account('agent-validation');
    const noGoal = await user.jar.post('/api/agents/run', {});
    assert.equal(noGoal.status, 400);

    const anonymous = await fetch(`${server.baseUrl}/api/agents/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ goal: 'test' }),
    });
    assert.equal(anonymous.status, 401);
    await anonymous.text();
  });
});

/**
 * Sandbox isolation, spreadsheet analysis, the 18 tools, collections and the
 * project prompt (Sections 10.1, 10.2, 13, 14, 15.2 and 23.3).
 *
 * One HTTP server for the file, torn down in a file-level `after`, so `npm
 * test` exits without a dangling listener. Every Python run happens in a child
 * process owned by the sandbox, and the route awaits it, so nothing is left
 * running once the response arrives.
 */

import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { CookieJar, TestServer } from './helpers.ts';

process.env.DATABASE_PATH = path.join(tmpdir(), `chatbotai-sandbox-${randomUUID()}.db`);
process.env.AI_PROVIDER = 'mock';
process.env.BYOK_ENCRYPTION_KEY = randomBytes(32).toString('base64');
process.env.OPENROUTER_API_KEY = 'sk-must-not-leak-into-the-sandbox';
process.env.CHAT_RATE_LIMIT_PER_OWNER = '1000';
process.env.CHAT_RATE_LIMIT_PER_IP = '1000';
process.env.PLATFORM_FREE_DAILY_MESSAGE_CAP = '1000';
delete process.env.SANDBOX_ALLOW_NETWORK;

const { CookieJar: Jar, createTestServer } = await import('./helpers.ts');
const { getDb } = await import('../src/db/index.ts');
const { buildXlsx } = await import('../src/services/files/xlsx-write.ts');
const { createUserMemory } = await import('../src/db/repositories/productivity.ts');
const { addProjectFile } = await import('../src/db/repositories/productivity.ts');
const { buildProjectContext } = await import('../src/services/projects/context.ts');

const db = getDb();

let server: TestServer;

before(async () => {
  server = await createTestServer();
});

after(async () => {
  await server.close();
  db.close();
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

const CSV = [
  'region,units,revenue',
  'North,10,100',
  'South,20,220',
  'East,30,330',
  'West,40,480',
  'North,15,150',
].join('\n');

interface SandboxRun {
  id: string;
  status: string;
  stdout: string;
  stderr: string;
  exit_code: number | null;
  duration_ms: number;
  error: string | null;
}

interface SandboxBody {
  run: SandboxRun;
  artifacts: Array<{ id: string; filename: string; mime_type: string }>;
  ok: boolean;
}

async function runSandbox(
  jar: CookieJar,
  code: string,
  extra: Record<string, unknown> = {},
): Promise<SandboxBody> {
  const res = await jar.post('/api/sandbox/runs', { code, ...extra });
  const text = await res.text();
  assert.ok(res.status === 200 || res.status === 201, text);
  return JSON.parse(text) as SandboxBody;
}

interface AnalysisBody {
  profile: {
    rows: number;
    columns: number;
    profile: Array<{
      name: string;
      type: string;
      count: number;
      missing: number;
      unique: number;
      mean?: number;
      median?: number;
      std?: number;
      min?: number;
      max?: number;
      p25?: number;
      p75?: number;
    }>;
    numericColumns: string[];
  };
  aggregations: Array<{ group: string; values: Record<string, number | string | null> }>;
  trend?: { direction: string; slope: number; forecast: Array<{ value: number }>; changePercent: number };
  comparison?: { leader: string | null; groups: unknown[] };
  charts: Array<{ config: { type: string; labels: string[]; series: unknown[] }; svg: string }>;
  chartData: Array<{ type: string }>;
  applied: string[];
  table: { headers: string[]; rows: unknown[][] };
}

describe('isolated python sandbox', () => {
  test('runs code, captures stdout and serves its artifacts as a ZIP', async () => {
    const user = await account('sandbox');
    const body = await runSandbox(
      user.jar,
      [
        'print("hello from the sandbox")',
        'open("chart.png", "wb").write(bytes.fromhex("89504e470d0a1a0a"))',
        'open("notes.txt", "w").write("kept")',
      ].join('\n'),
    );
    assert.equal(body.ok, true);
    assert.equal(body.run.status, 'completed');
    assert.match(body.run.stdout, /hello from the sandbox/);
    assert.ok(body.run.duration_ms >= 0);

    const names = body.artifacts.map((artifact) => artifact.filename);
    assert.ok(names.includes('chart.png'), `artifacts: ${names.join(', ')}`);
    assert.ok(names.includes('notes.txt'));
    const png = body.artifacts.find((artifact) => artifact.filename === 'chart.png');
    assert.match(String(png?.mime_type), /image\/png/);

    const zip = await user.jar.get(`/api/sandbox/runs/${body.run.id}/artifacts.zip`);
    assert.equal(zip.status, 200);
    assert.match(String(zip.headers.get('content-type')), /zip/);
    const bytes = Buffer.from(await zip.arrayBuffer());
    assert.equal(bytes.subarray(0, 2).toString('utf8'), 'PK');

    const artifact = await user.jar.get(`/api/sandbox/runs/${body.run.id}/artifacts/${png?.id}`);
    assert.equal(artifact.status, 200);
    assert.match(String(artifact.headers.get('content-type')), /image\/png/);
    assert.ok(Buffer.from(await artifact.arrayBuffer()).length > 0);

    const detail = await json<{ run: SandboxRun }>(await user.jar.get(`/api/sandbox/runs/${body.run.id}`));
    assert.equal(detail.run.id, body.run.id);
    const runs = await json<{ runs: SandboxRun[] }>(await user.jar.get('/api/sandbox/runs'));
    assert.ok(runs.runs.some((run) => run.id === body.run.id));
  });

  test('strips the server environment from the child process', async () => {
    const user = await account('sandbox-env');
    const body = await runSandbox(
      user.jar,
      ['import os', 'for key in ("OPENROUTER_API_KEY", "BYOK_ENCRYPTION_KEY", "DATABASE_PATH"):', '    print(key, "=", os.environ.get(key))'].join('\n'),
    );
    assert.equal(body.run.status, 'completed');
    assert.doesNotMatch(body.run.stdout, /sk-must-not-leak/);
    for (const key of ['OPENROUTER_API_KEY', 'BYOK_ENCRYPTION_KEY', 'DATABASE_PATH']) {
      assert.match(body.run.stdout, new RegExp(`${key} = None`), `${key} is absent`);
    }
  });

  test('blocks a path traversal outside the run directory', async () => {
    const user = await account('sandbox-fs');
    const body = await runSandbox(user.jar, 'open("../../escaped.txt", "w").write("nope")');
    assert.equal(body.run.status, 'failed');
    assert.match(body.run.stderr, /outside|sandbox|denied/i);
  });

  test('blocks network access by default', async () => {
    const user = await account('sandbox-net');
    const body = await runSandbox(
      user.jar,
      ['import urllib.request', 'urllib.request.urlopen("http://example.com")'].join('\n'),
    );
    assert.equal(body.run.status, 'failed');
    assert.match(body.run.stderr, /network|denied/i);
  });

  test('kills a run that exceeds its timeout', async () => {
    const user = await account('sandbox-timeout');
    const body = await runSandbox(user.jar, ['import time', 'time.sleep(5)', 'print("never")'].join('\n'), {
      timeoutMs: 250,
    });
    assert.equal(body.run.status, 'timeout');
    assert.doesNotMatch(body.run.stdout, /never/);
  });

  test('exposes the interpreter through the code_interpreter tool', async () => {
    const user = await account('sandbox-tool');
    const body = await json<{
      ok: boolean;
      result: { stdout: string; status: string };
    }>(
      await user.jar.post('/api/tools/code_interpreter/execute', { code: 'print(6 * 7)' }),
    );
    assert.equal(body.ok, true);
    assert.equal(body.result.status, 'completed');
    assert.match(body.result.stdout, /42/);
  });

  test('keeps sandbox runs private', async () => {
    const owner = await account('sandbox-owner');
    const stranger = await account('sandbox-stranger');
    const body = await runSandbox(owner.jar, 'print("private")');
    assert.equal((await stranger.jar.get(`/api/sandbox/runs/${body.run.id}`)).status, 404);
    assert.equal((await stranger.jar.get(`/api/sandbox/runs/${body.run.id}/artifacts.zip`)).status, 404);
  });

  test('rejects empty code and refuses to run without a session', async () => {
    const user = await account('sandbox-validation');
    assert.equal((await user.jar.post('/api/sandbox/runs', { code: '   ' })).status, 400);
    const anonymous = await fetch(`${server.baseUrl}/api/sandbox/runs`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'print(1)' }),
    });
    assert.equal(anonymous.status, 401);
    await anonymous.text();
  });
});

describe('spreadsheet data analysis', () => {
  test('profiles, cleans, aggregates and forecasts a CSV with all seven charts', async () => {
    const user = await account('data');
    const types = await json<{ types: string[] }>(await user.jar.get('/api/data-analysis/types'));
    assert.deepEqual(
      [...types.types].sort(),
      ['area', 'bar', 'heatmap', 'histogram', 'line', 'pie', 'scatter'],
    );

    const analysis = await json<AnalysisBody>(
      await user.jar.post('/api/data-analysis/analyze', {
        csv: CSV,
        charts: types.types,
        trendColumn: 'revenue',
        compareBy: 'region',
        metric: 'revenue',
        forecastPeriods: 3,
        operations: {
          dropDuplicates: true,
          filter: [{ column: 'units', op: '>=', value: 10 }],
          groupBy: 'region',
          aggregates: [{ column: 'revenue', op: 'sum' }],
        },
      }),
    );

    assert.equal(analysis.profile.rows, 5);
    assert.equal(analysis.profile.columns, 3);
    const revenue = analysis.profile.profile.find((column) => column.name === 'revenue');
    assert.ok(revenue);
    assert.equal(revenue.count, 5);
    assert.equal(revenue.mean, 256);
    assert.equal(revenue.median, 220);
    assert.equal(revenue.min, 100);
    assert.equal(revenue.max, 480);
    assert.ok((revenue.std ?? 0) > 0);
    assert.equal(revenue.p25 !== undefined, true);
    assert.equal(revenue.p75 !== undefined, true);

    assert.deepEqual(
      analysis.aggregations.map((entry) => entry.group).sort(),
      ['East', 'North', 'South', 'West'],
    );
    assert.equal(analysis.trend?.direction, 'up');
    assert.equal(analysis.trend?.forecast.length, 3);
    assert.equal(analysis.comparison?.leader, 'West');

    assert.equal(analysis.charts.length, 7);
    for (const chart of analysis.charts) {
      assert.match(chart.svg, /<svg/);
      assert.ok(chart.config.labels.length > 0);
    }
    assert.deepEqual(
      analysis.chartData.map((chart) => chart.type).sort(),
      ['area', 'bar', 'heatmap', 'histogram', 'line', 'pie', 'scatter'],
    );
  });

  test('reads an uploaded XLSX workbook', async () => {
    const user = await account('xlsx');
    const workbook = buildXlsx({
      name: 'Sales',
      headers: ['name', 'amount'],
      rows: [
        ['a', 5],
        ['b', 15],
        ['c', 25],
      ],
    });
    const analysis = await json<AnalysisBody>(
      await user.jar.post('/api/data-analysis/analyze', {
        file: workbook.toString('base64'),
        filename: 'sales.xlsx',
        charts: ['bar'],
      }),
    );
    assert.equal(analysis.profile.rows, 3);
    assert.deepEqual(analysis.table.headers, ['name', 'amount']);

    const invalid = await user.jar.post('/api/data-analysis/analyze', {
      file: Buffer.from('not a workbook').toString('base64'),
      filename: 'broken.xlsx',
    });
    assert.equal(invalid.status, 400);
  });

  test('renders any chart type as SVG and PNG', async () => {
    const user = await account('chart');
    const chart = await json<{ svg: string; png: string; pngMimeType: string }>(
      await user.jar.post('/api/data-analysis/chart', {
        type: 'pie',
        title: 'Revenue share',
        labels: ['North', 'South'],
        series: [{ key: 'revenue', label: 'Revenue', values: [100, 220] }],
      }),
    );
    assert.match(chart.svg, /<svg/);
    assert.equal(chart.pngMimeType, 'image/png');
    assert.equal(Buffer.from(chart.png, 'base64').subarray(1, 4).toString('utf8'), 'PNG');
    assert.equal(
      (await user.jar.post('/api/data-analysis/chart', { type: 'donut', series: [{ values: [1] }] })).status,
      400,
    );
  });

  test('exports the cleaned dataset as CSV, XLSX and JSON', async () => {
    const user = await account('export');
    const csv = await user.jar.post('/api/data-analysis/export', {
      format: 'csv',
      csv: CSV,
      operations: { filter: [{ column: 'region', op: '=', value: 'North' }] },
    });
    assert.equal(csv.status, 200);
    assert.match(String(csv.headers.get('content-type')), /text\/csv/);
    const csvText = await csv.text();
    assert.match(csvText, /North/);
    assert.doesNotMatch(csvText, /South/);

    const xlsx = await user.jar.post('/api/data-analysis/export', { format: 'xlsx', csv: CSV });
    assert.equal(xlsx.status, 200);
    assert.equal(Buffer.from(await xlsx.arrayBuffer()).subarray(0, 2).toString('utf8'), 'PK');

    const jsonExport = await user.jar.post('/api/data-analysis/export', { format: 'json', csv: CSV });
    assert.equal(jsonExport.status, 200);
    const parsed = JSON.parse(await jsonExport.text()) as {
      headers: string[];
      rows: Array<Record<string, unknown>>;
    };
    assert.equal(parsed.rows.length, 5);
    assert.equal(parsed.rows[0]?.['region'], 'North');

    const bad = await user.jar.post('/api/data-analysis/export', { format: 'pdf', csv: CSV });
    assert.equal(bad.status, 400);
  });
});

describe('tool registry and generators', () => {
  test('lists all 18 advanced tools with availability', async () => {
    const user = await account('tools');
    const body = await json<{
      tools: Array<{ key: string; name: string; category: string; mode: string; available: boolean }>;
      total: number;
      categories: string[];
    }>(await user.jar.get('/api/tools'));
    assert.equal(body.total, 18);
    assert.deepEqual(
      body.tools.map((tool) => tool.key).sort(),
      [
        'calculator',
        'canvas',
        'code_interpreter',
        'data_analysis',
        'deep_research',
        'diagram',
        'document',
        'file_analysis',
        'image_generation',
        'image_understanding',
        'mermaid',
        'presentation',
        'spreadsheet',
        'summarizer',
        'translator',
        'url_reader',
        'voice',
        'web_search',
      ],
    );
    assert.ok(body.categories.length >= 4);
    assert.ok(body.tools.some((tool) => tool.mode === 'client'));
  });

  test('runs the deterministic text and diagram tools', async () => {
    const user = await account('text-tools');

    const calc = await json<{ result: { value: number } }>(
      await user.jar.post('/api/tools/calculator/execute', { expression: '(12 + 8) * 3 - 5 ^ 2' }),
    );
    assert.equal(calc.result.value, 35);
    const invalid = await user.jar.post('/api/tools/calculator/execute', { expression: '2 + * 3' });
    assert.equal(invalid.status, 422);

    const summary = await json<{ result: { summary: string; keyTerms: string[] } }>(
      await user.jar.post('/api/tools/summarizer/execute', {
        text: 'The release ships on Monday. The release fixes caching. Caching was slow. Users reported slow pages. The release also adds exports.',
        maxSentences: 2,
      }),
    );
    assert.ok(summary.result.summary.length > 0);
    assert.ok(summary.result.keyTerms.length > 0);

    const translation = await json<{ result: { translation: string; targetLanguage: string; replacedWords: number } }>(
      await user.jar.post('/api/tools/translator/execute', {
        text: 'The house is good and the book is good.',
        targetLanguage: 'id',
      }),
    );
    assert.equal(translation.result.targetLanguage, 'id');
    assert.ok(translation.result.replacedWords >= 2);

    const mermaid = await json<{ result: { mermaid: string; nodes: number } }>(
      await user.jar.post('/api/tools/mermaid/execute', {
        title: 'Release',
        steps: ['Build', 'Test', 'Deploy'],
      }),
    );
    assert.match(mermaid.result.mermaid, /^flowchart TD/);
    assert.equal(mermaid.result.nodes, 5);

    const diagram = await json<{ result: { nodes: Array<{ kind: string }>; edges: unknown[] } }>(
      await user.jar.post('/api/tools/diagram/execute', {
        title: 'Order',
        steps: ['Pay', 'Ship'],
      }),
    );
    assert.equal(diagram.result.nodes[0]?.kind, 'start');
    assert.equal(diagram.result.edges.length, 3);
  });

  test('generates presentations, documents and spreadsheets as downloadable artifacts', async () => {
    const user = await account('generators');

    const deck = await json<{ ok: boolean; artifact: { filename: string; mimeType: string; base64: string } }>(
      await user.jar.post('/api/tools/presentation/execute', {
        title: 'Quarterly review',
        slides: [
          { title: 'Growth', bullets: ['Revenue up 20%', 'Churn down'] },
          { title: 'Next', bullets: ['Ship exports'] },
        ],
      }),
    );
    assert.match(deck.artifact.filename, /\.pptx$/);
    assert.match(deck.artifact.mimeType, /presentationml/);
    const deckBytes = Buffer.from(deck.artifact.base64, 'base64');
    assert.equal(deckBytes.subarray(0, 2).toString('utf8'), 'PK');
    assert.match(deckBytes.toString('utf8'), /Growth/);

    const docx = await json<{ artifact: { filename: string; mimeType: string; base64: string } }>(
      await user.jar.post('/api/tools/document/execute', {
        title: 'Spec',
        format: 'docx',
        text: 'First section\n\nSecond section',
      }),
    );
    assert.match(docx.artifact.filename, /\.docx$/);
    assert.equal(Buffer.from(docx.artifact.base64, 'base64').subarray(0, 2).toString('utf8'), 'PK');

    const pdf = await json<{ artifact: { filename: string; base64: string } }>(
      await user.jar.post('/api/tools/document/execute', {
        title: 'Spec',
        format: 'pdf',
        text: 'Printable body',
      }),
    );
    assert.match(pdf.artifact.filename, /\.pdf$/);
    assert.equal(Buffer.from(pdf.artifact.base64, 'base64').subarray(0, 4).toString('utf8'), '%PDF');

    const sheet = await json<{ artifact: { filename: string; base64: string } }>(
      await user.jar.post('/api/tools/spreadsheet/execute', {
        title: 'Totals',
        csv: 'item,total\nA,10\nB,20',
      }),
    );
    assert.match(sheet.artifact.filename, /\.xlsx$/);
    assert.equal(Buffer.from(sheet.artifact.base64, 'base64').subarray(0, 2).toString('utf8'), 'PK');
  });

  test('records tool history and retries an invocation', async () => {
    const user = await account('history');
    const first = await json<{ invocationId: string }>(
      await user.jar.post('/api/tools/calculator/execute', { expression: '2 + 2' }),
    );
    assert.ok(first.invocationId);

    const history = await json<{
      invocations: Array<{ id: string; tool_key: string; input: { expression: string } }>;
      total: number;
    }>(await user.jar.get('/api/tools/history'));
    assert.ok(history.total >= 1);
    const saved = history.invocations.find((entry) => entry.id === first.invocationId);
    assert.equal(saved?.tool_key, 'calculator');
    assert.equal(saved?.input.expression, '2 + 2');

    const retried = await json<{ ok: boolean; result: { value: number }; retriedFrom: string }>(
      await user.jar.post(`/api/tools/history/${first.invocationId}/retry`, {}),
    );
    assert.equal(retried.ok, true);
    assert.equal(retried.result.value, 4);
    assert.equal(retried.retriedFrom, first.invocationId);

    assert.equal((await user.jar.post(`/api/tools/history/${randomUUID()}/retry`, {})).status, 404);
  });

  test('refuses a client-mode tool with its own route instead of duplicating it', async () => {
    const user = await account('client-tool');
    const res = await user.jar.post('/api/tools/image_generation/execute', { prompt: 'a cat' });
    assert.equal(res.status, 422);
    const body = (await res.json()) as { ok: boolean; endpoint: string; error: { message: string } };
    assert.equal(body.ok, false);
    assert.equal(body.endpoint, '/api/images/generate');
    assert.match(body.error.message, /own|panel|route/i);
  });
});

describe('collections, sorting and project context', () => {
  test('creates collections, adds a conversation and a document, and removes them', async () => {
    const owner = await account('collections');
    const stranger = await account('collections-stranger');

    const assistant = await json<{ assistant: { id: string } }>(
      await owner.jar.post('/api/assistants', { name: 'Collection chat' }),
    );
    const chat = await json<{ conversation: { id: string } }>(
      await owner.jar.post(`/api/assistants/${assistant.assistant.id}/chat`, { title: 'Project kickoff' }),
    );

    const created = await json<{ collection: { id: string; name: string; kind: string } }>(
      await owner.jar.post('/api/collections', { name: 'Launch', kind: 'mixed' }),
    );
    assert.equal(created.collection.kind, 'mixed');

    const withChat = await json<{ added: boolean; collection: { items: Array<{ item_id: string; title: string }> } }>(
      await owner.jar.post(`/api/collections/${created.collection.id}/items`, {
        itemId: chat.conversation.id,
        itemType: 'conversation',
      }),
    );
    assert.equal(withChat.added, true);
    assert.equal(withChat.collection.items[0]?.item_id, chat.conversation.id);
    assert.match(withChat.collection.items[0]?.title ?? '', /Project kickoff/);

    const canvas = await json<{ document: { id: string } }>(
      await owner.jar.post('/api/canvas', { title: 'Launch notes', content: 'Ship on Monday' }),
    );
    const withDocument = await json<{ collection: { items: Array<{ item_type: string }> } }>(
      await owner.jar.post(`/api/collections/${created.collection.id}/items`, {
        itemId: canvas.document.id,
        itemType: 'document',
      }),
    );
    assert.equal(withDocument.collection.items.length, 2);

    const renamed = await json<{ collection: { name: string } }>(
      await owner.jar.patch(`/api/collections/${created.collection.id}`, { name: 'Launch 2026' }),
    );
    assert.equal(renamed.collection.name, 'Launch 2026');

    const removed = await json<{ removed: boolean; collection: { items: unknown[] } }>(
      await owner.jar.delete(
        `/api/collections/${created.collection.id}/items/${chat.conversation.id}?itemType=conversation`,
      ),
    );
    assert.equal(removed.removed, true);
    assert.equal(removed.collection.items.length, 1);

    assert.equal((await stranger.jar.get(`/api/collections/${created.collection.id}`)).status, 404);
    assert.equal(
      (
        await stranger.jar.post(`/api/collections/${created.collection.id}/items`, {
          itemId: chat.conversation.id,
          itemType: 'conversation',
        })
      ).status,
      404,
    );

    assert.equal((await owner.jar.delete(`/api/collections/${created.collection.id}`)).status, 204);
    const list = await json<{ total: number }>(await owner.jar.get('/api/collections'));
    assert.equal(list.total, 0);
  });

  test('sorts projects alphabetically, by age and by last update', async () => {
    const user = await account('sort');
    for (const name of ['Zeta', 'Alpha']) {
      const res = await user.jar.post('/api/projects', { name });
      assert.equal(res.status, 201, await res.clone().text());
      await res.text();
    }

    const alphabetical = await json<{ projects: Array<{ name: string }> }>(
      await user.jar.get('/api/projects?sort=alphabetical'),
    );
    assert.deepEqual(alphabetical.projects.map((project) => project.name), ['Alpha', 'Zeta']);

    const oldest = await json<{ projects: Array<{ name: string }> }>(
      await user.jar.get('/api/projects?sort=oldest'),
    );
    assert.deepEqual(oldest.projects.map((project) => project.name), ['Zeta', 'Alpha']);

    const newest = await json<{ projects: Array<{ name: string }> }>(
      await user.jar.get('/api/projects?sort=newest'),
    );
    assert.deepEqual(newest.projects.map((project) => project.name), ['Alpha', 'Zeta']);

    const updated = await user.jar.get('/api/projects?sort=updated');
    assert.equal(updated.status, 200);
    await updated.text();

    const chats = await user.jar.get('/api/chats?sort=updated');
    assert.equal(chats.status, 200);
    await chats.text();
  });

  test('injects project instructions, memory and file names, and stops after revocation', async () => {
    const owner = await account('context-owner');
    const member = await account('context-member');

    const created = await json<{ project: { id: string } }>(
      await owner.jar.post('/api/projects', {
        name: 'Apollo',
        description: 'Launch planning',
        customInstructions: 'Always answer in bullet points and cite the launch date.',
      }),
    );
    const projectId = created.project.id;

    createUserMemory({
      userId: owner.id,
      projectId,
      category: 'projects',
      content: 'The launch date is 14 March.',
      approvalStatus: 'approved',
    });

    const fileId = randomUUID();
    db.prepare(
      `INSERT INTO uploaded_files
         (id, user_id, original_filename, mime_type, size_bytes, sha256_hash, storage_key, scan_status, parse_status)
       VALUES (?, ?, ?, ?, ?, ?, ?, 'clean', 'completed')`,
    ).run(fileId, owner.id, 'launch-plan.pdf', 'application/pdf', 42, 'hash', `files/${fileId}`);
    addProjectFile({ projectId, fileId, addedBy: owner.id });

    const ownerContext = buildProjectContext({ projectId, userId: owner.id });
    assert.ok(ownerContext);
    assert.match(ownerContext, /Project: Apollo/);
    assert.match(ownerContext, /bullet points/);
    assert.match(ownerContext, /launch date is 14 March/);
    assert.match(ownerContext, /launch-plan\.pdf/);

    const invited = await owner.jar.post(`/api/projects/${projectId}/members`, {
      email: member.email,
      role: 'read_only',
    });
    assert.equal(invited.status, 201, await invited.clone().text());
    await invited.text();

    const memberContext = buildProjectContext({ projectId, userId: member.id });
    assert.ok(memberContext);
    assert.match(memberContext, /role on this project: read_only/);
    assert.match(memberContext, /bullet points/);
    assert.match(memberContext, /launch-plan\.pdf/);

    const revoked = await owner.jar.delete(`/api/projects/${projectId}/members/${member.id}`);
    assert.equal(revoked.status, 204);
    await revoked.text();
    assert.equal(buildProjectContext({ projectId, userId: member.id }), null);
    assert.equal(buildProjectContext({ projectId, userId: randomUUID() }), null);

    const source = await import('node:fs/promises').then((fs) =>
      fs.readFile(new URL('../src/routes/chat.ts', import.meta.url), 'utf8'),
    );
    assert.match(source, /buildProjectContext/, 'chat turns inject the project block');
  });
});

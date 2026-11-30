import assert from 'node:assert/strict';
import { before, describe, it } from 'node:test';
import { uniqueDbPath } from './helpers.ts';
import {
  type RawSearchResult,
  type SearchAdapter,
  type WebSearchOutcome,
  dedupeResults,
  domainAllowed,
  guessPublishedAt,
  normaliseUrl,
  scoreResult,
  searchWeb,
  withinDateRange,
} from '../src/services/search/web-search.ts';
import { createHostnameGuard } from '../src/services/search/ssrf.ts';
import { composeReport, citationsOf, runResearch, type ResearchEvent } from '../src/services/research/engine.ts';
import { heuristicPlan, planResearch } from '../src/services/research/planner.ts';
import { exportResearchReport, reportSections } from '../src/services/research/report.ts';
import { buildDocx } from '../src/services/files/docx.ts';

process.env.DATABASE_PATH = uniqueDbPath();
process.env.AI_PROVIDER = 'mock';

const guard = createHostnameGuard(async () => [{ address: '93.184.216.34', family: 4 }]);

function result(overrides: Partial<RawSearchResult> & { url: string }): RawSearchResult {
  return {
    title: overrides.title ?? 'A result',
    snippet: overrides.snippet ?? '',
    publishedAt: overrides.publishedAt ?? null,
    source: overrides.source ?? 'test',
    position: overrides.position ?? 0,
    ...overrides,
  };
}

function adapter(name: string, results: RawSearchResult[]): SearchAdapter {
  return {
    name,
    enabled: () => true,
    search: async () => results,
  };
}

function outcome(results: { title: string; url: string; snippet?: string }[]): WebSearchOutcome {
  return {
    results: results.map((entry, index) => ({
      title: entry.title,
      url: entry.url,
      domain: new URL(entry.url).hostname.replace(/^www\./, ''),
      favicon: `/api/search/favicon?domain=${encodeURIComponent(new URL(entry.url).hostname)}`,
      snippet: entry.snippet ?? '',
      publishedAt: null,
      source: 'test',
      score: 1 - index / 100,
      imageUrl: null,
      thumbnailUrl: null,
      pageUrl: null,
    })),
    adapters: ['test'],
    errors: [],
    filtered: { outOfDate: 0, excludedDomain: 0, duplicate: 0 },
  };
}

describe('URL normalisation', () => {
  it('drops tracking parameters, fragments and trailing slashes', () => {
    assert.equal(
      normaliseUrl('https://www.Example.com/Path/?utm_source=x&b=2&a=1#section'),
      'example.com/Path?a=1&b=2',
    );
  });

  it('keeps meaningful query parameters', () => {
    assert.equal(normaliseUrl('https://example.com/search?q=rust'), 'example.com/search?q=rust');
  });

  it('returns an empty key for a non-http URL', () => {
    assert.equal(normaliseUrl('javascript:alert(1)'), '');
    assert.equal(normaliseUrl('mailto:a@b.c'), '');
  });
});

describe('ranking and deduplication', () => {
  it('deduplicates the same page reached through different tracking links', () => {
    const { kept, removed } = dedupeResults([
      result({ url: 'https://example.com/a?utm_source=one', title: 'A', snippet: 'short' }),
      result({ url: 'https://www.example.com/a/?utm_source=two', title: 'A again', snippet: 'a much longer snippet wins' }),
      result({ url: 'https://example.com/b' }),
    ]);

    assert.equal(removed, 1);
    assert.equal(kept.length, 2);
    assert.ok(kept.some((entry) => entry.snippet === 'a much longer snippet wins'));
  });

  it('scores a title match above a body match', () => {
    const terms = ['rust', 'async'];
    const titled = scoreResult(result({ url: 'https://example.com/1', title: 'Rust async explained', snippet: '' }), terms);
    const bodyOnly = scoreResult(result({ url: 'https://example.com/2', title: 'Unrelated', snippet: 'rust async' }), terms);
    assert.ok(titled > bodyOnly);
  });

  it('merges adapters, removes duplicates and caps the list', async () => {
    const first = adapter('first', [
      result({ url: 'https://example.com/a', title: 'Alpha rust guide', position: 0, snippet: 'rust' }),
      result({ url: 'https://example.com/b', title: 'Beta', position: 1 }),
    ]);
    const second = adapter('second', [
      result({ url: 'https://example.com/a?utm_campaign=x', title: 'Alpha again', position: 0 }),
      result({ url: 'https://example.com/c', title: 'Gamma rust', position: 1, snippet: 'rust' }),
    ]);

    const found = await searchWeb({ query: 'rust', limit: 2 }, { adapters: [first, second], guard });
    assert.equal(found.results.length, 2);
    assert.equal(found.filtered.duplicate, 1);
    assert.equal(found.results[0]?.title.startsWith('Alpha'), true);
    assert.deepEqual(found.adapters.sort(), ['first', 'second']);
  });

  it('reports an adapter failure without failing the search', async () => {
    const broken: SearchAdapter = {
      name: 'broken',
      enabled: () => true,
      search: async () => {
        throw new Error('provider down');
      },
    };
    const working = adapter('working', [result({ url: 'https://example.com/a' })]);

    const found = await searchWeb({ query: 'anything' }, { adapters: [broken, working], guard });
    assert.equal(found.results.length, 1);
    assert.equal(found.errors.length, 1);
    assert.equal(found.errors[0]?.adapter, 'broken');
  });
});

describe('filters', () => {
  it('honours include and exclude domains, including subdomains', () => {
    assert.equal(domainAllowed('docs.example.com', ['example.com'], undefined), true);
    assert.equal(domainAllowed('example.org', ['example.com'], undefined), false);
    assert.equal(domainAllowed('blog.example.com', undefined, ['example.com']), false);
    assert.equal(domainAllowed('example.com', undefined, undefined), true);
  });

  it('keeps only in-range results', () => {
    const now = Date.parse('2026-06-15T12:00:00Z');
    assert.equal(withinDateRange('2026-06-14T12:00:00Z', 'day', undefined, undefined, now), true);
    assert.equal(withinDateRange('2026-06-01T12:00:00Z', 'day', undefined, undefined, now), false);
    assert.equal(withinDateRange('2026-06-01T12:00:00Z', 'month', undefined, undefined, now), true);
    assert.equal(withinDateRange(null, 'week', undefined, undefined, now), false);
    assert.equal(withinDateRange(null, 'any', undefined, undefined, now), true);
    assert.equal(
      withinDateRange('2026-03-10T00:00:00Z', 'custom', '2026-03-01', '2026-03-31', now),
      true,
    );
    assert.equal(
      withinDateRange('2026-04-10T00:00:00Z', 'custom', '2026-03-01', '2026-03-31', now),
      false,
    );
  });

  it('applies domain and date filters to a search', async () => {
    // Dates are relative to now: the filter is evaluated against the clock, and
    // a fixed date would start failing once the suite is run months later.
    const recent = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    const old = new Date(Date.now() - 400 * 24 * 60 * 60 * 1000).toISOString();
    const source = adapter('source', [
      result({ url: 'https://example.com/keep', title: 'Keep', publishedAt: recent }),
      result({ url: 'https://blocked.example/keep', title: 'Blocked', publishedAt: recent }),
      result({ url: 'https://example.com/old', title: 'Old', publishedAt: old }),
    ]);

    const found = await searchWeb(
      { query: 'keep', includeDomains: ['example.com'], excludeDomains: ['blocked.example'], dateRange: 'week' },
      { adapters: [source], guard },
    );

    assert.equal(found.results.length, 1);
    assert.equal(found.results[0]?.url, 'https://example.com/keep');
    assert.equal(found.filtered.excludedDomain, 1);
    assert.equal(found.filtered.outOfDate, 1);
  });

  it('reads a relative date out of a snippet', () => {
    const now = Date.parse('2026-06-15T12:00:00Z');
    assert.equal(guessPublishedAt('published 2 days ago', now), '2026-06-13T12:00:00.000Z');
    assert.equal(guessPublishedAt('dated 2026-01-05 in the body', now), '2026-01-05T00:00:00.000Z');
    assert.equal(guessPublishedAt('no date here', now), null);
  });
});

describe('planner', () => {
  it('falls back to a deterministic plan with a counter-evidence subtopic', () => {
    const topics = heuristicPlan('Is remote work better?', 5);
    assert.equal(topics.length, 5);
    assert.ok(topics.every((topic) => topic.query.includes('Is remote work better?')));
    assert.ok(topics.some((topic) => topic.title.toLowerCase().includes('criticism')));
  });

  it('uses the model plan when it answers with JSON', async () => {
    const plan = await planResearch({
      question: 'Best database for a side project',
      complete: async () => '```json\n[{"title":"Options","query":"database options side project"},"Pricing"]\n```',
    });

    assert.equal(plan.strategy, 'llm');
    assert.equal(plan.subtopics.length, 2);
    assert.equal(plan.subtopics[0]?.title, 'Options');
    assert.equal(plan.subtopics[1]?.query, 'Pricing');
  });

  it('falls back when the model answers with prose', async () => {
    const plan = await planResearch({ question: 'What is WASM?', complete: async () => 'I would search a few things.' });
    assert.equal(plan.strategy, 'heuristic');
    assert.ok(plan.subtopics.length > 0);
  });

  it('caps the number of subtopics', async () => {
    const plan = await planResearch({
      question: 'x',
      maxSubtopics: 2,
      complete: async () => JSON.stringify([
        { title: 'a', query: 'qa' },
        { title: 'b', query: 'qb' },
        { title: 'c', query: 'qc' },
      ]),
    });
    assert.equal(plan.subtopics.length, 2);
  });
});

describe('deep research run', () => {
  const deps = {
    search: async (request: { query: string }) => {
      if (request.query.includes('criticism')) {
        return outcome([{ title: 'A critique', url: 'https://critic.example/post', snippet: 'It fails often.' }]);
      }
      return outcome([
        { title: 'Shared source', url: 'https://shared.example/report', snippet: 'Agrees with itself.' },
        { title: 'Specific source', url: `https://specific.example/${encodeURIComponent(request.query)}`, snippet: 'Detail.' },
      ]);
    },
    readPage: async (url: string) => ({
      url,
      finalUrl: url,
      domain: new URL(url).hostname,
      title: 'Read title',
      description: '',
      favicon: '',
      text: 'readable body text',
      status: 200,
      contentType: 'text/html',
      truncated: false,
    }),
  };

  it('runs the phases, collects sources and marks corroboration', async () => {
    const events: ResearchEvent[] = [];
    const run = await runResearch({
      question: 'Does remote work help productivity?',
      onEvent: (event) => events.push(event),
      deps,
    });

    assert.equal(run.status, 'completed');
    const phases = events.map((event) => event.type);
    assert.equal(phases[0], 'planning');
    assert.ok(phases.includes('searching'));
    assert.ok(phases.includes('reading'));
    assert.ok(phases.includes('verifying'));
    assert.ok(phases.includes('synthesizing'));
    assert.equal(phases[phases.length - 1], 'completed');

    assert.ok(run.sources.length >= 2);
    assert.ok(run.sources.some((source) => source.corroborated), 'a source found by two subtopics is corroborated');
    assert.ok(run.report.includes('## Summary'));
    assert.ok(run.report.includes('## Counter-evidence'));
    assert.ok(run.report.includes('## Sources'));
    assert.ok(run.citations.length > 0);
  });

  it('cancels on abort and keeps the checkpoint', async () => {
    const controller = new AbortController();
    const events: string[] = [];

    const run = await runResearch({
      question: 'Long question',
      signal: controller.signal,
      onEvent: (event) => {
        events.push(event.type);
        if (event.type === 'searching' && !controller.signal.aborted) controller.abort();
      },
      deps,
    });

    assert.equal(run.status, 'cancelled');
    assert.ok(events.includes('cancelled'));
    assert.equal(run.report, '');
  });

  it('resumes with a stored plan instead of planning again', async () => {
    const plan = await planResearch({ question: 'Stored plan question', maxSubtopics: 2 });
    const run = await runResearch({ question: plan.question, plan, deps });

    assert.equal(run.status, 'completed');
    assert.equal(run.plan.subtopics.length, 2);
    assert.ok(run.sources.length > 0);
  });

  it('survives a page read failure by using the snippet', async () => {
    const run = await runResearch({
      question: 'Page failures',
      deps: {
        search: deps.search,
        readPage: async () => {
          throw new Error('403 forbidden');
        },
      },
    });

    assert.equal(run.status, 'completed');
    assert.ok(run.sources.every((source) => source.text !== ''));
  });

  it('rejects an empty question', async () => {
    const run = await runResearch({ question: '   ', deps });
    assert.equal(run.status, 'failed');
    assert.ok((run.error ?? '').length > 0);
  });

  it('composes a deterministic report with citations', () => {
    const plan = { question: 'Q', subtopics: [], strategy: 'heuristic' as const, createdAt: new Date().toISOString() };
    const sources = [
      {
        n: 1,
        title: 'Source one',
        url: 'https://example.com/one',
        domain: 'example.com',
        snippet: 'snippet',
        text: 'text',
        subtopics: ['s1'],
        corroborated: false,
      },
    ];

    const report = composeReport({
      question: 'Q',
      plan,
      sources,
      findings: [{ subtopic: { id: 's1', title: 'Part', query: 'q' }, results: [] }],
      counter: [],
    });

    assert.ok(report.includes('## Key findings'));
    assert.ok(report.includes('### Part'));
    assert.ok(report.includes('No opposing or critical sources'));
    assert.equal(citationsOf(report, sources).length, 1);
  });
});

describe('report export', () => {
  const markdown = [
    '# Research report',
    '',
    '## Summary',
    '',
    'A **short** summary with a citation [1].',
    '',
    '## Key findings',
    '',
    '- First finding',
    '- Second finding',
    '',
  ].join('\n');

  it('splits markdown into headed sections', () => {
    const sections = reportSections(markdown);
    assert.equal(sections.length, 2);
    assert.equal(sections[0]?.heading, 'Summary');
    assert.ok(sections[1]?.paragraphs[0]?.startsWith('- First'));
  });

  it('exports markdown with a title header', () => {
    const exported = exportResearchReport('markdown', { title: 'Remote work', markdown });
    assert.equal(exported.extension, 'md');
    assert.ok(exported.body.toString('utf8').includes('Remote work'));
  });

  it('exports a PDF with a PDF signature', () => {
    const exported = exportResearchReport('pdf', { title: 'Remote work', markdown, question: 'Q?' });
    assert.equal(exported.extension, 'pdf');
    assert.equal(exported.contentType, 'application/pdf');
    assert.equal(exported.body.subarray(0, 4).toString('latin1'), '%PDF');
    assert.ok(exported.body.toString('latin1').includes('/Type /Page'));
  });

  it('exports a DOCX that is a valid-looking ZIP', () => {
    const exported = exportResearchReport('docx', { title: 'Remote work', markdown });
    assert.equal(exported.extension, 'docx');
    assert.equal(exported.body.subarray(0, 2).toString('latin1'), 'PK');
    // End-of-central-directory signature must be present at the tail.
    assert.ok(exported.body.subarray(-22, -18).toString('hex').startsWith('504b0506'));
  });

  it('escapes XML-hostile text in a DOCX', () => {
    const buffer = buildDocx('Title <script>', [{ heading: 'H & H', paragraphs: ['a < b'] }]);
    const asText = buffer.toString('latin1');
    assert.ok(asText.includes('&lt;script&gt;'));
    assert.ok(asText.includes('H &amp; H'));
  });
});

describe('research history persistence', () => {
  let repo: typeof import('../src/db/repositories/research.ts');

  before(async () => {
    const { getDb } = await import('../src/db/index.ts');
    getDb();
    repo = await import('../src/db/repositories/research.ts');
  });

  it('stores, scopes and deletes sessions', () => {
    const session = repo.createResearchSession({ ownerId: 'owner-a', question: 'Does X work?' });
    assert.equal(session.status, 'running');

    repo.addResearchStep({ sessionId: session.id, phase: 'planning', title: 'Planned' });
    repo.addResearchStep({ sessionId: session.id, phase: 'searching', title: 'Searched' });
    assert.deepEqual(repo.listResearchSteps(session.id).map((step) => step.step_index), [0, 1]);

    assert.equal(repo.updateResearchSession(session.id, 'owner-a', { status: 'completed', progress: 100 }), true);
    const updated = repo.getResearchSession(session.id, 'owner-a');
    assert.equal(updated?.status, 'completed');
    assert.equal(updated?.progress, 100);

    assert.equal(repo.getResearchSession(session.id, 'owner-b'), undefined);
    assert.equal(repo.listResearchSessions('owner-b').length, 0);
    assert.equal(repo.listResearchSessions('owner-a').some((row) => row.id === session.id), true);

    assert.equal(repo.deleteResearchSession(session.id, 'owner-a'), true);
    assert.equal(repo.listResearchSteps(session.id).length, 0);
    assert.equal(repo.getResearchSession(session.id, 'owner-a'), undefined);
  });
});

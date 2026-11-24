/**
 * Multi-step deep research.
 *
 * The run is a pipeline of observable phases:
 *
 *   planning → (searching → reading → verifying) per subtopic → synthesizing
 *
 * Every phase emits an event and returns a checkpoint. The caller persists each
 * checkpoint, which is what makes Stop meaningful and Resume possible: a
 * cancelled run keeps its plan, its sources and its partial findings, and can be
 * completed later without repeating the searches it already paid for.
 *
 * Cross-source work happens in `verifying`:
 *   - the same URL found by more than one subtopic is marked corroborated;
 *   - an explicit opposing search is run for every subtopic, so the report has
 *     counter-evidence to cite rather than only agreeing sources.
 */

import { buildWebContext, readUrl, type ReadablePage } from '../search/url-reader.ts';
import {
  normaliseUrl,
  searchWeb,
  type SearchRequest,
  type SearchResult,
  type WebSearchOutcome,
} from '../search/web-search.ts';
import { planResearch, type CompleteFn, type ResearchPlan, type Subtopic } from './planner.ts';

export type ResearchPhase =
  | 'planning'
  | 'searching'
  | 'reading'
  | 'verifying'
  | 'synthesizing'
  | 'completed'
  | 'cancelled'
  | 'failed';

export interface ResearchSource {
  n: number;
  title: string;
  url: string;
  domain: string;
  snippet: string;
  text: string;
  subtopics: string[];
  corroborated: boolean;
}

export interface ResearchCitation {
  n: number;
  title: string;
  url: string;
  domain: string;
}

export interface ResearchEvent {
  type: ResearchPhase;
  percent: number;
  message: string;
  subtopic?: { id: string; title: string };
  data?: Record<string, unknown>;
}

export interface ResearchStep {
  phase: ResearchPhase;
  title: string;
  detail: Record<string, unknown>;
}

export interface ResearchDeps {
  search?: (request: SearchRequest) => Promise<WebSearchOutcome>;
  readPage?: (url: string) => Promise<ReadablePage>;
  complete?: CompleteFn | undefined;
  pagesPerSubtopic?: number;
  maxSubtopics?: number;
}

export interface ResearchOutcome {
  status: 'completed' | 'cancelled' | 'failed';
  plan: ResearchPlan;
  report: string;
  citations: ResearchCitation[];
  sources: ResearchSource[];
  steps: ResearchStep[];
  error?: string;
}

export interface RunResearchInput {
  question: string;
  deps?: ResearchDeps;
  onEvent?: (event: ResearchEvent) => void;
  signal?: AbortSignal;
  /** Supply a stored plan to resume instead of planning again. */
  plan?: ResearchPlan;
}

const DEFAULT_PAGES = 2;

class Cancelled extends Error {
  constructor() {
    super('cancelled');
    this.name = 'Cancelled';
  }
}

function checkAbort(signal: AbortSignal | undefined): void {
  if (signal?.aborted === true) throw new Cancelled();
}

function evidenceText(results: readonly SearchResult[]): string {
  return results
    .map((result) => `${result.title}. ${result.snippet}`)
    .join('\n')
    .slice(0, 4000);
}

/**
 * Deterministic report used when no model is available (or its call failed).
 * It still cites real sources, so the export is useful on its own.
 */
export function composeReport(input: {
  question: string;
  plan: ResearchPlan;
  sources: readonly ResearchSource[];
  findings: readonly { subtopic: Subtopic; results: SearchResult[] }[];
  counter: readonly { subtopic: Subtopic; results: SearchResult[] }[];
}): string {
  const lines: string[] = [`# Research report`, '', `**Question:** ${input.question}`, ''];

  lines.push('## Summary', '');
  if (input.sources.length === 0) {
    lines.push('No web sources could be retrieved for this question.', '');
  } else {
    lines.push(
      `${input.sources.length} sources were collected across ${input.plan.subtopics.length} subtopics. ` +
        `${input.sources.filter((source) => source.corroborated).length} were found by more than one subtopic, ` +
        'which is the closest thing to independent corroboration this run can establish.',
      '',
    );
  }

  lines.push('## Key findings', '');
  for (const finding of input.findings) {
    lines.push(`### ${finding.subtopic.title}`, '');
    if (finding.results.length === 0) {
      lines.push('_No results for this subtopic._', '');
      continue;
    }
    for (const result of finding.results.slice(0, 3)) {
      const source = input.sources.find((entry) => normaliseUrl(entry.url) === normaliseUrl(result.url));
      const marker = source === undefined ? '' : ` [${source.n}]`;
      lines.push(`- **${result.title}** — ${result.snippet || result.domain}${marker}`);
    }
    lines.push('');
  }

  lines.push('## Counter-evidence', '');
  const opposing = input.counter.flatMap((entry) => entry.results).slice(0, 6);
  if (opposing.length === 0) {
    lines.push('No opposing or critical sources were found by the dedicated searches.', '');
  } else {
    for (const result of opposing) {
      const source = input.sources.find((entry) => normaliseUrl(entry.url) === normaliseUrl(result.url));
      const marker = source === undefined ? '' : ` [${source.n}]`;
      lines.push(`- ${result.title} — ${result.domain}${marker} (${result.url})`);
    }
    lines.push('');
  }

  lines.push('## Open questions', '');
  lines.push('- Which of these findings would change if the question were narrowed to one region or time window?');
  lines.push('- Which claims rest on a single source rather than several agreeing ones?', '');

  lines.push('## Sources', '');
  for (const source of input.sources) {
    lines.push(`${source.n}. ${source.title} — ${source.url}${source.corroborated ? ' (corroborated)' : ''}`);
  }

  return lines.join('\n');
}

function synthesisPrompt(question: string, sources: readonly ResearchSource[]): string {
  return [
    'Write a research report for the question below using only the numbered sources.',
    'Use Markdown with these sections exactly: "## Summary", "## Key findings", "## Counter-evidence", "## Open questions", "## Sources".',
    'Cite every claim with its bracketed source number, e.g. [1].',
    'Report genuine disagreement between sources rather than smoothing it over.',
    'If the sources do not settle something, say so under Open questions instead of guessing.',
    '',
    buildWebContext(sources.map((source) => ({ n: source.n, title: source.title, url: source.url, domain: source.domain, text: source.text }))),
    '',
    `Question: ${question}`,
  ].join('\n');
}

/** Source numbers the report actually cites, or every source if none are marked. */
export function citationsOf(report: string, sources: readonly ResearchSource[]): ResearchCitation[] {
  const marked = new Set<number>();
  for (const match of report.matchAll(/\[(\d{1,3})\]/g)) {
    const value = Number.parseInt(match[1] ?? '', 10);
    if (Number.isFinite(value)) marked.add(value);
  }

  const chosen = marked.size === 0 ? sources : sources.filter((source) => marked.has(source.n));
  return chosen.map((source) => ({ n: source.n, title: source.title, url: source.url, domain: source.domain }));
}

const PHASE_PERCENT: Record<ResearchPhase, number> = {
  planning: 5,
  searching: 20,
  reading: 40,
  verifying: 60,
  synthesizing: 85,
  completed: 100,
  cancelled: 0,
  failed: 0,
};

export async function runResearch(input: RunResearchInput): Promise<ResearchOutcome> {
  const deps = input.deps ?? {};
  const search = deps.search ?? ((request: SearchRequest) => searchWeb(request));
  const readPage = deps.readPage ?? ((url: string) => readUrl(url));
  const pagesPerSubtopic = Math.max(0, Math.min(deps.pagesPerSubtopic ?? DEFAULT_PAGES, 5));

  const steps: ResearchStep[] = [];
  const emit = (event: ResearchEvent): void => {
    if (event.type !== 'completed' && event.type !== 'cancelled' && event.type !== 'failed') {
      steps.push({ phase: event.type, title: event.message, detail: event.data ?? {} });
    }
    input.onEvent?.(event);
  };

  const sources = new Map<string, ResearchSource>();
  const findings: { subtopic: Subtopic; results: SearchResult[] }[] = [];
  const counter: { subtopic: Subtopic; results: SearchResult[] }[] = [];

  if (input.question.trim() === '') {
    return {
      status: 'failed',
      plan: { question: '', subtopics: [], strategy: 'heuristic', createdAt: new Date().toISOString() },
      report: '',
      citations: [],
      sources: [],
      steps,
      error: 'A research question is required.',
    };
  }

  try {
    checkAbort(input.signal);
    emit({ type: 'planning', percent: PHASE_PERCENT.planning, message: 'Planning the research…' });

    const plan =
      input.plan ??
      (await planResearch({
        question: input.question,
        ...(deps.complete !== undefined ? { complete: deps.complete } : {}),
        ...(deps.maxSubtopics !== undefined ? { maxSubtopics: deps.maxSubtopics } : {}),
      }));

    emit({
      type: 'planning',
      percent: PHASE_PERCENT.planning,
      message: `Plan ready: ${plan.subtopics.length} subtopics.`,
      data: { plan },
    });

    for (const [index, subtopic] of plan.subtopics.entries()) {
      checkAbort(input.signal);

      emit({
        type: 'searching',
        percent: PHASE_PERCENT.searching,
        message: `Searching: ${subtopic.title}`,
        subtopic,
        data: { index },
      });

      let outcome: WebSearchOutcome;
      try {
        outcome = await search({ query: subtopic.query, mode: 'web', limit: 5 });
      } catch (error) {
        emit({
          type: 'searching',
          percent: PHASE_PERCENT.searching,
          message: `Search failed for ${subtopic.title}.`,
          subtopic,
          data: { error: error instanceof Error ? error.message : 'search failed' },
        });
        findings.push({ subtopic, results: [] });
        continue;
      }

      findings.push({ subtopic, results: outcome.results });

      emit({
        type: 'searching',
        percent: PHASE_PERCENT.searching,
        message: `${outcome.results.length} results for ${subtopic.title}.`,
        subtopic,
        data: { results: outcome.results.map((result) => ({ title: result.title, url: result.url, domain: result.domain })) },
      });

      for (const result of outcome.results.slice(0, pagesPerSubtopic)) {
        checkAbort(input.signal);

        const key = normaliseUrl(result.url);
        if (key === '') continue;

        emit({
          type: 'reading',
          percent: PHASE_PERCENT.reading,
          message: `Reading ${result.domain}`,
          subtopic,
          data: { url: result.url },
        });

        let page: ReadablePage | null = null;
        try {
          page = await readPage(result.url);
        } catch (error) {
          emit({
            type: 'reading',
            percent: PHASE_PERCENT.reading,
            message: `Could not read ${result.domain}; using the snippet instead.`,
            subtopic,
            data: { url: result.url, error: error instanceof Error ? error.message : 'read failed' },
          });
        }

        const existing = sources.get(key);
        if (existing !== undefined) {
          if (!existing.subtopics.includes(subtopic.id)) existing.subtopics.push(subtopic.id);
          existing.corroborated = existing.subtopics.length > 1;
          continue;
        }

        sources.set(key, {
          n: sources.size + 1,
          title: page?.title !== undefined && page.title !== '' ? page.title : result.title,
          url: result.url,
          domain: result.domain,
          snippet: result.snippet,
          text: page?.text !== undefined && page.text !== '' ? page.text : result.snippet,
          subtopics: [subtopic.id],
          corroborated: false,
        });
      }

      checkAbort(input.signal);
      emit({
        type: 'verifying',
        percent: PHASE_PERCENT.verifying,
        message: `Looking for opposing views on ${subtopic.title}…`,
        subtopic,
      });

      try {
        const opposing = await search({
          query: `${subtopic.query} criticism OR limitations OR counterargument`,
          mode: 'web',
          limit: 3,
        });
        counter.push({ subtopic, results: opposing.results });
        emit({
          type: 'verifying',
          percent: PHASE_PERCENT.verifying,
          message: opposing.results.length === 0
            ? `No counter-evidence found for ${subtopic.title}.`
            : `${opposing.results.length} opposing sources for ${subtopic.title}.`,
          subtopic,
          data: { results: opposing.results.map((result) => ({ title: result.title, url: result.url })) },
        });
      } catch (error) {
        counter.push({ subtopic, results: [] });
        emit({
          type: 'verifying',
          percent: PHASE_PERCENT.verifying,
          message: `Counter-evidence search failed for ${subtopic.title}.`,
          subtopic,
          data: { error: error instanceof Error ? error.message : 'search failed' },
        });
      }
    }

    checkAbort(input.signal);
    emit({
      type: 'verifying',
      percent: PHASE_PERCENT.verifying,
      message:
        `${[...sources.values()].filter((source) => source.corroborated).length} of ${sources.size} sources were corroborated across subtopics.`,
      data: {
        corroborated: [...sources.values()].filter((source) => source.corroborated).map((source) => source.n),
        opposing: counter.reduce((total, entry) => total + entry.results.length, 0),
      },
    });

    const collected = [...sources.values()];
    emit({ type: 'synthesizing', percent: PHASE_PERCENT.synthesizing, message: 'Synthesising the report…' });

    let report: string;
    let strategy: 'llm' | 'fallback' = 'fallback';

    if (deps.complete !== undefined && collected.length > 0) {
      try {
        const generated = await deps.complete(synthesisPrompt(input.question, collected));
        if (generated.trim() !== '') {
          report = generated.trim();
          strategy = 'llm';
        } else {
          report = composeReport({ question: input.question, plan, sources: collected, findings, counter });
        }
      } catch {
        report = composeReport({ question: input.question, plan, sources: collected, findings, counter });
      }
    } else {
      report = composeReport({ question: input.question, plan, sources: collected, findings, counter });
    }

    const citations = citationsOf(report, collected);

    emit({
      type: 'completed',
      percent: PHASE_PERCENT.completed,
      message: 'Research complete.',
      data: { strategy, sources: collected.length, citations: citations.length },
    });

    return { status: 'completed', plan, report, citations, sources: collected, steps };
  } catch (error) {
    if (error instanceof Cancelled) {
      emit({ type: 'cancelled', percent: 0, message: 'Research cancelled. Progress saved.' });
      return {
        status: 'cancelled',
        plan: input.plan ?? { question: input.question, subtopics: [], strategy: 'heuristic', createdAt: new Date().toISOString() },
        report: '',
        citations: [],
        sources: [...sources.values()],
        steps,
      };
    }

    const message = error instanceof Error && error.message !== '' ? error.message : 'Research failed.';
    emit({ type: 'failed', percent: 0, message });
    return {
      status: 'failed',
      plan: input.plan ?? { question: input.question, subtopics: [], strategy: 'heuristic', createdAt: new Date().toISOString() },
      report: '',
      citations: [],
      sources: [...sources.values()],
      steps,
      error: message,
    };
  }
}

/**
 * Research planning.
 *
 * A plan is an explicit, ordered list of subtopics. Asking a model for one
 * produces better decomposition than any template, but a model is not always
 * configured (or may answer with prose), so a deterministic template is the
 * fallback. Both paths produce the same shape, so the engine never has to care
 * which one ran.
 */

export interface Subtopic {
  id: string;
  title: string;
  /** The query actually sent to the search adapters. */
  query: string;
}

export interface ResearchPlan {
  question: string;
  subtopics: Subtopic[];
  strategy: 'llm' | 'heuristic';
  createdAt: string;
}

export type CompleteFn = (prompt: string) => Promise<string>;

const DEFAULT_MAX_SUBTOPICS = 5;

/** The fallback decomposition: coverage, recency, evidence, then opposition. */
export function heuristicPlan(question: string, maxSubtopics = DEFAULT_MAX_SUBTOPICS): Subtopic[] {
  const topics: { title: string; query: string }[] = [
    { title: 'Background and definitions', query: `${question} overview background` },
    { title: 'Current state and latest developments', query: `${question} latest news 2026` },
    { title: 'Evidence and data', query: `${question} data statistics study` },
    { title: 'Limitations, risks and criticism', query: `${question} criticism limitations risks` },
    { title: 'Practical implications', query: `${question} best practices recommendations` },
  ];

  return topics.slice(0, Math.max(1, maxSubtopics)).map((topic, index) => ({
    id: `s${index + 1}`,
    title: topic.title,
    query: topic.query,
  }));
}

/** Pulls a JSON array out of a model reply that may include prose or fences. */
function extractTopics(raw: string): { title: string; query: string }[] {
  const withoutFences = raw.replace(/```(?:json)?/gi, '').trim();
  const start = withoutFences.indexOf('[');
  const end = withoutFences.lastIndexOf(']');
  if (start === -1 || end <= start) return [];

  let parsed: unknown;
  try {
    parsed = JSON.parse(withoutFences.slice(start, end + 1));
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];

  const topics: { title: string; query: string }[] = [];
  for (const entry of parsed) {
    if (typeof entry === 'string' && entry.trim() !== '') {
      topics.push({ title: entry.trim().slice(0, 120), query: entry.trim() });
      continue;
    }
    if (typeof entry === 'object' && entry !== null) {
      const record = entry as { title?: unknown; query?: unknown };
      const title = typeof record.title === 'string' ? record.title.trim() : '';
      const query = typeof record.query === 'string' ? record.query.trim() : '';
      if (title !== '' && query !== '') topics.push({ title: title.slice(0, 120), query: query.slice(0, 300) });
    }
  }
  return topics;
}

export const PLAN_PROMPT_PREAMBLE =
  'You are planning a research task. Reply with a JSON array only, no prose. ' +
  'Each element is {"title": "...", "query": "..."} where query is what to search for.';

/**
 * Builds the plan, preferring the model and falling back on any failure.
 *
 * The fallback is not an error path: a plan made from a template still gives
 * the engine real searches to run, which is what a deployment without a model
 * key needs in order to work at all.
 */
export async function planResearch(input: {
  question: string;
  complete?: CompleteFn | undefined;
  maxSubtopics?: number;
}): Promise<ResearchPlan> {
  const question = input.question.trim();
  const maxSubtopics = Math.max(1, Math.min(input.maxSubtopics ?? DEFAULT_MAX_SUBTOPICS, 8));

  const fallback = (): ResearchPlan => ({
    question,
    subtopics: heuristicPlan(question, maxSubtopics),
    strategy: 'heuristic',
    createdAt: new Date().toISOString(),
  });

  if (input.complete === undefined) return fallback();

  try {
    const reply = await input.complete(
      `${PLAN_PROMPT_PREAMBLE}\n\nResearch question: ${question}\n\n` +
        `Produce at most ${maxSubtopics} subtopics, ordered from background to counter-evidence. ` +
        'Include at least one subtopic that looks for criticism, limitations or opposing views.',
    );

    const topics = extractTopics(reply).slice(0, maxSubtopics);
    if (topics.length === 0) return fallback();

    return {
      question,
      subtopics: topics.map((topic, index) => ({ id: `s${index + 1}`, ...topic })),
      strategy: 'llm',
      createdAt: new Date().toISOString(),
    };
  } catch {
    return fallback();
  }
}

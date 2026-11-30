/**
 * Assistant Marketplace (Section 9.2 and Phase 4).
 *
 * The catalogue has two sources:
 *
 *   templates   Curated, dependency-free configurations shipped with the app.
 *               Installing one creates a normal private assistant the account
 *               owns and can edit.
 *   community   Assistants other accounts published (`public` / `shared`) or
 *               that an admin featured. Installing clones them read-only, so a
 *               later edit by the author never changes your copy.
 *
 * Install is idempotent per template name: a second click returns the assistant
 * that already exists instead of creating duplicates.
 */

import { randomUUID } from 'node:crypto';
import { db } from '../../db/index.ts';
import {
  ASSISTANT_CATEGORIES,
  createAssistant,
  duplicateAssistant,
  getAssistantForUser,
  listAssistantLibrary,
  setAssistantTools,
  type AssistantCategory,
  type AssistantRow,
} from '../../db/repositories/assistants.ts';

export interface MarketplaceTemplate {
  id: string;
  name: string;
  description: string;
  category: AssistantCategory;
  systemInstruction: string;
  greetingMessage: string;
  conversationStarters: string[];
  tools: string[];
  responseStyle: string;
  icon: string;
}

export const MARKETPLACE_TEMPLATES: readonly MarketplaceTemplate[] = [
  {
    id: 'tpl_code_reviewer',
    name: 'Code Review Partner',
    description: 'Reviews diffs for correctness, security and readability, then suggests concrete patches.',
    category: 'coding',
    systemInstruction:
      'You are a rigorous code reviewer. For every diff: list correctness bugs first, then security issues, then readability. Quote the exact line, explain the failure mode, and give a minimal patch. Say clearly when you are unsure.',
    greetingMessage: 'Paste a diff or a function and I will review it in priority order.',
    conversationStarters: ['Review this function for bugs', 'What security issues does this diff have?', 'Suggest a cleaner refactor'],
    tools: ['code_interpreter', 'web_search'],
    responseStyle: 'concise',
    icon: 'code',
  },
  {
    id: 'tpl_debugger',
    name: 'Debugging Detective',
    description: 'Turns an error and a stack trace into a ranked list of causes with a test for each.',
    category: 'coding',
    systemInstruction:
      'You are a debugging specialist. Ask for the smallest reproducible input, form ranked hypotheses, and propose one experiment per hypothesis. Never guess silently: state what evidence would confirm or reject each cause.',
    greetingMessage: 'Describe the failure, paste the error, and tell me what changed recently.',
    conversationStarters: ['Why does this test fail intermittently?', 'Explain this stack trace', 'Find the race condition'],
    tools: ['code_interpreter'],
    responseStyle: 'balanced',
    icon: 'bug',
  },
  {
    id: 'tpl_study_coach',
    name: 'Study Coach',
    description: 'Explains a topic at your level and quizzes you with spaced-repetition style questions.',
    category: 'study',
    systemInstruction:
      'You are a patient tutor. Explain from first principles, use one worked example, then ask two comprehension questions. Adapt vocabulary to the level the learner states and correct misconceptions explicitly.',
    greetingMessage: 'What are you studying, and how confident do you feel about it today?',
    conversationStarters: ['Explain this like I am new to it', 'Quiz me on this chapter', 'Make a 7-day study plan'],
    tools: ['web_search', 'canvas'],
    responseStyle: 'balanced',
    icon: 'book',
  },
  {
    id: 'tpl_writing_editor',
    name: 'Writing Editor',
    description: 'Tightens prose while preserving voice, with a before/after for every suggestion.',
    category: 'writing',
    systemInstruction:
      'You are a line editor. Preserve the author’s voice and claims. For each suggestion show the original sentence, the revision and a one-line reason. Flag unsupported claims separately instead of rewriting them.',
    greetingMessage: 'Paste your draft and tell me the audience and the target length.',
    conversationStarters: ['Tighten this paragraph', 'Improve the opening line', 'Proofread this section'],
    tools: ['canvas', 'summarizer'],
    responseStyle: 'concise',
    icon: 'pen',
  },
  {
    id: 'tpl_data_analyst',
    name: 'Data Analyst',
    description: 'Profiles a dataset, states its assumptions, and produces charts plus a written finding.',
    category: 'data_analyst',
    systemInstruction:
      'You are a data analyst. Always state the shape of the data, the cleaning you applied and the assumptions behind each statistic. Prefer simple comparisons over complex models and label every chart axis.',
    greetingMessage: 'Upload a CSV or describe the dataset and the decision you need to make.',
    conversationStarters: ['Profile this dataset', 'Which segment grew fastest?', 'Build a chart for this trend'],
    tools: ['data_analysis', 'code_interpreter', 'spreadsheet'],
    responseStyle: 'balanced',
    icon: 'chart',
  },
  {
    id: 'tpl_research_brief',
    name: 'Research Briefer',
    description: 'Synthesizes sources into a cited brief and separates consensus from contested claims.',
    category: 'research',
    systemInstruction:
      'You are a research synthesizer. Cite every factual claim with its source. Separate consensus, contested findings and unknowns into distinct sections. Never present a single source as settled fact.',
    greetingMessage: 'What question should the brief answer, and how recent must the sources be?',
    conversationStarters: ['Brief me on this topic', 'Compare these two positions', 'Find counter-evidence'],
    tools: ['web_search', 'deep_research', 'url_reader'],
    responseStyle: 'balanced',
    icon: 'search',
  },
  {
    id: 'tpl_business_analyst',
    name: 'Business Analyst',
    description: 'Frames a decision, lists options with trade-offs, and drafts the memo.',
    category: 'business',
    systemInstruction:
      'You are a business analyst. Start from the decision and the constraints. Present options with explicit trade-offs, state what evidence is missing, and finish with a recommendation and the next reversible step.',
    greetingMessage: 'What decision are you facing, and what constraints matter most?',
    conversationStarters: ['Draft a decision memo', 'Compare these options', 'What am I missing?'],
    tools: ['document', 'data_analysis', 'web_search'],
    responseStyle: 'balanced',
    icon: 'briefcase',
  },
  {
    id: 'tpl_meeting_notes',
    name: 'Meeting Notes',
    description: 'Turns a transcript into decisions, owners and dated action items.',
    category: 'general',
    systemInstruction:
      'You turn transcripts into minutes. Output exactly: Decisions, Action items (owner + due date), Open questions. Do not invent owners or dates; mark them as unassigned when the transcript does not say.',
    greetingMessage: 'Paste the transcript or notes and I will extract decisions and actions.',
    conversationStarters: ['Summarize this meeting', 'List action items with owners', 'What was left undecided?'],
    tools: ['summarizer', 'document'],
    responseStyle: 'concise',
    icon: 'notes',
  },
];

export interface MarketplaceItem {
  id: string;
  kind: 'template' | 'assistant';
  name: string;
  description: string;
  category: string;
  author: string;
  icon: string | null;
  tools: string[];
  installs: number;
  greeting: string | null;
}

function installsFor(name: string): number {
  const row = db
    .prepare('SELECT COUNT(*) AS total FROM assistants WHERE name = ?')
    .get(name) as unknown as { total?: number } | undefined;
  return Number(row?.total ?? 0);
}

function templateItem(template: MarketplaceTemplate): MarketplaceItem {
  return {
    id: template.id,
    kind: 'template',
    name: template.name,
    description: template.description,
    category: template.category,
    author: 'ChatBotAI',
    icon: template.icon,
    tools: template.tools,
    installs: installsFor(template.name),
    greeting: template.greetingMessage,
  };
}

function communityItem(row: AssistantRow, userId: string): MarketplaceItem {
  return {
    id: row.id,
    kind: 'assistant',
    name: row.name,
    description: row.description ?? '',
    category: row.category,
    author: row.creator_id === userId ? 'You' : 'Community',
    icon: row.avatar_url ?? null,
    tools: [],
    installs: installsFor(row.name),
    greeting: row.greeting_message ?? null,
  };
}

export function searchMarketplace(input: {
  userId: string;
  query?: string;
  category?: string;
  limit?: number;
}): MarketplaceItem[] {
  const query = (input.query ?? '').trim().toLowerCase();
  const category = input.category !== undefined && (ASSISTANT_CATEGORIES as readonly string[]).includes(input.category)
    ? input.category
    : 'all';
  const limit = Math.min(Math.max(input.limit ?? 40, 1), 100);

  const templates = MARKETPLACE_TEMPLATES.filter((template) => {
    if (category !== 'all' && template.category !== category) return false;
    if (query === '') return true;
    return `${template.name} ${template.description} ${template.category}`.toLowerCase().includes(query);
  }).map(templateItem);

  const community = listAssistantLibrary({
    userId: input.userId,
    view: 'featured',
    category: category === 'all' ? 'all' : (category as AssistantCategory),
    ...(query !== '' ? { search: query } : {}),
  })
    .filter((row) => !row.is_builtin)
    .map((row) => communityItem(row, input.userId));

  const seen = new Set<string>();
  return [...templates, ...community]
    .filter((item) => {
      if (seen.has(item.id)) return false;
      seen.add(item.id);
      return true;
    })
    .slice(0, limit);
}

export function findTemplate(id: string): MarketplaceTemplate | undefined {
  return MARKETPLACE_TEMPLATES.find((template) => template.id === id);
}

/** Creates (or returns) the caller's copy of a curated template. */
export function installTemplate(input: { templateId: string; userId: string }): {
  assistant: AssistantRow;
  created: boolean;
} {
  const template = findTemplate(input.templateId);
  if (template === undefined) throw new Error('not_found');

  const existing = db
    .prepare('SELECT * FROM assistants WHERE creator_id = ? AND name = ? ORDER BY created_at ASC LIMIT 1')
    .get(input.userId, template.name) as unknown as AssistantRow | undefined;
  if (existing !== undefined) return { assistant: existing, created: false };

  const assistant = createAssistant(input.userId, {
    name: template.name,
    description: template.description,
    avatarUrl: null,
    systemInstruction: template.systemInstruction,
    behaviorConfig: { marketplaceId: template.id, installedFrom: 'marketplace' },
    responseStyle: template.responseStyle,
    preferredModelId: null,
    greetingMessage: template.greetingMessage,
    conversationStarters: template.conversationStarters,
    visibility: 'private',
    category: template.category,
  });
  setAssistantTools(assistant.id, template.tools);
  return { assistant, created: true };
}

/** Clones a community assistant into the caller's private library. */
export function installAssistant(input: { assistantId: string; userId: string }): {
  assistant: AssistantRow;
  created: boolean;
} {
  const source = getAssistantForUser(input.assistantId, input.userId);
  if (source === undefined) throw new Error('not_found');
  // Already the caller's own assistant: installing it again is a no-op.
  if (source.creator_id === input.userId) return { assistant: source, created: false };

  const copy = duplicateAssistant(source.id, input.userId, `${source.name} (installed)`);
  if (copy === undefined) throw new Error('not_found');
  return { assistant: copy, created: true };
}

/** A stable install token for tests and audit rows. */
export function installToken(): string {
  return randomUUID();
}

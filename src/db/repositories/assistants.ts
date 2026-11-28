/**
 * Custom AI assistants (Sections 9.1–9.3).
 *
 * An assistant is a saved configuration, not a separate conversation: the chat
 * route reads it, injects its instructions and reports its allowed tools, while
 * the transcript stays an ordinary conversation row with `assistant_id` set.
 *
 * Visibility is enforced here rather than in the route so every reader — the
 * library, the detail view, the agent engine — agrees on one rule:
 *
 *   private   the creator alone
 *   shared    the creator, plus every signed-in account (read-only use)
 *   public    every signed-in account
 *   featured  the seeded archetypes; visible to every signed-in account
 *
 * Editing, deleting, duplicating and tool changes stay with the creator.
 */

import { randomUUID } from 'node:crypto';
import type { SQLInputValue } from 'node:sqlite';
import { db } from '../index.ts';
import { toSqlValue } from './sql.ts';

const NOW_MS = `strftime('%Y-%m-%d %H:%M:%f', 'now')`;

export const ASSISTANT_CATEGORIES = [
  'coding',
  'study',
  'writing',
  'data_analyst',
  'research',
  'business',
  'general',
] as const;

export type AssistantCategory = (typeof ASSISTANT_CATEGORIES)[number];

export const ASSISTANT_VISIBILITIES = ['private', 'shared', 'public', 'featured'] as const;
export type AssistantVisibility = (typeof ASSISTANT_VISIBILITIES)[number];

export interface AssistantRow {
  id: string;
  creator_id: string;
  name: string;
  description?: string | null;
  avatar_url?: string | null;
  system_instruction?: string | null;
  behavior_config: string;
  response_style?: string | null;
  preferred_model_id?: string | null;
  user_custom_model_id?: string | null;
  greeting_message?: string | null;
  conversation_starters: string;
  visibility: AssistantVisibility;
  category: AssistantCategory;
  rating_avg: number;
  rating_count: number;
  is_builtin: number;
  is_archived: number;
  created_at: string;
  updated_at: string;
}

export interface AssistantToolRow {
  assistant_id: string;
  tool_key: string;
  is_enabled: number;
  config: string;
}

export interface AssistantLibraryRow extends AssistantRow {
  is_favorite: number;
  my_rating: number | null;
  last_used_at: string | null;
  conversation_count: number;
  tool_count: number;
}

export interface AssistantInput {
  name: string;
  description?: string | null;
  avatarUrl?: string | null;
  systemInstruction?: string | null;
  behaviorConfig?: Record<string, unknown>;
  responseStyle?: string | null;
  preferredModelId?: string | null;
  greetingMessage?: string | null;
  conversationStarters?: string[];
  visibility?: AssistantVisibility;
  category?: AssistantCategory;
  isBuiltin?: boolean;
}

function all(sql: string, ...params: SQLInputValue[]): Array<Record<string, unknown>> {
  return db.prepare(sql).all(...params) as unknown as Array<Record<string, unknown>>;
}

function one(sql: string, ...params: SQLInputValue[]): Record<string, unknown> | undefined {
  return db.prepare(sql).get(...params) as unknown as Record<string, unknown> | undefined;
}

/** JSON columns are read defensively: a hand-edited row must not crash a list. */
export function parseJsonArray(raw: unknown): unknown[] {
  if (typeof raw !== 'string' || raw.trim() === '') return [];
  try {
    const parsed = JSON.parse(raw) as unknown;
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function parseJsonObject(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string' || raw.trim() === '') return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
}

export function createAssistant(creatorId: string, input: AssistantInput): AssistantRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO assistants
       (id, creator_id, name, description, avatar_url, system_instruction, behavior_config,
        response_style, preferred_model_id, greeting_message, conversation_starters,
        visibility, category, is_builtin)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    creatorId,
    input.name,
    input.description ?? null,
    input.avatarUrl ?? null,
    input.systemInstruction ?? null,
    JSON.stringify(input.behaviorConfig ?? {}),
    input.responseStyle ?? 'balanced',
    input.preferredModelId ?? null,
    input.greetingMessage ?? null,
    JSON.stringify(input.conversationStarters ?? []),
    input.visibility ?? 'private',
    input.category ?? 'general',
    input.isBuiltin === true ? 1 : 0,
  );
  const row = getAssistantRaw(id);
  if (!row) throw new Error(`Assistant ${id} vanished immediately after insert`);
  return row;
}

export function getAssistantRaw(id: string): AssistantRow | undefined {
  return one(`SELECT * FROM assistants WHERE id = ?`, id) as unknown as AssistantRow | undefined;
}

/**
 * The assistant a caller may read. A private row owned by someone else answers
 * `undefined`, which the route turns into 404 — never 403, because confirming
 * the id exists is itself a leak.
 */
export function getAssistantForUser(id: string, userId: string): AssistantRow | undefined {
  return one(
    `SELECT * FROM assistants
     WHERE id = ? AND is_archived = 0
       AND (creator_id = ? OR visibility IN ('shared', 'public', 'featured'))`,
    id,
    userId,
  ) as unknown as AssistantRow | undefined;
}

/** True when the caller authored the assistant and may change it. */
export function canEditAssistant(assistant: AssistantRow, userId: string): boolean {
  return assistant.creator_id === userId;
}

export interface LibraryQuery {
  userId: string;
  view?: 'mine' | 'featured' | 'recent' | 'all';
  category?: AssistantCategory | 'all';
  search?: string;
  favoritesOnly?: boolean;
  limit?: number;
}

/** One library page with favourite state, the caller's rating and usage count. */
export function listAssistantLibrary(query: LibraryQuery): AssistantLibraryRow[] {
  const limit = Math.min(Math.max(query.limit ?? 60, 1), 200);
  // Three placeholder groups in the SELECT: favourite, my rating and last use.
  const params: SQLInputValue[] = [query.userId, query.userId, query.userId];
  const clauses: string[] = ['a.is_archived = 0'];
  const view = query.view ?? 'all';

  if (view === 'mine') {
    // Seeded archetypes belong to "Featured", not to the account's own list.
    clauses.push('a.creator_id = ? AND a.is_builtin = 0');
    params.push(query.userId);
  } else if (view === 'featured') {
    clauses.push(`a.visibility IN ('featured', 'public')`);
  } else if (view !== 'recent') {
    clauses.push(`(a.creator_id = ? OR a.visibility IN ('shared', 'public', 'featured'))`);
    params.push(query.userId);
  }

  if (query.category !== undefined && query.category !== 'all') {
    clauses.push('a.category = ?');
    params.push(query.category);
  }
  if (query.search !== undefined && query.search.trim() !== '') {
    const like = `%${query.search.trim().toLowerCase()}%`;
    clauses.push(`(LOWER(a.name) LIKE ? OR LOWER(COALESCE(a.description, '')) LIKE ?)`);
    params.push(like, like);
  }
  if (query.favoritesOnly === true) {
    clauses.push('EXISTS (SELECT 1 FROM assistant_favorites f WHERE f.assistant_id = a.id AND f.user_id = ?)');
    params.push(query.userId);
  }

  const usage = `(SELECT MAX(c.updated_at) FROM conversations c
                  WHERE c.assistant_id = a.id AND c.user_id = ? AND c.deleted_at IS NULL)`;

  if (view === 'recent') {
    clauses.push(`${usage} IS NOT NULL`);
  }

  params.push(limit);

  return all(
    `SELECT a.*,
            CASE WHEN EXISTS (
              SELECT 1 FROM assistant_favorites f WHERE f.assistant_id = a.id AND f.user_id = ?
            ) THEN 1 ELSE 0 END AS is_favorite,
            (SELECT r.rating FROM assistant_ratings r
              WHERE r.assistant_id = a.id AND r.user_id = ?) AS my_rating,
            ${usage} AS last_used_at,
            (SELECT COUNT(*) FROM conversations c
              WHERE c.assistant_id = a.id AND c.deleted_at IS NULL) AS conversation_count,
            (SELECT COUNT(*) FROM assistant_tools t
              WHERE t.assistant_id = a.id AND t.is_enabled = 1) AS tool_count
     FROM assistants a
     WHERE ${clauses.join(' AND ')}
     ORDER BY ${view === 'recent' ? 'last_used_at DESC' : 'a.is_builtin DESC, a.rating_avg DESC, a.updated_at DESC'}
     LIMIT ?`,
    ...params,
  ) as unknown as AssistantLibraryRow[];
}

export function updateAssistant(
  id: string,
  creatorId: string,
  input: Partial<AssistantInput>,
): AssistantRow | undefined {
  const sets: string[] = [];
  const params: SQLInputValue[] = [];
  const put = (column: string, value: unknown): void => {
    sets.push(`${column} = ?`);
    params.push(toSqlValue(value));
  };

  if (input.name !== undefined) put('name', input.name);
  if (input.description !== undefined) put('description', input.description);
  if (input.avatarUrl !== undefined) put('avatar_url', input.avatarUrl);
  if (input.systemInstruction !== undefined) put('system_instruction', input.systemInstruction);
  if (input.behaviorConfig !== undefined) put('behavior_config', JSON.stringify(input.behaviorConfig));
  if (input.responseStyle !== undefined) put('response_style', input.responseStyle);
  if (input.preferredModelId !== undefined) put('preferred_model_id', input.preferredModelId);
  if (input.greetingMessage !== undefined) put('greeting_message', input.greetingMessage);
  if (input.conversationStarters !== undefined) {
    put('conversation_starters', JSON.stringify(input.conversationStarters));
  }
  if (input.visibility !== undefined) put('visibility', input.visibility);
  if (input.category !== undefined) put('category', input.category);

  if (sets.length === 0) return getAssistantRaw(id);
  sets.push(`updated_at = ${NOW_MS}`);
  params.push(id, creatorId);
  db.prepare(`UPDATE assistants SET ${sets.join(', ')} WHERE id = ? AND creator_id = ?`).run(...params);
  return getAssistantRaw(id);
}

export function deleteAssistant(id: string, creatorId: string): boolean {
  return db.prepare(`DELETE FROM assistants WHERE id = ? AND creator_id = ?`).run(id, creatorId).changes > 0;
}

/** Copies every scalar field and the tool switches into a new private assistant. */
export function duplicateAssistant(id: string, creatorId: string, name?: string): AssistantRow | undefined {
  const source = getAssistantRaw(id);
  if (!source) return undefined;
  if (source.creator_id !== creatorId && source.visibility === 'private') return undefined;

  const copy = createAssistant(creatorId, {
    name: name ?? `${source.name} (copy)`,
    description: source.description ?? null,
    avatarUrl: source.avatar_url ?? null,
    systemInstruction: source.system_instruction ?? null,
    behaviorConfig: parseJsonObject(source.behavior_config),
    responseStyle: source.response_style ?? 'balanced',
    preferredModelId: source.preferred_model_id ?? null,
    greetingMessage: source.greeting_message ?? null,
    conversationStarters: parseJsonArray(source.conversation_starters).filter(
      (entry): entry is string => typeof entry === 'string',
    ),
    visibility: 'private',
    category: source.category,
  });

  setAssistantTools(
    copy.id,
    listAssistantTools(id)
      .filter((tool) => tool.is_enabled === 1)
      .map((tool) => tool.tool_key),
  );
  return getAssistantRaw(copy.id);
}

// ---------------------------------------------------------------------------
// Tool switches
// ---------------------------------------------------------------------------

export function listAssistantTools(assistantId: string): AssistantToolRow[] {
  return all(
    `SELECT * FROM assistant_tools WHERE assistant_id = ? ORDER BY tool_key ASC`,
    assistantId,
  ) as unknown as AssistantToolRow[];
}

/** Replaces the assistant's whole tool set with `enabledKeys`. */
export function setAssistantTools(assistantId: string, enabledKeys: readonly string[]): void {
  db.prepare(`DELETE FROM assistant_tools WHERE assistant_id = ?`).run(assistantId);
  const insert = db.prepare(
    `INSERT INTO assistant_tools (assistant_id, tool_key, is_enabled) VALUES (?, ?, 1)`,
  );
  for (const key of [...new Set(enabledKeys)]) insert.run(assistantId, key);
}

/** The enabled keys, or `undefined` when the assistant has no explicit set. */
export function enabledToolKeys(assistantId: string): string[] | undefined {
  const rows = listAssistantTools(assistantId);
  if (rows.length === 0) return undefined;
  return rows.filter((row) => row.is_enabled === 1).map((row) => row.tool_key);
}

// ---------------------------------------------------------------------------
// Favorites and ratings
// ---------------------------------------------------------------------------

export function setAssistantFavorite(assistantId: string, userId: string, favorite: boolean): boolean {
  if (!favorite) {
    db.prepare(`DELETE FROM assistant_favorites WHERE assistant_id = ? AND user_id = ?`).run(
      assistantId,
      userId,
    );
    return false;
  }
  db.prepare(
    `INSERT OR IGNORE INTO assistant_favorites (assistant_id, user_id) VALUES (?, ?)`,
  ).run(assistantId, userId);
  return true;
}

export function isAssistantFavorite(assistantId: string, userId: string): boolean {
  const row = one(
    `SELECT 1 AS present FROM assistant_favorites WHERE assistant_id = ? AND user_id = ?`,
    assistantId,
    userId,
  );
  return row !== undefined;
}

/** Upserts one account's rating, then refreshes the denormalised average. */
export function rateAssistant(input: {
  assistantId: string;
  userId: string;
  rating: number;
  feedback?: string;
}): { rating_avg: number; rating_count: number } {
  db.prepare(
    `INSERT INTO assistant_ratings (assistant_id, user_id, rating, feedback)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(assistant_id, user_id) DO UPDATE SET
       rating = excluded.rating,
       feedback = excluded.feedback,
       updated_at = ${NOW_MS}`,
  ).run(input.assistantId, input.userId, input.rating, input.feedback ?? null);

  const summary = one(
    `SELECT AVG(rating) AS avg, COUNT(*) AS count FROM assistant_ratings WHERE assistant_id = ?`,
    input.assistantId,
  );
  const average = Number(summary?.['avg'] ?? 0);
  const count = Number(summary?.['count'] ?? 0);
  db.prepare(`UPDATE assistants SET rating_avg = ?, rating_count = ? WHERE id = ?`).run(
    average,
    count,
    input.assistantId,
  );
  return { rating_avg: average, rating_count: count };
}

export function listAssistantRatings(
  assistantId: string,
): Array<{ user_id: string; rating: number; feedback?: string | null; updated_at: string }> {
  return all(
    `SELECT user_id, rating, feedback, updated_at FROM assistant_ratings
     WHERE assistant_id = ? ORDER BY updated_at DESC LIMIT 50`,
    assistantId,
  ) as unknown as Array<{ user_id: string; rating: number; feedback?: string | null; updated_at: string }>;
}

// ---------------------------------------------------------------------------
// Knowledge base attachment
// ---------------------------------------------------------------------------

/**
 * Filters the requested knowledge-base ids down to bases the caller owns.
 *
 * An id belonging to someone else is dropped rather than rejected: the
 * assistant must never index, cite or leak another account's documents, and a
 * silent drop cannot be used to probe which ids exist.
 */
export function ownedKnowledgeBaseIds(userId: string, ids: readonly string[]): string[] {
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => '?').join(', ');
  const rows = all(
    `SELECT id FROM knowledge_bases WHERE user_id = ? AND id IN (${placeholders})`,
    userId,
    ...ids,
  );
  return rows.map((row) => String(row['id']));
}

export interface KnowledgeFileRow {
  original_filename: string;
  mime_type: string;
}

/** File names behind a set of knowledge bases, for prompt injection. */
export function knowledgeBaseFiles(ids: readonly string[]): KnowledgeFileRow[] {
  if (ids.length === 0) return [];
  const placeholders = ids.map(() => '?').join(', ');
  return all(
    `SELECT uf.original_filename, uf.mime_type
     FROM knowledge_documents kd
     JOIN uploaded_files uf ON uf.id = kd.file_id
     WHERE kd.knowledge_base_id IN (${placeholders})
     ORDER BY uf.created_at DESC LIMIT 30`,
    ...ids,
  ) as unknown as KnowledgeFileRow[];
}

// ---------------------------------------------------------------------------
// Built-in archetypes (Section 9.3)
// ---------------------------------------------------------------------------

interface Archetype {
  name: string;
  category: AssistantCategory;
  description: string;
  systemInstruction: string;
  greeting: string;
  starters: string[];
  tools: string[];
  responseStyle: string;
}

export const BUILT_IN_ARCHETYPES: readonly Archetype[] = [
  {
    name: 'Coding Assistant',
    category: 'coding',
    description: 'Debugs, refactors and reviews code with an eye for correctness and clarity.',
    systemInstruction:
      'You are a senior software engineer. Debug systematically, explain the root cause before the fix, ' +
      'prefer small working examples, and call out trade-offs and tests. Never invent APIs.',
    greeting: 'Paste the code or describe the bug — I will start with the root cause, then the fix.',
    starters: [
      'Review this function for bugs',
      'Refactor this code for readability',
      'Explain why this test is flaky',
      'Write a unit test for this behaviour',
    ],
    tools: ['code_interpreter', 'web_search', 'file_analysis', 'calculator'],
    responseStyle: 'concise',
  },
  {
    name: 'Study Assistant',
    category: 'study',
    description: 'Explains topics step by step and builds practice questions.',
    systemInstruction:
      'You are a patient tutor. Explain from first principles, use one concrete example per concept, ' +
      'check understanding with a short question, and never simply hand over graded work.',
    greeting: 'What are we learning today? Tell me the topic and your current level.',
    starters: [
      'Explain this concept simply',
      'Make me a 5-question quiz',
      'Build a study plan for two weeks',
      'Summarise these notes',
    ],
    tools: ['summarizer', 'translator', 'file_analysis', 'web_search'],
    responseStyle: 'balanced',
  },
  {
    name: 'Writing Assistant',
    category: 'writing',
    description: 'Drafts, edits and proofreads articles, stories and business copy.',
    systemInstruction:
      'You are an editor. Preserve the author\'s voice, prefer concrete nouns and active verbs, ' +
      'cut filler, and show the revision rather than describing it.',
    greeting: 'Share a draft or a brief and tell me the audience and tone you want.',
    starters: [
      'Proofread this paragraph',
      'Rewrite this in a warmer tone',
      'Outline an article about this topic',
      'Tighten this to 100 words',
    ],
    tools: ['summarizer', 'translator', 'document', 'file_analysis'],
    responseStyle: 'balanced',
  },
  {
    name: 'Data Analyst',
    category: 'data_analyst',
    description: 'Cleans, summarises and charts tabular data, then explains what it means.',
    systemInstruction:
      'You are a data analyst. State the shape of the data first, report descriptive statistics, ' +
      'name trends with their direction, and never claim causality from correlation.',
    greeting: 'Upload a CSV or paste a table — I will profile it before analysing it.',
    starters: [
      'Profile this dataset',
      'Chart revenue by month',
      'Compare these two segments',
      'Forecast the next three periods',
    ],
    tools: ['data_analysis', 'code_interpreter', 'spreadsheet', 'calculator'],
    responseStyle: 'balanced',
  },
  {
    name: 'Research Assistant',
    category: 'research',
    description: 'Searches, reads and synthesises sources with citations.',
    systemInstruction:
      'You are a research assistant. Separate what the sources say from your own inference, ' +
      'cite every factual claim with its URL, and say plainly when the evidence is thin.',
    greeting: 'Give me a research question and the depth you need — quick scan or full synthesis.',
    starters: [
      'Summarise the state of this field',
      'Find primary sources for this claim',
      'Compare these two studies',
      'Build a research brief',
    ],
    tools: ['web_search', 'deep_research', 'url_reader', 'summarizer', 'document'],
    responseStyle: 'detailed',
  },
  {
    name: 'Business Assistant',
    category: 'business',
    description: 'Turns business context into documents, plans and clear recommendations.',
    systemInstruction:
      'You are a business analyst. Ask for the decision the document must support, structure the ' +
      'answer around it, quantify where the data allows, and flag assumptions explicitly.',
    greeting: 'What decision are we supporting? Share the context and I will structure the document.',
    starters: [
      'Draft a one-page business case',
      'Build a SWOT for this idea',
      'Turn these notes into a memo',
      'Create a slide outline for the board',
    ],
    tools: ['document', 'presentation', 'spreadsheet', 'summarizer', 'web_search'],
    responseStyle: 'balanced',
  },
];

/**
 * Seeds the six archetypes for one account the first time it opens the library.
 *
 * They are owned by that account so visibility, editing and cleanup stay inside
 * the existing ownership model; `is_builtin` marks them as templates, which is
 * what keeps them out of "My Assistants".
 */
export function ensureBuiltInAssistants(userId: string): number {
  const existing = one(
    `SELECT COUNT(*) AS c FROM assistants WHERE creator_id = ? AND is_builtin = 1`,
    userId,
  );
  if (Number(existing?.['c'] ?? 0) > 0) return 0;

  let created = 0;
  for (const archetype of BUILT_IN_ARCHETYPES) {
    const row = createAssistant(userId, {
      name: archetype.name,
      description: archetype.description,
      systemInstruction: archetype.systemInstruction,
      greetingMessage: archetype.greeting,
      conversationStarters: archetype.starters,
      visibility: 'featured',
      category: archetype.category,
      responseStyle: archetype.responseStyle,
      isBuiltin: true,
      behaviorConfig: { archetype: archetype.category, seeded: true },
    });
    setAssistantTools(row.id, archetype.tools);
    created += 1;
  }
  return created;
}

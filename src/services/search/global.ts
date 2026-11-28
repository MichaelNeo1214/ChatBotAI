/**
 * Unified global search (Section 15.1).
 *
 * One query searches seven owned stores: conversations, messages, uploaded
 * files, projects, assistants, scheduled tasks and generated images. Every
 * SELECT is scoped to the signed-in account, and temporary chats are excluded
 * everywhere — a Temporary Chat must never surface in search results.
 *
 * The filters are applied per store only where the column exists: a date range
 * hits each table's own `created_at`/`updated_at`, `model` matches the model
 * identifier a row recorded, `fileType` filters uploads by mime type and
 * extension, and `tags` matches a conversation's JSON tag array.
 */

import type { SQLInputValue } from 'node:sqlite';
import { db } from '../../db/index.ts';

export const GLOBAL_SEARCH_TYPES = [
  'all',
  'conversations',
  'messages',
  'files',
  'projects',
  'assistants',
  'tasks',
  'images',
] as const;

export type GlobalSearchType = (typeof GLOBAL_SEARCH_TYPES)[number];
export type GlobalSearchScope = Exclude<GlobalSearchType, 'all'>;

export interface GlobalSearchFilters {
  q: string;
  type?: GlobalSearchType;
  dateFrom?: string;
  dateTo?: string;
  model?: string;
  fileType?: string;
  tags?: string[];
  limit?: number;
}

export interface GlobalSearchHit {
  type: GlobalSearchScope;
  id: string;
  title: string;
  snippet: string;
  url: string;
  created_at: string;
  meta: Record<string, unknown>;
}

export interface GlobalSearchResult {
  query: string;
  type: GlobalSearchType;
  hits: GlobalSearchHit[];
  counts: Record<GlobalSearchScope, number>;
  total: number;
}

const MAX_LIMIT = 50;
const SNIPPET_LENGTH = 180;

/** Escapes LIKE metacharacters so a query of "%" does not match everything. */
function likeValue(query: string): string {
  return `%${query.replace(/[\\%_]/g, (match) => `\\${match}`)}%`;
}

/**
 * SQLite stores timestamps as `YYYY-MM-DD HH:MM:SS.mmm`, so a bound ISO instant
 * has to be rewritten into the same shape for a lexicographic comparison.
 */
function sqlTime(value: string | undefined, endOfDay: boolean): string | undefined {
  if (value === undefined || value.trim() === '') return undefined;
  const trimmed = value.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(trimmed)) {
    return `${trimmed} ${endOfDay ? '23:59:59.999' : '00:00:00.000'}`;
  }
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) return undefined;
  return new Date(parsed).toISOString().replace('T', ' ').replace('Z', '');
}

function snippet(text: string, query: string): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  if (compact === '') return '';
  const at = compact.toLowerCase().indexOf(query.toLowerCase());
  if (at === -1) return compact.length > SNIPPET_LENGTH ? `${compact.slice(0, SNIPPET_LENGTH - 1)}…` : compact;
  const start = Math.max(0, at - 60);
  const end = Math.min(compact.length, start + SNIPPET_LENGTH);
  return `${start > 0 ? '…' : ''}${compact.slice(start, end).trim()}${end < compact.length ? '…' : ''}`;
}

function escapeQuery(query: string): string {
  return query.trim();
}

/** Adds the shared date bounds to a WHERE list and its parameters. */
function dateBounds(
  filters: GlobalSearchFilters,
  column: string,
  clauses: string[],
  params: SQLInputValue[],
): void {
  const from = sqlTime(filters.dateFrom, false);
  const to = sqlTime(filters.dateTo, true);
  if (from !== undefined) {
    clauses.push(`${column} >= ?`);
    params.push(from);
  }
  if (to !== undefined) {
    clauses.push(`${column} <= ?`);
    params.push(to);
  }
}

function hasTags(filters: GlobalSearchFilters, clauses: string[], params: SQLInputValue[], column: string): void {
  for (const tag of filters.tags ?? []) {
    clauses.push(`${column} LIKE ?`);
    params.push(`%${JSON.stringify(tag).slice(1, -1)}%`);
  }
}

function searchConversations(
  userId: string,
  filters: GlobalSearchFilters,
  limit: number,
): GlobalSearchHit[] {
  const clauses = [
    'c.user_id = ?',
    'c.deleted_at IS NULL',
    'c.is_temporary = 0',
    '(LOWER(c.title) LIKE ? OR EXISTS (SELECT 1 FROM messages m WHERE m.conversation_id = c.id AND LOWER(m.content) LIKE ?))',
  ];
  const params: SQLInputValue[] = [userId, likeValue(filters.q.toLowerCase()), likeValue(filters.q.toLowerCase())];
  dateBounds(filters, 'c.updated_at', clauses, params);
  if (filters.model !== undefined) {
    clauses.push('c.model_id = ?');
    params.push(filters.model);
  }
  hasTags(filters, clauses, params, 'c.tags');
  params.push(limit);

  return db
    .prepare(
      `SELECT c.id, c.title, c.tags, c.model_id, c.project_id, c.updated_at
       FROM conversations c
       WHERE ${clauses.join(' AND ')}
       ORDER BY c.updated_at DESC LIMIT ?`,
    )
    .all(...params)
    .map((row) => {
      const record = row as Record<string, unknown>;
      return {
        type: 'conversations' as const,
        id: String(record['id']),
        title: String(record['title']),
        snippet: '',
        url: `/c/${String(record['id'])}`,
        created_at: String(record['updated_at']),
        meta: {
          model: record['model_id'] ?? null,
          project_id: record['project_id'] ?? null,
          tags: JSON.parse(String(record['tags'] ?? '[]')) as unknown,
        },
      };
    });
}

function searchMessages(
  userId: string,
  filters: GlobalSearchFilters,
  limit: number,
): GlobalSearchHit[] {
  const clauses = ['c.user_id = ?', 'c.deleted_at IS NULL', 'c.is_temporary = 0', 'LOWER(m.content) LIKE ?'];
  const params: SQLInputValue[] = [userId, likeValue(filters.q.toLowerCase())];
  dateBounds(filters, 'm.created_at', clauses, params);
  if (filters.model !== undefined) {
    clauses.push('m.model_identifier = ?');
    params.push(filters.model);
  }
  hasTags(filters, clauses, params, 'c.tags');
  params.push(limit);

  return db
    .prepare(
      `SELECT m.id, m.role, m.content, m.created_at, c.id AS conversation_id, c.title AS conversation_title
       FROM messages m
       JOIN conversations c ON c.id = m.conversation_id
       WHERE ${clauses.join(' AND ')}
       ORDER BY m.created_at DESC LIMIT ?`,
    )
    .all(...params)
    .map((row) => {
      const record = row as Record<string, unknown>;
      return {
        type: 'messages' as const,
        id: String(record['id']),
        title: `${String(record['conversation_title'])} · ${String(record['role'])}`,
        snippet: snippet(String(record['content']), filters.q),
        url: `/c/${String(record['conversation_id'])}`,
        created_at: String(record['created_at']),
        meta: { conversation_id: String(record['conversation_id']), role: String(record['role']) },
      };
    });
}

function searchFiles(userId: string, filters: GlobalSearchFilters, limit: number): GlobalSearchHit[] {
  const clauses = ['user_id = ?', '(LOWER(original_filename) LIKE ? OR LOWER(COALESCE(tags, \'\')) LIKE ?)'];
  const params: SQLInputValue[] = [userId, likeValue(filters.q.toLowerCase()), likeValue(filters.q.toLowerCase())];
  dateBounds(filters, 'created_at', clauses, params);
  if (filters.fileType !== undefined && filters.fileType !== '') {
    clauses.push('(LOWER(mime_type) LIKE ? OR LOWER(original_filename) LIKE ?)');
    const needle = `%${filters.fileType.toLowerCase()}%`;
    params.push(needle, needle);
  }
  hasTags(filters, clauses, params, 'tags');
  params.push(limit);

  return db
    .prepare(
      `SELECT id, original_filename, mime_type, size_bytes, parse_status, created_at
       FROM uploaded_files WHERE ${clauses.join(' AND ')}
       ORDER BY created_at DESC LIMIT ?`,
    )
    .all(...params)
    .map((row) => {
      const record = row as Record<string, unknown>;
      return {
        type: 'files' as const,
        id: String(record['id']),
        title: String(record['original_filename']),
        snippet: `${String(record['mime_type'])} · ${Number(record['size_bytes'])} bytes`,
        url: '/knowledge',
        created_at: String(record['created_at']),
        meta: {
          mime_type: String(record['mime_type']),
          size_bytes: Number(record['size_bytes']),
          parse_status: String(record['parse_status']),
        },
      };
    });
}

function searchProjects(userId: string, filters: GlobalSearchFilters, limit: number): GlobalSearchHit[] {
  const clauses = [
    '(p.owner_id = ? OR EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = p.id AND pm.user_id = ?))',
    '(LOWER(p.name) LIKE ? OR LOWER(COALESCE(p.description, \'\')) LIKE ?)',
  ];
  const params: SQLInputValue[] = [userId, userId, likeValue(filters.q.toLowerCase()), likeValue(filters.q.toLowerCase())];
  dateBounds(filters, 'p.created_at', clauses, params);
  params.push(limit);

  return db
    .prepare(
      `SELECT p.id, p.name, p.description, p.icon, p.color, p.is_favorite, p.created_at
       FROM projects p WHERE ${clauses.join(' AND ')}
       ORDER BY p.created_at DESC LIMIT ?`,
    )
    .all(...params)
    .map((row) => {
      const record = row as Record<string, unknown>;
      return {
        type: 'projects' as const,
        id: String(record['id']),
        title: String(record['name']),
        snippet: snippet(String(record['description'] ?? ''), filters.q),
        url: '/projects',
        created_at: String(record['created_at']),
        meta: {
          icon: record['icon'] ?? null,
          color: record['color'] ?? null,
          is_favorite: Number(record['is_favorite']) === 1,
        },
      };
    });
}

function searchAssistants(userId: string, filters: GlobalSearchFilters, limit: number): GlobalSearchHit[] {
  const clauses = [
    'creator_id = ?',
    '(LOWER(name) LIKE ? OR LOWER(COALESCE(description, \'\')) LIKE ?)',
  ];
  const params: SQLInputValue[] = [userId, likeValue(filters.q.toLowerCase()), likeValue(filters.q.toLowerCase())];
  dateBounds(filters, 'created_at', clauses, params);
  if (filters.model !== undefined) {
    clauses.push('preferred_model_id = ?');
    params.push(filters.model);
  }
  params.push(limit);

  return db
    .prepare(
      `SELECT id, name, description, category, created_at
       FROM assistants WHERE ${clauses.join(' AND ')}
       ORDER BY created_at DESC LIMIT ?`,
    )
    .all(...params)
    .map((row) => {
      const record = row as Record<string, unknown>;
      return {
        type: 'assistants' as const,
        id: String(record['id']),
        title: String(record['name']),
        snippet: snippet(String(record['description'] ?? ''), filters.q),
        url: '/assistants',
        created_at: String(record['created_at']),
        meta: { category: record['category'] ?? null },
      };
    });
}

function searchTasks(userId: string, filters: GlobalSearchFilters, limit: number): GlobalSearchHit[] {
  const clauses = ['user_id = ?', '(LOWER(title) LIKE ? OR LOWER(prompt) LIKE ?)'];
  const params: SQLInputValue[] = [userId, likeValue(filters.q.toLowerCase()), likeValue(filters.q.toLowerCase())];
  dateBounds(filters, 'created_at', clauses, params);
  params.push(limit);

  return db
    .prepare(
      `SELECT id, title, prompt, schedule_type, status, next_run_at, created_at
       FROM scheduled_tasks WHERE ${clauses.join(' AND ')}
       ORDER BY created_at DESC LIMIT ?`,
    )
    .all(...params)
    .map((row) => {
      const record = row as Record<string, unknown>;
      return {
        type: 'tasks' as const,
        id: String(record['id']),
        title: String(record['title']),
        snippet: snippet(String(record['prompt']), filters.q),
        url: '/tasks',
        created_at: String(record['created_at']),
        meta: {
          schedule_type: String(record['schedule_type']),
          status: String(record['status']),
          next_run_at: record['next_run_at'] ?? null,
        },
      };
    });
}

function searchImages(userId: string, filters: GlobalSearchFilters, limit: number): GlobalSearchHit[] {
  const clauses = ['user_id = ?', 'LOWER(prompt) LIKE ?'];
  const params: SQLInputValue[] = [userId, likeValue(filters.q.toLowerCase())];
  dateBounds(filters, 'created_at', clauses, params);
  if (filters.model !== undefined) {
    clauses.push('model_identifier = ?');
    params.push(filters.model);
  }
  if (filters.fileType !== undefined && filters.fileType !== '') {
    clauses.push('LOWER(format) = ?');
    params.push(filters.fileType.toLowerCase());
  }
  params.push(limit);

  return db
    .prepare(
      `SELECT id, prompt, model_identifier, aspect_ratio, format, conversation_id, created_at
       FROM generated_images WHERE ${clauses.join(' AND ')}
       ORDER BY created_at DESC LIMIT ?`,
    )
    .all(...params)
    .map((row) => {
      const record = row as Record<string, unknown>;
      return {
        type: 'images' as const,
        id: String(record['id']),
        title: snippet(String(record['prompt']), filters.q),
        snippet: `${String(record['model_identifier'])} · ${String(record['aspect_ratio'])}`,
        url: '/images',
        created_at: String(record['created_at']),
        meta: {
          format: String(record['format']),
          conversation_id: record['conversation_id'] ?? null,
        },
      };
    });
}

const SCOPE_ORDER: readonly GlobalSearchScope[] = [
  'conversations',
  'messages',
  'files',
  'projects',
  'assistants',
  'tasks',
  'images',
];

/** Runs the requested scopes and returns one ordered list with per-type counts. */
export function globalSearch(userId: string, filters: GlobalSearchFilters): GlobalSearchResult {
  const query = escapeQuery(filters.q);
  const type = filters.type ?? 'all';
  const limit = Math.min(Math.max(filters.limit ?? 20, 1), MAX_LIMIT);

  const searches: Record<GlobalSearchScope, () => GlobalSearchHit[]> = {
    conversations: () => searchConversations(userId, filters, limit),
    messages: () => searchMessages(userId, filters, limit),
    files: () => searchFiles(userId, filters, limit),
    projects: () => searchProjects(userId, filters, limit),
    assistants: () => searchAssistants(userId, filters, limit),
    tasks: () => searchTasks(userId, filters, limit),
    images: () => searchImages(userId, filters, limit),
  };

  const scopes: GlobalSearchScope[] = type === 'all' ? [...SCOPE_ORDER] : [type];
  const counts = Object.fromEntries(SCOPE_ORDER.map((scope) => [scope, 0])) as Record<
    GlobalSearchScope,
    number
  >;
  const hits: GlobalSearchHit[] = [];

  if (query !== '') {
    for (const scope of scopes) {
      const found = searches[scope]();
      counts[scope] = found.length;
      hits.push(...found);
    }
  }

  hits.sort((a, b) => (a.created_at < b.created_at ? 1 : a.created_at > b.created_at ? -1 : 0));

  return { query, type, hits, counts, total: hits.length };
}

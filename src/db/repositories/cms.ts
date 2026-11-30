/**
 * Content management (Section 22.4): announcements, help articles, policies,
 * onboarding copy, prompt suggestions, categories and the featured assistant
 * directory.
 */

import { randomUUID } from 'node:crypto';
import type { SQLInputValue } from 'node:sqlite';
import { db } from '../index.ts';
import { toSqlValue } from './sql.ts';

export const CMS_KINDS = [
  'announcement',
  'help_article',
  'policy',
  'onboarding',
  'suggested_prompt',
  'default_prompt',
  'category',
] as const;

export type CmsKind = (typeof CMS_KINDS)[number];

export interface CmsContentRow {
  id: string;
  kind: CmsKind;
  slug: string;
  title: string;
  body: string;
  metadata: string;
  status: 'draft' | 'published' | 'archived';
  sort_order: number;
  published_at?: string;
  created_at: string;
  updated_at: string;
}

export function isCmsKind(value: unknown): value is CmsKind {
  return typeof value === 'string' && (CMS_KINDS as readonly string[]).includes(value);
}

const NOW_MS = `strftime('%Y-%m-%d %H:%M:%f', 'now')`;

export function ensureCmsDefaults(): void {
  const prompts = [
    ['plan-my-week', 'Plan my week', 'Help me turn this week’s goals into a realistic day-by-day plan.'],
    ['explain-simply', 'Explain a hard idea simply', 'Explain the concept I name below in plain language, with one concrete example.'],
    ['write-better', 'Improve my writing', 'Rewrite the text I paste so it is clearer and more concise, and explain the main changes.'],
    ['debug-this', 'Debug this code', 'Find the bug in the code I paste, explain the cause, and give the corrected version.'],
  ] as const;
  prompts.forEach(([slug, title, body], index) => {
    db.prepare(
      `INSERT OR IGNORE INTO cms_content
         (id, kind, slug, title, body, status, sort_order, published_at)
       VALUES (?, 'suggested_prompt', ?, ?, ?, 'published', ?, ${NOW_MS})`,
    ).run(randomUUID(), slug, title, body, index);
  });

  db.prepare(
    `INSERT OR IGNORE INTO cms_content
       (id, kind, slug, title, body, status, sort_order, published_at)
     VALUES (?, 'onboarding', 'welcome', ?, ?, 'published', 0, ${NOW_MS})`,
  ).run(
    randomUUID(),
    'Welcome to your AI workspace',
    'Ask anything, attach a document, or start from a suggestion below.',
  );

  db.prepare(
    `INSERT OR IGNORE INTO cms_content
       (id, kind, slug, title, body, status, sort_order, published_at)
     VALUES (?, 'policy', 'privacy', ?, ?, 'published', 0, ${NOW_MS})`,
  ).run(
    randomUUID(),
    'Privacy policy',
    'Conversations are stored on this deployment so you can continue them. Feedback is used for quality review. You can export or delete your account data from Settings → Data & privacy.',
  );
}

export function createCmsContent(input: {
  kind: CmsKind;
  slug: string;
  title: string;
  body?: string;
  metadata?: Record<string, unknown>;
  status?: CmsContentRow['status'];
  sortOrder?: number;
}): CmsContentRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO cms_content
       (id, kind, slug, title, body, metadata, status, sort_order, published_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, CASE WHEN ? = 'published' THEN ${NOW_MS} ELSE NULL END)`,
  ).run(
    id,
    input.kind,
    input.slug,
    input.title,
    input.body ?? '',
    JSON.stringify(input.metadata ?? {}),
    input.status ?? 'published',
    input.sortOrder ?? 0,
    input.status ?? 'published',
  );
  const row = getCmsContent(id);
  if (!row) throw new Error(`CMS content ${id} vanished immediately after insert`);
  return row;
}

export function getCmsContent(id: string): CmsContentRow | undefined {
  return db
    .prepare('SELECT * FROM cms_content WHERE id = ?')
    .get(id) as unknown as CmsContentRow | undefined;
}

export function getCmsContentBySlug(kind: CmsKind, slug: string): CmsContentRow | undefined {
  return db
    .prepare('SELECT * FROM cms_content WHERE kind = ? AND slug = ?')
    .get(kind, slug) as unknown as CmsContentRow | undefined;
}

export function listCmsContent(input?: {
  kind?: CmsKind;
  status?: CmsContentRow['status'];
  publishedOnly?: boolean;
}): CmsContentRow[] {
  let sql = 'SELECT * FROM cms_content WHERE 1=1';
  const params: SQLInputValue[] = [];
  if (input?.kind) {
    sql += ' AND kind = ?';
    params.push(input.kind);
  }
  if (input?.status) {
    sql += ' AND status = ?';
    params.push(input.status);
  }
  if (input?.publishedOnly) sql += " AND status = 'published'";
  sql += ' ORDER BY sort_order ASC, created_at ASC';
  return db.prepare(sql).all(...params) as unknown as CmsContentRow[];
}

export function updateCmsContent(
  id: string,
  fields: Partial<{
    kind: CmsKind;
    slug: string;
    title: string;
    body: string;
    metadata: Record<string, unknown>;
    status: CmsContentRow['status'];
    sort_order: number;
  }>,
): boolean {
  const sets: string[] = [];
  const values: SQLInputValue[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    if (key === 'metadata') {
      sets.push('metadata = ?');
      values.push(JSON.stringify(value));
    } else {
      sets.push(`${key} = ?`);
      values.push(toSqlValue(value));
    }
  }
  if (sets.length === 0) return false;
  if (fields.status === 'published') {
    sets.push(`published_at = COALESCE(published_at, ${NOW_MS})`);
  }
  sets.push(`updated_at = ${NOW_MS}`);
  values.push(id);
  return db.prepare(`UPDATE cms_content SET ${sets.join(', ')} WHERE id = ?`).run(...values).changes > 0;
}

export function deleteCmsContent(id: string): boolean {
  return db.prepare('DELETE FROM cms_content WHERE id = ?').run(id).changes > 0;
}

// ---------------------------------------------------------------------------
// Featured assistant directory
// ---------------------------------------------------------------------------

export function featureAssistant(input: {
  assistantId: string;
  featuredBy: string;
  category?: string;
  position?: number;
}): void {
  db.prepare(
    `INSERT INTO featured_assistants (assistant_id, featured_by, category, position)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(assistant_id) DO UPDATE SET
       featured_by = excluded.featured_by,
       category = excluded.category,
       position = excluded.position,
       featured_at = ${NOW_MS}`,
  ).run(input.assistantId, input.featuredBy, input.category ?? null, input.position ?? 0);
}

export function unfeatureAssistant(assistantId: string): boolean {
  return (
    db.prepare('DELETE FROM featured_assistants WHERE assistant_id = ?').run(assistantId)
      .changes > 0
  );
}

export function listFeaturedAssistants() {
  return db
    .prepare(
      `SELECT fa.assistant_id, fa.category, fa.position, fa.featured_at,
              a.name, a.description, a.avatar_url, a.creator_id, a.rating_avg, a.rating_count
       FROM featured_assistants fa
       JOIN assistants a ON a.id = fa.assistant_id
       ORDER BY fa.position ASC, fa.featured_at DESC`,
    )
    .all() as unknown as Array<Record<string, unknown>>;
}

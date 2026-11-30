/**
 * Feedback, quality analytics and suggestions (Section 21).
 *
 * Feedback is intentionally account-scoped on read: analytics show the caller
 * their own satisfaction data and an aggregate model quality view, never the
 * free-text another account wrote. The portal listing is public to signed-in
 * accounts, because that is what an upvote needs.
 */

import { randomUUID } from 'node:crypto';
import type { SQLInputValue } from 'node:sqlite';
import { db } from '../index.ts';
import { toSqlValue } from './sql.ts';

const NOW_MS = `strftime('%Y-%m-%d %H:%M:%f', 'now')`;

export const FEEDBACK_REPORT_CATEGORIES = [
  'incorrect_info',
  'harmful_content',
  'technical_issue',
  'bug_report',
  'feature_request',
] as const;
export type FeedbackReportCategory = (typeof FEEDBACK_REPORT_CATEGORIES)[number];

export const SUGGESTION_TYPES = ['bug', 'feature', 'improvement'] as const;
export type SuggestionType = (typeof SUGGESTION_TYPES)[number];

export interface FeedbackRow {
  id: string;
  user_id: string | null;
  message_id: string | null;
  rating: 'like' | 'dislike';
  category: string | null;
  comment: string | null;
  score: number | null;
  report_category: string | null;
  reason: string | null;
  model_identifier: string | null;
  page_url: string | null;
  status: string;
  created_at: string;
}

export interface SuggestionRow {
  id: string;
  user_id: string | null;
  type: SuggestionType;
  title: string;
  body: string;
  status: 'open' | 'planned' | 'in_progress' | 'done' | 'declined';
  upvote_count: number;
  created_at: string;
  updated_at: string;
}

export function createFeedback(input: {
  userId: string | null;
  messageId?: string | null;
  rating?: 'like' | 'dislike';
  score?: number | null;
  category?: FeedbackReportCategory | null;
  reason?: string | null;
  comment?: string | null;
  modelIdentifier?: string | null;
  pageUrl?: string | null;
}): FeedbackRow {
  const score = input.score ?? null;
  const rating =
    input.rating ?? (score !== null && score >= 4 ? 'like' : 'dislike');
  const category = input.category ?? null;
  const id = randomUUID();
  db.prepare(
    `INSERT INTO feedback
       (id, user_id, message_id, rating, category, comment, score, report_category,
        reason, model_identifier, page_url)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.userId,
    input.messageId ?? null,
    rating,
    // The original `category` column predates structured reports; keep the
    // three legacy values there and use report_category for the full set.
    category !== null && ['incorrect_info', 'harmful_content', 'technical_issue'].includes(category)
      ? category
      : null,
    input.comment ?? null,
    score,
    category,
    input.reason ?? null,
    input.modelIdentifier ?? null,
    input.pageUrl ?? null,
  );
  const row = db.prepare(`SELECT * FROM feedback WHERE id = ?`).get(id) as unknown as
    | FeedbackRow
    | undefined;
  if (!row) throw new Error(`Feedback ${id} vanished immediately after insert`);
  return row;
}

export function listFeedbackForUser(userId: string, limit = 50): FeedbackRow[] {
  return db
    .prepare(`SELECT * FROM feedback WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`)
    .all(userId, limit) as unknown as FeedbackRow[];
}

export interface ModelQualityRow {
  model_identifier: string;
  total: number;
  likes: number;
  dislikes: number;
  average_score: number | null;
  satisfaction_rate: number;
}

export interface FeedbackAnalytics {
  total: number;
  likes: number;
  dislikes: number;
  rated: number;
  averageScore: number | null;
  satisfactionRate: number;
  categories: Array<{ category: string; count: number }>;
  models: ModelQualityRow[];
}

/** Aggregates the caller's feedback by sentiment, category and model. */
export function feedbackAnalytics(userId: string): FeedbackAnalytics {
  const totals = db
    .prepare(
      `SELECT
         COUNT(*) AS total,
         SUM(CASE WHEN rating = 'like' THEN 1 ELSE 0 END) AS likes,
         SUM(CASE WHEN rating = 'dislike' THEN 1 ELSE 0 END) AS dislikes,
         AVG(score) AS average_score
       FROM feedback WHERE user_id = ?`,
    )
    .get(userId) as Record<string, unknown> | undefined;

  const categories = db
    .prepare(
      `SELECT COALESCE(report_category, category) AS category, COUNT(*) AS count
         FROM feedback
        WHERE user_id = ? AND COALESCE(report_category, category) IS NOT NULL
        GROUP BY COALESCE(report_category, category)
        ORDER BY count DESC`,
    )
    .all(userId) as Array<{ category: string; count: number }>;

  const models = db
    .prepare(
      `SELECT COALESCE(f.model_identifier, m.model_identifier, 'unknown') AS model_identifier,
              COUNT(*) AS total,
              SUM(CASE WHEN f.rating = 'like' THEN 1 ELSE 0 END) AS likes,
              SUM(CASE WHEN f.rating = 'dislike' THEN 1 ELSE 0 END) AS dislikes,
              AVG(f.score) AS average_score
         FROM feedback f
         LEFT JOIN messages m ON m.id = f.message_id
        WHERE f.user_id = ?
        GROUP BY COALESCE(f.model_identifier, m.model_identifier, 'unknown')
        ORDER BY total DESC`,
    )
    .all(userId) as Array<{
    model_identifier: string;
    total: number;
    likes: number;
    dislikes: number;
    average_score: number | null;
  }>;

  const total = Number(totals?.['total'] ?? 0);
  const likes = Number(totals?.['likes'] ?? 0);
  const dislikes = Number(totals?.['dislikes'] ?? 0);
  const average = totals?.['average_score'];
  const rated = likes + dislikes;

  return {
    total,
    likes,
    dislikes,
    rated,
    averageScore: typeof average === 'number' ? Math.round(average * 100) / 100 : null,
    satisfactionRate: rated === 0 ? 0 : Math.round((likes / rated) * 1000) / 10,
    categories: categories.map((row) => ({ category: row.category, count: Number(row.count) })),
    models: models.map((row) => {
      const rowTotal = Number(row.total);
      const rowLikes = Number(row.likes);
      return {
        model_identifier: row.model_identifier,
        total: rowTotal,
        likes: rowLikes,
        dislikes: Number(row.dislikes),
        average_score: row.average_score === null ? null : Math.round(Number(row.average_score) * 100) / 100,
        satisfaction_rate: rowTotal === 0 ? 0 : Math.round((rowLikes / rowTotal) * 1000) / 10,
      };
    }),
  };
}

// ---------------------------------------------------------------------------
// Suggestions
// ---------------------------------------------------------------------------

export function createSuggestion(input: {
  userId: string;
  type: SuggestionType;
  title: string;
  body?: string;
}): SuggestionRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO suggestions (id, user_id, type, title, body) VALUES (?, ?, ?, ?, ?)`,
  ).run(id, input.userId, input.type, input.title, input.body ?? '');
  const row = getSuggestion(id);
  if (!row) throw new Error(`Suggestion ${id} vanished immediately after insert`);
  return row;
}

export function getSuggestion(id: string): SuggestionRow | undefined {
  return db.prepare(`SELECT * FROM suggestions WHERE id = ?`).get(id) as unknown as
    | SuggestionRow
    | undefined;
}

export function listSuggestions(input: {
  userId?: string;
  type?: SuggestionType | 'all';
  status?: string;
  limit?: number;
}): Array<SuggestionRow & { has_voted: boolean }> {
  const params: SQLInputValue[] = [input.userId ?? ''];
  const clauses: string[] = [];
  if (input.type !== undefined && input.type !== 'all') {
    clauses.push('s.type = ?');
    params.push(input.type);
  }
  if (input.status !== undefined && input.status !== 'all') {
    clauses.push('s.status = ?');
    params.push(input.status);
  }
  params.push(Math.min(Math.max(input.limit ?? 50, 1), 100));

  return db
    .prepare(
      `SELECT s.*,
              CASE WHEN EXISTS (
                SELECT 1 FROM suggestion_votes v WHERE v.suggestion_id = s.id AND v.user_id = ?
              ) THEN 1 ELSE 0 END AS has_voted
         FROM suggestions s
         ${clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : ''}
         ORDER BY s.upvote_count DESC, s.created_at DESC
         LIMIT ?`,
    )
    .all(...params)
    .map((row) => {
      const record = row as unknown as SuggestionRow & { has_voted: number };
      return { ...record, has_voted: record.has_voted === 1 };
    });
}

export function setSuggestionVote(input: {
  suggestionId: string;
  userId: string;
  vote: boolean;
}): { upvote_count: number; has_voted: boolean } | undefined {
  const suggestion = getSuggestion(input.suggestionId);
  if (!suggestion) return undefined;

  if (input.vote) {
    db.prepare(
      `INSERT OR IGNORE INTO suggestion_votes (suggestion_id, user_id) VALUES (?, ?)`,
    ).run(input.suggestionId, input.userId);
  } else {
    db.prepare(`DELETE FROM suggestion_votes WHERE suggestion_id = ? AND user_id = ?`).run(
      input.suggestionId,
      input.userId,
    );
  }

  const count = db
    .prepare(`SELECT COUNT(*) AS c FROM suggestion_votes WHERE suggestion_id = ?`)
    .get(input.suggestionId) as { c?: number } | undefined;
  const upvoteCount = Number(count?.c ?? 0);
  db.prepare(`UPDATE suggestions SET upvote_count = ?, updated_at = ${NOW_MS} WHERE id = ?`).run(
    upvoteCount,
    input.suggestionId,
  );

  const voted = db
    .prepare(`SELECT 1 AS present FROM suggestion_votes WHERE suggestion_id = ? AND user_id = ?`)
    .get(input.suggestionId, input.userId);
  return { upvote_count: upvoteCount, has_voted: voted !== undefined };
}

// ---------------------------------------------------------------------------
// Changelog acknowledgement
// ---------------------------------------------------------------------------

export function getLastSeenChangelogVersion(userId: string): string | null {
  const row = db
    .prepare(`SELECT last_seen_version FROM changelog_views WHERE user_id = ?`)
    .get(userId) as { last_seen_version?: string } | undefined;
  return row?.last_seen_version ?? null;
}

export function markChangelogSeen(userId: string, version: string): void {
  db.prepare(
    `INSERT INTO changelog_views (user_id, last_seen_version, seen_at)
     VALUES (?, ?, ${NOW_MS})
     ON CONFLICT(user_id) DO UPDATE SET last_seen_version = excluded.last_seen_version,
       seen_at = excluded.seen_at`,
  ).run(userId, toSqlValue(version));
}

/** True only when `messageId` belongs to a conversation this account owns. */
export function userOwnsMessage(userId: string, messageId: string): boolean {
  return (
    db
      .prepare(
        `SELECT 1 AS present FROM messages m
           JOIN conversations c ON c.id = m.conversation_id
          WHERE m.id = ? AND c.user_id = ?`,
      )
      .get(messageId, userId) !== undefined
  );
}

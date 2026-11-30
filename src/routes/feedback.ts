/**
 * Feedback, quality analytics and the suggestion portal (Section 21).
 *
 *   POST /api/feedback                        like/dislike, 1–5 score, structured report
 *   GET  /api/feedback                        this account's feedback
 *   GET  /api/feedback/analytics              satisfaction by model and category
 *   GET  /api/feedback/suggestions            public-to-signed-in portal
 *   POST /api/feedback/suggestions            file a bug or feature request
 *   POST /api/feedback/suggestions/:id/vote   upvote
 *   DELETE /api/feedback/suggestions/:id/vote remove an upvote
 *
 * Feedback is readable only by the account that wrote it. The portal is
 * readable by every signed-in account because voting needs the list.
 */

import { Router } from 'express';
import type { Request, Response } from 'express';
import {
  FEEDBACK_REPORT_CATEGORIES,
  SUGGESTION_TYPES,
  createFeedback,
  createSuggestion,
  feedbackAnalytics,
  listFeedbackForUser,
  listSuggestions,
  setSuggestionVote,
  userOwnsMessage,
  type FeedbackReportCategory,
  type SuggestionType,
} from '../db/repositories/feedback.ts';
import { HttpError, badRequest } from '../middleware/errors.ts';
import { rateLimit } from '../middleware/rate-limit.ts';

export const feedbackRouter = Router();

const LIMITER = rateLimit({
  windowMs: 60_000,
  max: 90,
  code: 'rate_limited',
  message: 'Too many feedback requests. Please wait a moment.',
});
feedbackRouter.use(LIMITER);

function requireUser(req: Request): string {
  const userId = req.userId;
  if (!userId) throw new HttpError(401, 'Sign in required', { code: 'auth_required' });
  return userId;
}

function optionalString(
  body: Record<string, unknown>,
  key: string,
  max: number,
): string | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw badRequest(`"${key}" must be a string.`);
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  if (trimmed.length > max) throw badRequest(`"${key}" must be at most ${max} characters.`);
  return trimmed;
}

function readCategory(value: unknown): FeedbackReportCategory | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (
    typeof value !== 'string' ||
    !(FEEDBACK_REPORT_CATEGORIES as readonly string[]).includes(value)
  ) {
    throw badRequest(
      `"category" must be one of ${FEEDBACK_REPORT_CATEGORIES.join(', ')}.`,
    );
  }
  return value as FeedbackReportCategory;
}

function readScore(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const score = typeof value === 'number' ? value : Number(value);
  if (!Number.isInteger(score) || score < 1 || score > 5) {
    throw badRequest('"score" must be an integer from 1 to 5.');
  }
  return score;
}

feedbackRouter.post('/', (req, res) => {
  const userId = requireUser(req);
  const body = (req.body ?? {}) as Record<string, unknown>;

  const ratingRaw = body['rating'];
  if (ratingRaw !== undefined && ratingRaw !== 'like' && ratingRaw !== 'dislike') {
    throw badRequest('"rating" must be "like" or "dislike".');
  }
  const rating = ratingRaw as 'like' | 'dislike' | undefined;
  const score = readScore(body['score'] ?? body['score_1_5']);
  const category = readCategory(body['category'] ?? body['report_category']);
  const reason = optionalString(body, 'reason', 500);
  const comment = optionalString(body, 'comment', 2000);
  const pageUrl = optionalString(body, 'page_url', 500);
  const messageId = optionalString(body, 'message_id', 80);

  if (
    rating === undefined &&
    score === undefined &&
    category === undefined &&
    comment === undefined &&
    reason === undefined
  ) {
    throw badRequest('Send a rating, a score, a report category, a reason or a comment.');
  }
  if (messageId !== undefined && !userOwnsMessage(userId, messageId)) {
    throw new HttpError(404, 'Message not found');
  }

  const row = createFeedback({
    userId,
    messageId: messageId ?? null,
    ...(rating !== undefined ? { rating } : {}),
    ...(score !== undefined ? { score } : {}),
    category: category ?? null,
    reason: reason ?? null,
    comment: comment ?? null,
    pageUrl: pageUrl ?? null,
  });

  res.status(201).json({
    feedback: {
      id: row.id,
      rating: row.rating,
      score: row.score,
      category: row.report_category,
      reason: row.reason,
      comment: row.comment,
      message_id: row.message_id,
      created_at: row.created_at,
    },
    message: 'Thank you. Your report was recorded.',
    privacy_notice:
      'Feedback is stored on this deployment for quality review. It is not used to train third-party models unless you opt in.',
  });
});

feedbackRouter.get('/', (req, res) => {
  const userId = requireUser(req);
  const rows = listFeedbackForUser(userId);
  res.json({
    feedback: rows.map((row) => ({
      id: row.id,
      message_id: row.message_id,
      rating: row.rating,
      score: row.score,
      category: row.report_category ?? row.category,
      reason: row.reason,
      comment: row.comment,
      status: row.status,
      created_at: row.created_at,
    })),
    count: rows.length,
  });
});

feedbackRouter.get('/analytics', (req, res) => {
  const userId = requireUser(req);
  const analytics = feedbackAnalytics(userId);
  res.json({
    ...analytics,
    privacy: {
      scope: 'your_feedback',
      notice:
        'These statistics cover feedback you submitted on this deployment. They are shown to help you judge model quality; they are not shared with model providers for training unless you opt in.',
      training_opt_in: false,
    },
  });
});

feedbackRouter.get('/suggestions', (req, res) => {
  const userId = requireUser(req);
  const typeRaw = req.query['type'];
  const statusRaw = req.query['status'];
  const type =
    typeof typeRaw === 'string' && (SUGGESTION_TYPES as readonly string[]).includes(typeRaw)
      ? (typeRaw as SuggestionType)
      : 'all';
  const status = typeof statusRaw === 'string' && statusRaw !== '' ? statusRaw : 'all';
  const rows = listSuggestions({ userId, type, status });
  res.json({ suggestions: rows, count: rows.length });
});

feedbackRouter.post('/suggestions', (req, res) => {
  const userId = requireUser(req);
  const body = (req.body ?? {}) as Record<string, unknown>;
  const typeRaw = body['type'] ?? 'feature';
  if (
    typeof typeRaw !== 'string' ||
    !(SUGGESTION_TYPES as readonly string[]).includes(typeRaw)
  ) {
    throw badRequest(`"type" must be one of ${SUGGESTION_TYPES.join(', ')}.`);
  }
  const title = optionalString(body, 'title', 140);
  if (title === undefined || title.length < 4) {
    throw badRequest('"title" must be between 4 and 140 characters.');
  }
  const description = optionalString(body, 'body', 4000) ?? '';
  const row = createSuggestion({
    userId,
    type: typeRaw as SuggestionType,
    title,
    body: description,
  });
  res.status(201).json({ suggestion: { ...row, has_voted: false } });
});

function vote(req: Request, res: Response, voteValue: boolean): void {
  const userId = requireUser(req);
  const result = setSuggestionVote({
    suggestionId: req.params.id ?? '',
    userId,
    vote: voteValue,
  });
  if (result === undefined) throw new HttpError(404, 'Suggestion not found');
  res.json(result);
}

feedbackRouter.post('/suggestions/:id/vote', (req, res) => vote(req, res, true));
feedbackRouter.delete('/suggestions/:id/vote', (req, res) => vote(req, res, false));

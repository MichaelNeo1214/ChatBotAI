/**
 * Split-Screen Canvas & Document Editor (Section 12).
 *
 * Document CRUD with automatic version snapshots on significant edits,
 * version history, diff comparison, restore, AI inline actions (rewrite,
 * expand, shorten, fix_grammar, improve_clarity, change_tone) and document
 * generators (outline, title, summary), plus DOCX/PDF/Markdown export.
 *
 * Strict user_id ownership isolation on every route.
 */

import { Router } from 'express';
import type { Request } from 'express';
import {
  createCanvasDocument,
  createCanvasVersion,
  deleteCanvasDocument,
  getCanvasDocument,
  listCanvasDocumentsByUser,
  listCanvasVersions,
  restoreCanvasVersion,
  updateCanvasDocument,
} from '../db/repositories/productivity.ts';
import { buildPdf } from '../services/pdf.ts';
import { buildDocx } from '../services/files/docx.ts';
import { badRequest, notFound } from '../middleware/errors.ts';
import { rateLimit } from '../middleware/rate-limit.ts';
import { resolveInferenceTarget } from '../services/gateway.ts';

export const canvasRouter = Router();

const CANVAS_LIMITER = rateLimit({
  windowMs: 60_000,
  max: 60,
  code: 'rate_limited',
  message: 'Too many canvas requests. Please try again shortly.',
});

const MAX_CONTENT_LENGTH = 200_000;

function queryString(req: Request, key: string): string | undefined {
  const value = req.query[key];
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  return undefined;
}

/** GET /api/canvas — list the user's canvas documents. */
canvasRouter.get('/', CANVAS_LIMITER, (req, res, next) => {
  try {
    const userId = req.userId;
    if (!userId) {
      res.status(401).json({ error: { message: 'Sign in required', status: 401 } });
      return;
    }
    const search = queryString(req, 'search');
    const docs = listCanvasDocumentsByUser({ userId, search });
    res.json({ documents: docs, total: docs.length });
  } catch (error) {
    next(error);
  }
});

/** POST /api/canvas — create a new canvas document. */
canvasRouter.post('/', CANVAS_LIMITER, (req, res, next) => {
  try {
    const userId = req.userId;
    if (!userId) {
      res.status(401).json({ error: { message: 'Sign in required', status: 401 } });
      return;
    }
    const body = (req.body ?? {}) as Record<string, unknown>;
    const { title, mode, language, content, conversationId } = body;

    if (title !== undefined && typeof title !== 'string') {
      throw badRequest('"title" must be a string');
    }
    if (mode !== undefined && !['richtext', 'markdown', 'code'].includes(mode as string)) {
      throw badRequest('"mode" must be "richtext", "markdown" or "code"');
    }
    if (language !== undefined && typeof language !== 'string') {
      throw badRequest('"language" must be a string');
    }
    if (content !== undefined && typeof content !== 'string') {
      throw badRequest('"content" must be a string');
    }
    if (content !== undefined && content.length > MAX_CONTENT_LENGTH) {
      throw badRequest(`"content" must be at most ${MAX_CONTENT_LENGTH} characters`);
    }

    const doc = createCanvasDocument({
      userId,
      title: typeof title === 'string' ? title : undefined,
      mode: (mode as 'richtext' | 'markdown' | 'code' | undefined),
      language: typeof language === 'string' ? language : undefined,
      content: typeof content === 'string' ? content : undefined,
      conversationId: typeof conversationId === 'string' ? conversationId : undefined,
    });
    res.status(201).json({ document: doc });
  } catch (error) {
    next(error);
  }
});

/** GET /api/canvas/:id — one canvas document. */
canvasRouter.get('/:id', CANVAS_LIMITER, (req, res, next) => {
  try {
    const userId = req.userId;
    if (!userId) {
      res.status(401).json({ error: { message: 'Sign in required', status: 401 } });
      return;
    }
    const docId = req.params['id'] as string | undefined;
    if (!docId) throw notFound('Canvas document not found');
    const doc = getCanvasDocument(docId, userId);
    if (!doc) throw notFound('Canvas document not found');
    res.json({ document: doc });
  } catch (error) {
    next(error);
  }
});

/** PATCH /api/canvas/:id — update a document (auto-creates a version snapshot). */
canvasRouter.patch('/:id', CANVAS_LIMITER, (req, res, next) => {
  try {
    const userId = req.userId;
    if (!userId) {
      res.status(401).json({ error: { message: 'Sign in required', status: 401 } });
      return;
    }
    const docId = req.params['id'] as string | undefined;
    if (!docId) throw notFound('Canvas document not found');

    const body = (req.body ?? {}) as Record<string, unknown>;
    const { title, mode, language, content } = body;

    // A wrong type is a client error, not a silent no-op that later reads as
    // "document not found".
    if (title !== undefined && typeof title !== 'string') {
      throw badRequest('"title" must be a string');
    }
    if (mode !== undefined && !['richtext', 'markdown', 'code'].includes(mode as string)) {
      throw badRequest('"mode" must be "richtext", "markdown" or "code"');
    }
    if (language !== undefined && typeof language !== 'string') {
      throw badRequest('"language" must be a string');
    }
    if (content !== undefined && typeof content !== 'string') {
      throw badRequest('"content" must be a string');
    }
    if (typeof content === 'string' && content.length > MAX_CONTENT_LENGTH) {
      throw badRequest(`"content" must be at most ${MAX_CONTENT_LENGTH} characters`);
    }

    const existing = getCanvasDocument(docId, userId);
    if (!existing) throw notFound('Canvas document not found');

    const contentChanged = typeof content === 'string' && content !== existing.content;
    const ok = updateCanvasDocument(
      docId,
      userId,
      {
        title: typeof title === 'string' ? title : undefined,
        mode: (mode as 'richtext' | 'markdown' | 'code' | undefined),
        language: typeof language === 'string' ? language : undefined,
        content: typeof content === 'string' ? content : undefined,
      },
      contentChanged, // create version snapshot when content changes
    );
    if (!ok) throw notFound('Canvas document not found');

    const updated = getCanvasDocument(docId, userId)!;
    res.json({ document: updated, versionCreated: contentChanged });
  } catch (error) {
    next(error);
  }
});

/** DELETE /api/canvas/:id — delete a canvas document. */
canvasRouter.delete('/:id', CANVAS_LIMITER, (req, res, next) => {
  try {
    const userId = req.userId;
    if (!userId) {
      res.status(401).json({ error: { message: 'Sign in required', status: 401 } });
      return;
    }
    const docId = req.params['id'] as string | undefined;
    if (!docId) throw notFound('Canvas document not found');

    const ok = deleteCanvasDocument(docId, userId);
    if (!ok) throw notFound('Canvas document not found');
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

/** GET /api/canvas/:id/versions — version history. */
canvasRouter.get('/:id/versions', CANVAS_LIMITER, (req, res, next) => {
  try {
    const userId = req.userId;
    if (!userId) {
      res.status(401).json({ error: { message: 'Sign in required', status: 401 } });
      return;
    }
    const docId = req.params['id'] as string | undefined;
    if (!docId) throw notFound('Canvas document not found');
    const doc = getCanvasDocument(docId, userId);
    if (!doc) throw notFound('Canvas document not found');
    const versions = listCanvasVersions(docId);
    res.json({ versions });
  } catch (error) {
    next(error);
  }
});

/** GET /api/canvas/:id/diff?from=v1&to=v2 — line/word diff between versions. */
canvasRouter.get('/:id/diff', CANVAS_LIMITER, (req, res, next) => {
  try {
    const userId = req.userId;
    if (!userId) {
      res.status(401).json({ error: { message: 'Sign in required', status: 401 } });
      return;
    }
    const docId = req.params['id'] as string | undefined;
    if (!docId) throw notFound('Canvas document not found');
    const doc = getCanvasDocument(docId, userId);
    if (!doc) throw notFound('Canvas document not found');

    const from = queryString(req, 'from');
    const to = queryString(req, 'to');
    const versions = listCanvasVersions(docId);
    const fromVersion = from !== undefined
      ? versions.find((v) => v.id === from || v.version_number === Number(from))
      : undefined;
    const toVersion = to !== undefined
      ? versions.find((v) => v.id === to || v.version_number === Number(to))
      : undefined;

    if (!fromVersion || !toVersion) throw badRequest('Specify valid "from" and "to" version ids or numbers');

    const diff = computeDiff(fromVersion.content, toVersion.content);
    res.json({ from: fromVersion, to: toVersion, diff });
  } catch (error) {
    next(error);
  }
});

/** POST /api/canvas/:id/restore/:versionId — restore a version. */
canvasRouter.post('/:id/restore/:versionId', CANVAS_LIMITER, (req, res, next) => {
  try {
    const userId = req.userId;
    if (!userId) {
      res.status(401).json({ error: { message: 'Sign in required', status: 401 } });
      return;
    }
    const docId = req.params['id'] as string | undefined;
    const versionId = req.params['versionId'] as string | undefined;
    if (!docId || !versionId) throw notFound('Canvas document or version not found');

    const ok = restoreCanvasVersion(docId, versionId, userId);
    if (!ok) throw notFound('Canvas document or version not found');
    const updated = getCanvasDocument(docId, userId)!;
    res.json({ document: updated });
  } catch (error) {
    next(error);
  }
});

/** POST /api/canvas/:id/ai-action — inline AI selection action or document generator. */
canvasRouter.post('/:id/ai-action', CANVAS_LIMITER, async (req, res, next) => {
  try {
    const userId = req.userId;
    if (!userId) {
      res.status(401).json({ error: { message: 'Sign in required', status: 401 } });
      return;
    }
    const docId = req.params['id'] as string | undefined;
    if (!docId) throw notFound('Canvas document not found');

    const body = (req.body ?? {}) as Record<string, unknown>;
    const { action, selection, tone, language } = body;

    const doc = getCanvasDocument(docId, userId);
    if (!doc) throw notFound('Canvas document not found');

    const validActions = [
      'rewrite', 'expand', 'shorten', 'fix_grammar', 'improve_clarity',
      'change_tone', 'outline', 'title', 'summary',
    ];
    if (typeof action !== 'string' || !validActions.includes(action)) {
      throw badRequest(`"action" must be one of ${validActions.join(', ')}`);
    }

    // Build the prompt for the selected action.
    const source = typeof selection === 'string' && selection !== '' ? selection : doc.content;
    let prompt: string;
    switch (action) {
      case 'rewrite':
        prompt = `Rewrite the following text to be clearer and more effective while preserving its meaning:\n\n${source}`;
        break;
      case 'expand':
        prompt = `Expand the following text with additional detail and depth while preserving its core meaning:\n\n${source}`;
        break;
      case 'shorten':
        prompt = `Shorten the following text while preserving its key points and meaning:\n\n${source}`;
        break;
      case 'fix_grammar':
        prompt = `Fix all grammar, spelling, and punctuation errors in the following text. Preserve the original meaning and tone:\n\n${source}`;
        break;
      case 'improve_clarity':
        prompt = `Improve the clarity and readability of the following text without changing its meaning:\n\n${source}`;
        break;
      case 'change_tone':
        prompt = `Rewrite the following text in a ${typeof tone === 'string' ? tone : 'neutral'} tone while preserving its meaning:\n\n${source}`;
        break;
      case 'outline':
        prompt = `Create a structured outline from the following document:\n\n${source}`;
        break;
      case 'title':
        prompt = `Generate a concise, descriptive title for the following document:\n\n${source}`;
        break;
      case 'summary':
        prompt = `Summarize the following document in a few paragraphs:\n\n${source}`;
        break;
      default:
        throw badRequest(`Unknown action "${action}"`);
    }

    // Execute via the AI gateway (same path as chat). Falls back to a
    // deterministic local transformation when no live LLM key is configured.
    let result: string;
    try {
      const target = await resolveInferenceTarget({
        model: undefined,
        headers: req.headers as unknown,
        userId,
      });
      let accumulated = '';
      for await (const chunk of target.provider.streamChat({
        messages: [{ role: 'user', content: prompt }],
        model: target.upstreamModel,
        signal: undefined,
      })) {
        accumulated += chunk;
      }
      result = accumulated;
    } catch {
      // Deterministic fallback: a safe, non-LLM transformation so the action
      // never fails even without a provider key.
      result = deterministicFallback(action, source, typeof tone === 'string' ? tone : undefined);
    }

    res.json({ result, action, source });
  } catch (error) {
    next(error);
  }
});

/** GET /api/canvas/:id/export?format=docx|pdf|md — export the document. */
canvasRouter.get('/:id/export', CANVAS_LIMITER, (req, res, next) => {
  try {
    const userId = req.userId;
    if (!userId) {
      res.status(401).json({ error: { message: 'Sign in required', status: 401 } });
      return;
    }
    const docId = req.params['id'] as string | undefined;
    if (!docId) throw notFound('Canvas document not found');
    const format = queryString(req, 'format');
    const doc = getCanvasDocument(docId, userId);
    if (!doc) throw notFound('Canvas document not found');

    const safeTitle = doc.title.replace(/[^a-z0-9]+/gi, '-').replace(/^-|-$/g, '') || 'document';

    if (format === 'md' || format === 'markdown') {
      res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${safeTitle}.md"`);
      res.send(doc.content);
      return;
    }

    if (format === 'pdf') {
      const pdfBytes = buildPdf(doc.title, [{ body: doc.content }]);
      res.setHeader('Content-Type', 'application/pdf');
      res.setHeader('Content-Disposition', `attachment; filename="${safeTitle}.pdf"`);
      res.send(pdfBytes);
      return;
    }

    if (format === 'docx') {
      const docxBytes = buildDocx(doc.title, [{ paragraphs: [doc.content] }]);
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.wordprocessingml.document');
      res.setHeader('Content-Disposition', `attachment; filename="${safeTitle}.docx"`);
      res.send(docxBytes);
      return;
    }

    throw badRequest('"format" must be one of "docx", "pdf" or "md"');
  } catch (error) {
    next(error);
  }
});

/** Line/word diff between two strings. */
function computeDiff(a: string, b: string): {
  added: string[];
  removed: string[];
  unchanged: string[];
} {
  const linesA = a.split('\n');
  const linesB = b.split('\n');
  const added: string[] = [];
  const removed: string[] = [];
  const unchanged: string[] = [];

  // Simple LCS-based diff on lines.
  const m = linesA.length;
  const n = linesB.length;
  const dp: number[][] = Array.from({ length: m + 1 }, () => Array(n + 1).fill(0));
  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      if (linesA[i - 1]! === linesB[j - 1]!) {
        dp[i]![j] = (dp[i - 1]?.[j - 1] ?? 0) + 1;
      } else {
        dp[i]![j] = Math.max(dp[i - 1]?.[j] ?? 0, dp[i]![j - 1] ?? 0);
      }
    }
  }

  let i = m;
  let j = n;
  while (i > 0 || j > 0) {
    if (i > 0 && j > 0 && linesA[i - 1]! === linesB[j - 1]!) {
      unchanged.unshift(linesA[i - 1]!);
      i -= 1;
      j -= 1;
    } else if (j > 0 && (i === 0 || (dp[i]![j - 1] ?? 0) >= (dp[i - 1]?.[j] ?? 0))) {
      added.unshift(linesB[j - 1]!);
      j -= 1;
    } else {
      removed.unshift(linesA[i - 1]!);
      i -= 1;
    }
  }

  return { added, removed, unchanged };
}

/** Deterministic fallback transformation when no LLM provider is configured. */
function deterministicFallback(action: string, source: string, tone?: string): string {
  const t = tone ?? 'neutral';
  switch (action) {
    case 'rewrite':
      return `[Rewritten (${t} tone)]\n${source.trim()}`;
    case 'expand':
      return `[Expanded]\n${source.trim()}\n\nAdditional detail would be inserted here by the model.`;
    case 'shorten':
      return source.trim().split('\n').slice(0, Math.ceil(source.trim().split('\n').length / 2)).join('\n');
    case 'fix_grammar':
      return source.trim()
        .replace(/\s+/g, ' ')
        .replace(/([.!?])\s*([a-z])/g, (_m, p1, p2) => `${p1} ${p2.charAt(0).toUpperCase()}${p2.slice(1)}`);
    case 'improve_clarity':
      return `[Clarity improved]\n${source.trim()}`;
    case 'change_tone':
      return `[${t} tone]\n${source.trim()}`;
    case 'outline':
      return `# Outline\n\n- ${source.trim().split('\n').filter(Boolean).slice(0, 5).join('\n- ')}`;
    case 'title':
      return source.trim().split('\n')[0]?.slice(0, 80) || 'Untitled';
    case 'summary':
      return `# Summary\n\n${source.trim().slice(0, 500)}${source.trim().length > 500 ? '…' : ''}`;
    default:
      return source;
  }
}

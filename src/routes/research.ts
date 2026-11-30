/**
 * Deep research endpoints.
 *
 *   POST   /api/research               start a run (SSE progress, then done)
 *   GET    /api/research               saved history for this owner
 *   GET    /api/research/:id           one session with its steps
 *   POST   /api/research/:id/resume    continue a stopped run (SSE)
 *   POST   /api/research/:id/cancel    mark a session cancelled
 *   DELETE /api/research/:id           delete a session
 *   GET    /api/research/:id/export    markdown / pdf / docx report
 *
 * Progress is persisted per phase, so a cancelled or interrupted run is listed
 * with its partial findings and can be resumed with the same plan.
 */

import { Router } from 'express';
import type { Request, Response } from 'express';
import { config } from '../config.ts';
import {
  addResearchStep,
  createResearchSession,
  deleteResearchSession,
  getResearchSession,
  listResearchSessions,
  listResearchSteps,
  updateResearchSession,
  type ResearchSessionRow,
} from '../db/repositories/research.ts';
import { badRequest, HttpError, notFound } from '../middleware/errors.ts';
import { rateLimit } from '../middleware/rate-limit.ts';
import { isDemoProvider } from '../providers/index.ts';
import { resolveInferenceTarget } from '../services/gateway.ts';
import { runResearch, type ResearchEvent, type ResearchOutcome } from '../services/research/engine.ts';
import { planResearch, type CompleteFn, type ResearchPlan } from '../services/research/planner.ts';
import { exportResearchReport, isReportFormat } from '../services/research/report.ts';

export const researchRouter = Router();

const MAX_QUESTION_LENGTH = 1000;

const researchLimiter = rateLimit({
  windowMs: 60_000,
  max: 6,
  key: (req) => `research:${req.ownerId}`,
  message: 'Too many research runs. Please wait a minute.',
  code: 'rate_limited',
});

function bodyOf(req: Request): Record<string, unknown> {
  const body = req.body;
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return {};
  return body as Record<string, unknown>;
}

function paramOf(req: Request, name: string): string {
  const value = req.params[name];
  if (value === undefined || value === '') throw notFound('Not found');
  return value;
}

function parseJson<T>(raw: string | null, fallback: T): T {
  if (raw === null) return fallback;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return fallback;
  }
}

function publicSession(row: ResearchSessionRow): Record<string, unknown> {
  return {
    id: row.id,
    question: row.question,
    status: row.status,
    progress: row.progress,
    plan: parseJson<ResearchPlan | null>(row.plan_json, null),
    citations: parseJson<unknown[]>(row.citations_json, []),
    source_count: parseJson<unknown[]>(row.sources_json, []).length,
    report_available: row.report_markdown !== null && row.report_markdown !== '',
    error: row.error,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

/**
 * A completion function backed by the configured model.
 *
 * A demo deployment (the mock provider) returns canned text that is not a
 * report, so it is deliberately NOT used here: the deterministic composer
 * produces something more useful and costs nothing.
 */
function completionFor(req: Request): CompleteFn | undefined {
  if (isDemoProvider()) return undefined;

  let target;
  try {
    target = resolveInferenceTarget({ model: undefined, headers: req.headers, userId: req.userId });
  } catch {
    return undefined;
  }

  return async (prompt: string): Promise<string> => {
    let answer = '';
    for await (const chunk of target.provider.streamChat({
      messages: [{ role: 'user', content: prompt }],
      model: target.upstreamModel,
    })) {
      answer += chunk;
    }
    return answer;
  };
}

interface StreamContext {
  req: Request;
  res: Response;
  sessionId: string;
  ownerId: string;
  question: string;
  plan?: ResearchPlan;
}

/** Runs one session, streaming progress and persisting each checkpoint. */
async function streamSession(context: StreamContext): Promise<void> {
  const { req, res, sessionId, ownerId, question } = context;

  const abort = new AbortController();
  res.on('close', () => abort.abort());

  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });

  const send = (event: string, data: unknown): void => {
    res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
  };

  send('open', { sessionId, question });

  const onEvent = (event: ResearchEvent): void => {
    addResearchStep({
      sessionId,
      phase: event.type,
      title: event.message,
      detail: { ...(event.data ?? {}), ...(event.subtopic !== undefined ? { subtopic: event.subtopic } : {}) },
    });
    if (event.type === 'planning' && event.data !== undefined && 'plan' in event.data) {
      updateResearchSession(sessionId, ownerId, { plan_json: JSON.stringify(event.data['plan']), progress: event.percent });
    } else {
      updateResearchSession(sessionId, ownerId, { progress: event.percent });
    }
    send('progress', event);
  };

  const complete = completionFor(req);

  let outcome: ResearchOutcome;
  try {
    outcome = await runResearch({
      question,
      ...(context.plan !== undefined ? { plan: context.plan } : {}),
      onEvent,
      signal: abort.signal,
      deps: {
        maxSubtopics: config.search.researchMaxSubtopics,
        pagesPerSubtopic: config.search.researchPagesPerSubtopic,
        ...(completionFor(req) !== undefined ? { complete: completionFor(req) as CompleteFn } : {}),
      },
    });
  } catch (error) {
    const message = error instanceof Error && error.message !== '' ? error.message : 'Research failed.';
    updateResearchSession(sessionId, ownerId, { status: 'failed', error: message });
    send('failed', { sessionId, message });
    res.end();
    return;
  }

  updateResearchSession(sessionId, ownerId, {
    status: outcome.status,
    plan_json: JSON.stringify(outcome.plan),
    report_markdown: outcome.report === '' ? null : outcome.report,
    citations_json: JSON.stringify(outcome.citations),
    sources_json: JSON.stringify(outcome.sources),
    progress: outcome.status === 'completed' ? 100 : 0,
    error: outcome.error ?? null,
  });

  send('done', {
    sessionId,
    status: outcome.status,
    report: outcome.report,
    citations: outcome.citations,
    sources: outcome.sources.map((source) => ({
      n: source.n,
      title: source.title,
      url: source.url,
      domain: source.domain,
      corroborated: source.corroborated,
    })),
    plan: outcome.plan,
  });

  res.end();
}

researchRouter.post('/', researchLimiter, async (req, res, next) => {
  try {
    const questionRaw = bodyOf(req)['question'];
    if (typeof questionRaw !== 'string' || questionRaw.trim() === '') {
      throw badRequest('"question" is required');
    }
    const question = questionRaw.trim();
    if (question.length > MAX_QUESTION_LENGTH) {
      throw badRequest(`"question" must be at most ${MAX_QUESTION_LENGTH} characters`);
    }

    const session = createResearchSession({
      ownerId: req.ownerId,
      ...(req.userId !== undefined ? { userId: req.userId } : {}),
      question,
    });

    // The plan is produced inside the streamed run so the first progress frame
    // arrives immediately; a plan request that fails still falls back.
    await streamSession({ req, res, sessionId: session.id, ownerId: req.ownerId, question });
  } catch (error) {
    next(error);
  }
});

researchRouter.get('/', (req, res, next) => {
  try {
    const sessions = listResearchSessions(req.ownerId);
    res.json({ research: sessions.map(publicSession) });
  } catch (error) {
    next(error);
  }
});

researchRouter.get('/:id', (req, res, next) => {
  try {
    const session = getResearchSession(paramOf(req, 'id'), req.ownerId);
    if (!session) throw notFound('Research not found');

    res.json({
      research: publicSession(session),
      steps: listResearchSteps(session.id).map((step) => ({
        index: step.step_index,
        phase: step.phase,
        title: step.title,
        detail: parseJson<Record<string, unknown>>(step.detail_json, {}),
        created_at: step.created_at,
      })),
      report: session.report_markdown,
    });
  } catch (error) {
    next(error);
  }
});

researchRouter.post('/:id/resume', researchLimiter, async (req, res, next) => {
  try {
    const session = getResearchSession(paramOf(req, 'id'), req.ownerId);
    if (!session) throw notFound('Research not found');
    if (session.status === 'completed') throw badRequest('That research already finished.');

    const storedPlan = parseJson<ResearchPlan | null>(session.plan_json, null);
    let plan =
      storedPlan !== null && Array.isArray(storedPlan.subtopics) && storedPlan.subtopics.length > 0
        ? storedPlan
        : await planResearch({
            question: session.question,
            ...(completionFor(req) !== undefined ? { complete: completionFor(req) as CompleteFn } : {}),
          });

    // Checkpointed resume: a subtopic that already emitted its `verifying` step
    // has its sources and cross-checks on disk, so only the unfinished ones are
    // planned again. This is what makes resume cheap instead of a full rerun.
    const completed = new Set<string>();
    for (const step of listResearchSteps(session.id)) {
      if (step.phase !== 'verifying') continue;
      const detail = parseJson<Record<string, unknown>>(step.detail_json, {});
      const subtopic = detail['subtopic'];
      if (typeof subtopic !== 'object' || subtopic === null) continue;
      const record = subtopic as { id?: unknown; title?: unknown };
      if (typeof record.id === 'string') completed.add(record.id);
      if (typeof record.title === 'string') completed.add(record.title);
    }

    const remaining = plan.subtopics.filter(
      (subtopic) => !completed.has(subtopic.id) && !completed.has(subtopic.title),
    );
    if (completed.size > 0) {
      if (remaining.length === 0) {
        throw new HttpError(409, 'Every subtopic already completed. Start a new research run instead.', {
          code: 'research_already_complete',
        });
      }
      plan = { ...plan, subtopics: remaining };
      res.setHeader('X-Research-Completed-Subtopics', String(plan.subtopics.length === 0 ? 0 : completed.size));
      res.setHeader('X-Research-Remaining-Subtopics', String(remaining.length));
    }

    updateResearchSession(session.id, req.ownerId, { status: 'running', error: null });

    await streamSession({
      req,
      res,
      sessionId: session.id,
      ownerId: req.ownerId,
      question: session.question,
      plan,
    });
  } catch (error) {
    next(error);
  }
});

researchRouter.post('/:id/cancel', (req, res, next) => {
  try {
    const session = getResearchSession(paramOf(req, 'id'), req.ownerId);
    if (!session) throw notFound('Research not found');
    if (session.status === 'completed') throw badRequest('That research already finished.');

    updateResearchSession(session.id, req.ownerId, { status: 'cancelled' });
    const updated = getResearchSession(session.id, req.ownerId);
    res.json({ research: updated === undefined ? null : publicSession(updated) });
  } catch (error) {
    next(error);
  }
});

researchRouter.delete('/:id', (req, res, next) => {
  try {
    if (!deleteResearchSession(paramOf(req, 'id'), req.ownerId)) throw notFound('Research not found');
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

researchRouter.get('/:id/export', (req, res, next) => {
  try {
    const session = getResearchSession(paramOf(req, 'id'), req.ownerId);
    if (!session) throw notFound('Research not found');
    if (session.report_markdown === null || session.report_markdown === '') {
      throw new HttpError(409, 'This research has no report yet.', { code: 'report_unavailable' });
    }

    const formatRaw = typeof req.query['format'] === 'string' ? req.query['format'] : 'markdown';
    if (!isReportFormat(formatRaw)) throw badRequest('"format" must be markdown, pdf or docx');

    const exported = exportResearchReport(formatRaw, {
      title: session.question.slice(0, 120),
      markdown: session.report_markdown,
      question: session.question,
      createdAt: session.created_at,
    });

    const safe = session.question.replace(/[^a-z0-9-_]+/gi, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'research';
    res.setHeader('Content-Type', exported.contentType);
    res.setHeader('Content-Disposition', `attachment; filename="${safe}.${exported.extension}"`);
    res.setHeader('Cache-Control', 'private, no-store');
    res.status(200).send(exported.body);
  } catch (error) {
    next(error);
  }
});

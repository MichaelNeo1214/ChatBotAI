/**
 * Multi-step AI agent endpoints (Sections 9.4 and 23.3).
 *
 *   POST /api/agents/run               start a run, streamed as SSE
 *   GET  /api/agents/runs              the caller's recent runs
 *   GET  /api/agents/runs/:runId       status, plan, steps and execution log
 *   GET  /api/agents/runs/:runId/steps tool execution history for one run
 *   POST /api/agents/runs/:runId/approve   human approval checkpoint
 *   POST /api/agents/runs/:runId/cancel    stop a run
 *
 * A run is always the caller's own: an unknown or foreign id answers 404, and
 * the approval route can only resume a run that is actually waiting.
 */

import { Router } from 'express';
import type { Request } from 'express';
import {
  agentRunDetail,
  cancelAgentRun,
  resumeAgentRun,
  startAgentRun,
} from '../services/agents/engine.ts';
import { getAgentRun, listAgentRuns, listAgentSteps } from '../db/repositories/agents.ts';
import { getAssistantForUser } from '../db/repositories/assistants.ts';
import { getConversation } from '../db/repositories/conversations.ts';
import { HttpError, badRequest, notFound } from '../middleware/errors.ts';
import { rateLimit } from '../middleware/rate-limit.ts';
import { recordActivity } from '../services/activity.ts';

export const agentsRouter = Router();

const LIMITER = rateLimit({
  windowMs: 60_000,
  max: 40,
  code: 'rate_limited',
  message: 'Too many agent runs. Please wait a moment.',
});

const MAX_GOAL_LENGTH = 8000;

function requireUser(req: Request): string {
  const userId = req.userId;
  if (!userId) throw new HttpError(401, 'Sign in required', { code: 'auth_required' });
  return userId;
}

function bodyOf(req: Request): Record<string, unknown> {
  const body = req.body;
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return {};
  return body as Record<string, unknown>;
}

function optionalString(body: Record<string, unknown>, key: string, max: number): string | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw badRequest(`"${key}" must be a string when provided`);
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  if (trimmed.length > max) throw badRequest(`"${key}" must be at most ${max} characters`);
  return trimmed;
}

function optionalNumber(body: Record<string, unknown>, key: string): number | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw badRequest(`"${key}" must be a number when provided`);
  }
  return value;
}

agentsRouter.post('/run', LIMITER, async (req, res, next) => {
  let started = false;
  try {
    const userId = requireUser(req);
    const body = bodyOf(req);
    const goal = optionalString(body, 'goal', MAX_GOAL_LENGTH);
    if (goal === undefined) throw badRequest('"goal" is required');

    const toolsValue = body['tools'];
    if (toolsValue !== undefined && !Array.isArray(toolsValue)) {
      throw badRequest('"tools" must be an array of tool keys');
    }
    const tools = Array.isArray(toolsValue)
      ? toolsValue.filter((entry): entry is string => typeof entry === 'string')
      : [];

    const assistantId = optionalString(body, 'assistantId', 64);
    if (assistantId !== undefined && !getAssistantForUser(assistantId, userId)) {
      throw notFound('Assistant not found');
    }
    const conversationId = optionalString(body, 'conversationId', 64);
    if (conversationId !== undefined && !getConversation(conversationId, userId)) {
      throw notFound('Conversation not found');
    }

    const maxSteps = optionalNumber(body, 'maxSteps');
    const maxTokens = optionalNumber(body, 'maxTokens');

    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache, no-transform',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });

    const send = (event: string, data: unknown): void => {
      if (res.writableEnded) return;
      res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    started = true;
    const abort = new AbortController();
    res.on('close', () => abort.abort());

    let runId: string | undefined;
    for await (const entry of startAgentRun({
      userId,
      goal,
      tools,
      ...(assistantId !== undefined ? { assistantId } : {}),
      ...(conversationId !== undefined ? { conversationId } : {}),
      ...(maxSteps !== undefined ? { maxSteps } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      ...(body['autoApprove'] === true ? { autoApprove: true } : {}),
    })) {
      if (entry.event === 'plan') runId = String(entry.data['runId'] ?? '');
      if (abort.signal.aborted && runId !== undefined) {
        cancelAgentRun(runId, userId);
        break;
      }
      send(entry.event, entry.data);
    }

    if (runId !== undefined) {
      const detail = agentRunDetail(runId, userId);
      if (detail !== undefined) {
        recordActivity({
          userId,
          type: 'agent_run',
          title: `Agent run: ${goal.slice(0, 80)}`,
          status:
            detail.run.status === 'completed'
              ? 'completed'
              : detail.run.status === 'failed'
                ? 'failed'
                : 'processing',
          entityType: 'agent_run',
          entityId: runId,
          ...(conversationId !== undefined ? { conversationId } : {}),
          actionUrl: '/assistants',
          metadata: { status: detail.run.status, steps: detail.steps.length },
        });
      }
    }

    if (!res.writableEnded) res.end();
  } catch (error) {
    if (started) {
      if (!res.writableEnded) res.end();
      return;
    }
    next(error);
  }
});

agentsRouter.get('/runs', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const runs = listAgentRuns(userId, 30).map((run) => ({
      ...run,
      plan: (() => {
        try {
          return JSON.parse(run.plan) as unknown;
        } catch {
          return [];
        }
      })(),
      memory: (() => {
        try {
          return JSON.parse(run.memory) as unknown;
        } catch {
          return [];
        }
      })(),
    }));
    res.json({ runs, total: runs.length });
  } catch (error) {
    next(error);
  }
});

agentsRouter.get('/runs/:runId', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const detail = agentRunDetail(req.params['runId'] as string, userId);
    if (!detail) throw notFound('Agent run not found');
    res.json(detail);
  } catch (error) {
    next(error);
  }
});

agentsRouter.get('/runs/:runId/steps', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const runId = req.params['runId'] as string;
    if (!getAgentRun(runId, userId)) throw notFound('Agent run not found');
    const steps = listAgentSteps(runId).map((step) => ({
      ...step,
      input: (() => {
        try {
          return JSON.parse(step.input) as unknown;
        } catch {
          return {};
        }
      })(),
      output: (() => {
        try {
          return JSON.parse(step.output) as unknown;
        } catch {
          return {};
        }
      })(),
    }));
    res.json({ steps, total: steps.length });
  } catch (error) {
    next(error);
  }
});

agentsRouter.post('/runs/:runId/approve', LIMITER, async (req, res, next) => {
  try {
    const userId = requireUser(req);
    const runId = req.params['runId'] as string;
    const body = bodyOf(req);

    const decision = body['decision'];
    if (decision !== 'approve' && decision !== 'reject') {
      throw badRequest('"decision" must be "approve" or "reject"');
    }
    const stepId = optionalString(body, 'stepId', 64);
    const feedback = optionalString(body, 'feedback', 1000);

    const result = await resumeAgentRun({
      runId,
      userId,
      decision,
      ...(stepId !== undefined ? { stepId } : {}),
      ...(feedback !== undefined ? { feedback } : {}),
      ...(body['autoApprove'] === true ? { autoApprove: true } : {}),
    });
    if (!result.ok) {
      if (result.error === 'Agent run not found') throw notFound(result.error);
      throw badRequest(result.error);
    }

    recordActivity({
      userId,
      type: 'agent_approval',
      title: decision === 'approve' ? 'Approved an agent step' : 'Rejected an agent step',
      status: decision === 'approve' ? 'completed' : 'failed',
      entityType: 'agent_run',
      entityId: runId,
      actionUrl: '/assistants',
      metadata: { decision, stepId: stepId ?? null },
    });

    res.json({ run: result.run, steps: result.steps, events: result.executed });
  } catch (error) {
    next(error);
  }
});

agentsRouter.post('/runs/:runId/cancel', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const runId = req.params['runId'] as string;
    if (!cancelAgentRun(runId, userId)) {
      const run = getAgentRun(runId, userId);
      if (!run) throw notFound('Agent run not found');
      res.json({ run, cancelled: false });
      return;
    }
    res.json({ run: getAgentRun(runId, userId), cancelled: true });
  } catch (error) {
    next(error);
  }
});


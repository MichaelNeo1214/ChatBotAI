/**
 * Advanced chat tools (Sections 14.1 and 14.2).
 *
 *   GET  /api/tools                  registry with live availability
 *   GET  /api/tools/history          the caller's tool execution history
 *   POST /api/tools/:key/execute     run a server-side tool
 *   POST /api/tools/history/:id/retry  re-run a failed invocation
 *
 * Availability is decided by the registry (feature flags, model capability and
 * assistant switches), not by the client. A tool the registry refuses is a 409
 * with the reason, so the palette can explain itself instead of hiding.
 */

import { Router } from 'express';
import type { Request } from 'express';
import {
  getToolInvocation,
  listToolInvocations,
  pruneToolInvocations,
  recordToolInvocation,
} from '../db/repositories/sandbox.ts';
import { getAssistantForUser, enabledToolKeys } from '../db/repositories/assistants.ts';
import { getConversation } from '../db/repositories/conversations.ts';
import { executeTool } from '../services/tools/execute.ts';
import {
  filterAllowedTools,
  getToolDefinition,
  isToolKey,
  publicToolList,
  toolAvailability,
} from '../services/tools/registry.ts';
import { HttpError, badRequest, notFound } from '../middleware/errors.ts';
import { rateLimit } from '../middleware/rate-limit.ts';
import { recordActivity } from '../services/activity.ts';

export const toolsRouter = Router();

const LIMITER = rateLimit({
  windowMs: 60_000,
  max: 60,
  code: 'rate_limited',
  message: 'Too many tool requests. Please wait a moment.',
});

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

function capabilitiesOf(req: Request): string[] | undefined {
  const header = req.headers['x-model-capabilities'];
  if (typeof header !== 'string' || header.trim() === '') return undefined;
  return header.split(',').map((entry) => entry.trim()).filter(Boolean);
}

function parseJson(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return {};
  }
}

// Deliberately unauthenticated. The catalogue is deployment metadata — a tool's
// key, name, category and whether the registry will run it — with nothing
// owner-scoped in it, and the palette fetches it during boot. Requiring a
// session made the first paint of a signed-out visit log a red 401 for data
// the browser was going to render anyway. Execution (`/:key/execute`), history
// and assistant bindings still require a user.
toolsRouter.get('/', LIMITER, (req, res, next) => {
  try {
    const tools = publicToolList({ ...(capabilitiesOf(req) !== undefined ? { capabilities: capabilitiesOf(req) } : {}) });
    const categories = [...new Set(tools.map((tool) => tool.category))];
    res.json({ tools, total: tools.length, categories });
  } catch (error) {
    next(error);
  }
});

toolsRouter.get('/history', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    pruneToolInvocations(userId);
    const invocations = listToolInvocations(userId, 40).map((invocation) => ({
      ...invocation,
      input: parseJson(invocation.input),
      output: parseJson(invocation.output),
    }));
    res.json({ invocations, total: invocations.length });
  } catch (error) {
    next(error);
  }
});

toolsRouter.post('/:key/execute', LIMITER, async (req, res, next) => {
  try {
    const userId = requireUser(req);
    const key = req.params['key'] as string;
    if (!isToolKey(key)) throw notFound(`Unknown tool "${key}"`);

    const definition = getToolDefinition(key)!;
    const availability = toolAvailability(definition, {
      ...(capabilitiesOf(req) !== undefined ? { capabilities: capabilitiesOf(req) } : {}),
    });
    if (!availability.available) {
      throw new HttpError(409, `The ${definition.name} tool is not available.`, {
        code: availability.reason ?? 'tool_unavailable',
      });
    }

    const body = bodyOf(req);
    const input = (
      typeof body['input'] === 'object' && body['input'] !== null
        ? body['input']
        : body
    ) as Record<string, unknown>;

    const assistantId = typeof body['assistantId'] === 'string' ? body['assistantId'] : undefined;
    if (assistantId !== undefined) {
      const assistant = getAssistantForUser(assistantId, userId);
      if (!assistant) throw notFound('Assistant not found');
      const enabled = enabledToolKeys(assistant.id);
      if (enabled !== undefined && !enabled.includes(key)) {
        throw new HttpError(403, `This assistant does not allow the ${definition.name} tool.`, {
          code: 'tool_not_allowed',
        });
      }
    }

    const conversationId = typeof body['conversationId'] === 'string' ? body['conversationId'] : undefined;
    if (conversationId !== undefined && !getConversation(conversationId, userId)) {
      throw notFound('Conversation not found');
    }

    const timeout = body['timeoutMs'];
    const execution = await executeTool(key, input, {
      userId,
      ...(typeof timeout === 'number' && Number.isFinite(timeout) ? { timeoutMs: timeout } : {}),
    });

    // A client-mode tool has its own route; recording its refusal would only
    // fill the history with calls that were never going to run.
    let invocationId: string | null = null;
    if (!(definition.mode === 'client')) {
      const invocation = recordToolInvocation({
        userId,
        toolKey: key,
        status: execution.ok ? 'ok' : 'error',
        input,
        output: execution.result,
        ...(execution.error !== undefined ? { error: execution.error } : {}),
        durationMs: execution.durationMs,
        ...(conversationId !== undefined ? { conversationId } : {}),
      });
      invocationId = invocation.id;
    }

    res.status(execution.ok ? 200 : 422).json({
      ok: execution.ok,
      tool: key,
      ...(execution.error !== undefined ? { error: { message: execution.error } } : {}),
      result: execution.result,
      ...(execution.artifact !== undefined
        ? {
            artifact: {
              filename: execution.artifact.filename,
              mimeType: execution.artifact.mimeType,
              sizeBytes: execution.artifact.data.length,
              base64: execution.artifact.data.toString('base64'),
            },
          }
        : {}),
      durationMs: execution.durationMs,
      invocationId,
      ...(definition.mode === 'client' && definition.endpoint !== undefined
        ? { endpoint: definition.endpoint }
        : {}),
    });

    if (execution.ok) {
      recordActivity({
        userId,
        type: 'agent_run',
        title: `Ran ${definition.name}`,
        entityType: 'tool',
        entityId: key,
        actionUrl: '/assistants',
        metadata: { tool: key, durationMs: execution.durationMs },
      });
    }
  } catch (error) {
    next(error);
  }
});

toolsRouter.post('/history/:id/retry', LIMITER, async (req, res, next) => {
  try {
    const userId = requireUser(req);
    const invocation = getToolInvocation(req.params['id'] as string, userId);
    if (!invocation) throw notFound('Tool invocation not found');

    const definition = getToolDefinition(invocation.tool_key);
    if (definition === undefined) throw notFound('The tool no longer exists');
    const availability = toolAvailability(definition);
    if (!availability.available) {
      throw new HttpError(409, `The ${definition.name} tool is not available.`, {
        code: availability.reason ?? 'tool_unavailable',
      });
    }

    const input = parseJson(invocation.input);
    const execution = await executeTool(invocation.tool_key, input, { userId });
    const retried = recordToolInvocation({
      userId,
      toolKey: invocation.tool_key,
      status: execution.ok ? 'ok' : 'error',
      input,
      output: execution.result,
      ...(execution.error !== undefined ? { error: execution.error } : {}),
      durationMs: execution.durationMs,
    });

    res.status(execution.ok ? 200 : 422).json({
      ok: execution.ok,
      tool: invocation.tool_key,
      ...(execution.error !== undefined ? { error: { message: execution.error } } : {}),
      result: execution.result,
      ...(execution.artifact !== undefined
        ? {
            artifact: {
              filename: execution.artifact.filename,
              mimeType: execution.artifact.mimeType,
              sizeBytes: execution.artifact.data.length,
              base64: execution.artifact.data.toString('base64'),
            },
          }
        : {}),
      durationMs: execution.durationMs,
      invocationId: retried.id,
      retriedFrom: invocation.id,
    });
  } catch (error) {
    next(error);
  }
});

/** Exposed for the palette's "what can this assistant use?" hint. */
toolsRouter.get('/assistant/:assistantId', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const assistant = getAssistantForUser(req.params['assistantId'] as string, userId);
    if (!assistant) throw notFound('Assistant not found');
    const enabled = enabledToolKeys(assistant.id);
    const requested = enabled ?? publicToolList().filter((tool) => tool.available).map((tool) => tool.key);
    const { allowed, refused } = filterAllowedTools(requested);
    res.json({ allowed, refused });
  } catch (error) {
    next(error);
  }
});

/** Validates the palette's tool keys before a composer sends them. */
export function validateToolKeys(keys: unknown): string[] {
  if (!Array.isArray(keys)) return [];
  const result: string[] = [];
  for (const key of keys) {
    if (typeof key === 'string' && isToolKey(key) && !result.includes(key)) result.push(key);
  }
  return result;
}

export { badRequest };

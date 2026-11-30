/**
 * Custom AI assistants (Sections 9.1–9.3).
 *
 *   GET    /api/assistants                    library (mine / featured / recent / all)
 *   POST   /api/assistants                    create
 *   GET    /api/assistants/:id                detail with ratings and tool switches
 *   PATCH  /api/assistants/:id                edit (creator only)
 *   DELETE /api/assistants/:id                delete (creator only)
 *   POST   /api/assistants/:id/duplicate      copy into a private assistant
 *   GET    /api/assistants/:id/preview        resolved prompt, greeting and starters
 *   POST   /api/assistants/:id/rate           rate 1–5 with optional feedback
 *   POST   /api/assistants/:id/favorite       star / unstar
 *   POST   /api/assistants/:id/chat           start a conversation governed by it
 *
 * Every read is scoped: a private assistant belonging to someone else answers
 * 404, and only the creator may change anything.
 */

import { Router } from 'express';
import type { Request } from 'express';
import {
  ASSISTANT_CATEGORIES,
  ASSISTANT_VISIBILITIES,
  canEditAssistant,
  createAssistant,
  deleteAssistant,
  duplicateAssistant,
  ensureBuiltInAssistants,
  getAssistantForUser,
  getAssistantRaw,
  isAssistantFavorite,
  knowledgeBaseFiles,
  listAssistantLibrary,
  listAssistantRatings,
  listAssistantTools,
  ownedKnowledgeBaseIds,
  parseJsonArray,
  parseJsonObject,
  rateAssistant,
  setAssistantFavorite,
  setAssistantTools,
  updateAssistant,
  type AssistantCategory,
  type AssistantRow,
  type AssistantVisibility,
} from '../db/repositories/assistants.ts';
import { createConversation, getConversation } from '../db/repositories/conversations.ts';
import { HttpError, badRequest, notFound } from '../middleware/errors.ts';
import { rateLimit } from '../middleware/rate-limit.ts';
import { resolveAssistantContext } from '../services/assistants/prompt.ts';
import {
  installAssistant,
  installTemplate,
  searchMarketplace,
} from '../services/assistants/marketplace.ts';
import { TOOL_REGISTRY, isToolKey, toolAvailability } from '../services/tools/registry.ts';
import { recordActivity } from '../services/activity.ts';

export const assistantsRouter = Router();

const LIMITER = rateLimit({
  windowMs: 60_000,
  max: 120,
  code: 'rate_limited',
  message: 'Too many assistant requests. Please wait a moment.',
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

function optionalString(
  body: Record<string, unknown>,
  key: string,
  max = 500,
): string | undefined {
  const value = body[key];
  if (value === undefined || value === null) return undefined;
  if (typeof value !== 'string') throw badRequest(`"${key}" must be a string when provided`);
  const trimmed = value.trim();
  if (trimmed === '') return undefined;
  if (trimmed.length > max) throw badRequest(`"${key}" must be at most ${max} characters`);
  return trimmed;
}

function parseCategory(value: unknown): AssistantCategory {
  if (value === undefined || value === null || value === '') return 'general';
  if (typeof value !== 'string' || !(ASSISTANT_CATEGORIES as readonly string[]).includes(value)) {
    throw badRequest(`"category" must be one of ${ASSISTANT_CATEGORIES.join(', ')}`);
  }
  return value as AssistantCategory;
}

function parseVisibility(value: unknown): AssistantVisibility {
  if (value === undefined || value === null || value === '') return 'private';
  if (
    typeof value !== 'string' ||
    !(ASSISTANT_VISIBILITIES as readonly string[]).includes(value)
  ) {
    throw badRequest(`"visibility" must be one of ${ASSISTANT_VISIBILITIES.join(', ')}`);
  }
  if (value === 'featured') {
    throw badRequest('"featured" is reserved for the built-in assistant library.');
  }
  return value as AssistantVisibility;
}

function parseStarters(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw badRequest('"conversationStarters" must be an array of strings');
  return value
    .filter((entry): entry is string => typeof entry === 'string')
    .map((entry) => entry.trim())
    .filter((entry) => entry !== '')
    .slice(0, 8)
    .map((entry) => entry.slice(0, 200));
}

function parseTools(value: unknown): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw badRequest('"tools" must be an array of tool keys');
  const keys: string[] = [];
  for (const entry of value) {
    if (typeof entry !== 'string' || !isToolKey(entry)) {
      throw badRequest(`"tools" contains an unknown tool key: ${String(entry)}`);
    }
    if (!keys.includes(entry)) keys.push(entry);
  }
  return keys.slice(0, TOOL_REGISTRY.length);
}

/** Merges knowledge-base ids into the stored behaviour config after an ownership check. */
function knowledgeIdsFrom(body: Record<string, unknown>, userId: string): string[] | null {
  const value = body['knowledgeBaseIds'];
  if (value === undefined) return null;
  if (!Array.isArray(value)) throw badRequest('"knowledgeBaseIds" must be an array of ids');
  const ids = value.filter((entry): entry is string => typeof entry === 'string');
  return ownedKnowledgeBaseIds(userId, ids).slice(0, 20);
}

function publicAssistant(row: AssistantRow, userId: string) {
  const saved = new Set(listAssistantTools(row.id).map((tool) => tool.tool_key));
  const behaviour = parseJsonObject(row.behavior_config);
  const knowledgeBaseIds = Array.isArray(behaviour['knowledgeBaseIds'])
    ? (behaviour['knowledgeBaseIds'] as unknown[]).filter(
        (entry): entry is string => typeof entry === 'string',
      )
    : [];

  return {
    ...row,
    behavior_config: behaviour,
    conversation_starters: parseJsonArray(row.conversation_starters).filter(
      (entry): entry is string => typeof entry === 'string',
    ),
    is_builtin: row.is_builtin === 1,
    is_archived: row.is_archived === 1,
    is_favorite: isAssistantFavorite(row.id, userId),
    can_edit: canEditAssistant(row, userId),
    knowledgeBaseIds,
    knowledgeFiles: knowledgeBaseFiles(ownedKnowledgeBaseIds(userId, knowledgeBaseIds)).map(
      (file) => file.original_filename,
    ),
    tools: TOOL_REGISTRY.map((tool) => {
      const availability = toolAvailability(tool);
      return {
        key: tool.key,
        name: tool.name,
        category: tool.category,
        requiresApproval: tool.requiresApproval,
        enabled: saved.has(tool.key),
        available: availability.available,
        ...(availability.reason !== undefined ? { reason: availability.reason } : {}),
      };
    }),
  };
}

assistantsRouter.get('/', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    // The six archetypes are seeded per account on first access, so a fresh
    // library is never empty and Featured always has something to show.
    ensureBuiltInAssistants(userId);

    const viewParam = typeof req.query['view'] === 'string' ? req.query['view'] : 'all';
    const view = (['mine', 'featured', 'recent', 'all'] as const).includes(
      viewParam as 'mine' | 'featured' | 'recent' | 'all',
    )
      ? (viewParam as 'mine' | 'featured' | 'recent' | 'all')
      : 'all';
    const categoryParam = typeof req.query['category'] === 'string' ? req.query['category'] : 'all';
    const category = (ASSISTANT_CATEGORIES as readonly string[]).includes(categoryParam)
      ? (categoryParam as AssistantCategory)
      : 'all';
    const search = typeof req.query['q'] === 'string' ? req.query['q'] : undefined;
    const favoritesOnly = req.query['favorites'] === '1';

    const rows = listAssistantLibrary({
      userId,
      view,
      category,
      ...(search !== undefined ? { search } : {}),
      favoritesOnly,
    });

    const assistants = rows.map((row) => ({
      ...publicAssistant(row, userId),
      last_used_at: row.last_used_at ?? null,
      my_rating: row.my_rating ?? null,
      conversation_count: Number(row.conversation_count ?? 0),
      tool_count: Number(row.tool_count ?? 0),
    }));

    res.json({ assistants, total: assistants.length, view, category });
  } catch (error) {
    next(error);
  }
});

assistantsRouter.post('/', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const body = bodyOf(req);
    const name = optionalString(body, 'name', 120);
    if (name === undefined) throw badRequest('"name" is required');

    const behaviour = body['behaviorConfig'];
    if (behaviour !== undefined && (typeof behaviour !== 'object' || behaviour === null || Array.isArray(behaviour))) {
      throw badRequest('"behaviorConfig" must be an object');
    }

    const assistant = createAssistant(userId, {
      name,
      description: optionalString(body, 'description', 2000) ?? null,
      avatarUrl: optionalString(body, 'avatarUrl', 2000) ?? null,
      systemInstruction: optionalString(body, 'systemInstruction', 8000) ?? null,
      behaviorConfig: { ...(behaviour as Record<string, unknown> | undefined) },
      responseStyle: optionalString(body, 'responseStyle', 40) ?? 'balanced',
      preferredModelId: optionalString(body, 'preferredModelId', 120) ?? null,
      greetingMessage: optionalString(body, 'greetingMessage', 1000) ?? null,
      conversationStarters: parseStarters(body['conversationStarters']) ?? [],
      visibility: parseVisibility(body['visibility']),
      category: parseCategory(body['category']),
    });

    const tools = parseTools(body['tools']);
    const knowledge = knowledgeIdsFrom(body, userId);
    if (tools !== undefined) setAssistantTools(assistant.id, tools);
    if (knowledge !== null) {
      updateAssistant(assistant.id, userId, {
        behaviorConfig: { ...parseJsonObject(assistant.behavior_config), knowledgeBaseIds: knowledge },
      });
    }

    const stored = getAssistantRaw(assistant.id)!;
    recordActivity({
      userId,
      type: 'assistant_created',
      title: `Created assistant "${stored.name}"`,
      entityType: 'assistant',
      entityId: stored.id,
      actionUrl: '/assistants',
    });

    res.status(201).json({ assistant: publicAssistant(stored, userId) });
  } catch (error) {
    next(error);
  }
});

/**
 * GET /api/assistants/marketplace
 *
 * Public catalogue: curated templates plus assistants other accounts published.
 * Search and category filters are applied before the response is built.
 */
assistantsRouter.get('/marketplace', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const query = typeof req.query['q'] === 'string' ? req.query['q'].slice(0, 120) : undefined;
    const category = typeof req.query['category'] === 'string' ? req.query['category'] : undefined;
    const limitRaw = typeof req.query['limit'] === 'string' ? Number.parseInt(req.query['limit'], 10) : undefined;
    const items = searchMarketplace({
      userId,
      ...(query !== undefined ? { query } : {}),
      ...(category !== undefined ? { category } : {}),
      ...(limitRaw !== undefined && Number.isFinite(limitRaw) ? { limit: limitRaw } : {}),
    });
    res.json({ items, total: items.length, categories: ASSISTANT_CATEGORIES });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/assistants/:id/install
 *
 * Installs either a curated template (`tpl_...`) or a published assistant by
 * cloning it into the caller's private library. Idempotent for templates.
 */
assistantsRouter.post('/:id/install', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const id = req.params['id'] as string;

    const outcome = id.startsWith('tpl_') ? installTemplate({ templateId: id, userId }) : installAssistant({ assistantId: id, userId });

    const stored = getAssistantRaw(outcome.assistant.id);
    if (!stored) throw notFound('Assistant not found');

    if (outcome.created) {
      recordActivity({
        userId,
        type: 'assistant_installed',
        title: `Installed assistant "${stored.name}"`,
        entityType: 'assistant',
        entityId: stored.id,
        actionUrl: '/assistants',
        metadata: { source: id.startsWith('tpl_') ? 'marketplace_template' : 'marketplace_assistant' },
      });
    }

    res.status(outcome.created ? 201 : 200).json({
      assistant: publicAssistant(stored, userId),
      created: outcome.created,
    });
  } catch (error) {
    if (error instanceof Error && error.message === 'not_found') {
      next(notFound('Marketplace item not found'));
      return;
    }
    next(error);
  }
});

assistantsRouter.get('/:id', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const id = req.params['id'] as string;
    const assistant = getAssistantForUser(id, userId);
    if (!assistant) throw notFound('Assistant not found');

    res.json({
      assistant: publicAssistant(assistant, userId),
      ratings: listAssistantRatings(id),
      context: resolveAssistantContext(id, userId),
    });
  } catch (error) {
    next(error);
  }
});

assistantsRouter.patch('/:id', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const id = req.params['id'] as string;
    const assistant = getAssistantRaw(id);
    if (!assistant || !canEditAssistant(assistant, userId)) throw notFound('Assistant not found');

    const body = bodyOf(req);
    const fields: Parameters<typeof updateAssistant>[2] = {};
    const name = optionalString(body, 'name', 120);
    if (name !== undefined) fields.name = name;
    for (const [key, column, max] of [
      ['description', 'description', 2000],
      ['avatarUrl', 'avatarUrl', 2000],
      ['systemInstruction', 'systemInstruction', 8000],
      ['responseStyle', 'responseStyle', 40],
      ['preferredModelId', 'preferredModelId', 120],
      ['greetingMessage', 'greetingMessage', 1000],
    ] as const) {
      const value = optionalString(body, key, max);
      if (value !== undefined) fields[column] = value;
    }
    const starters = parseStarters(body['conversationStarters']);
    if (starters !== undefined) fields.conversationStarters = starters;
    if (body['visibility'] !== undefined) fields.visibility = parseVisibility(body['visibility']);
    if (body['category'] !== undefined) fields.category = parseCategory(body['category']);

    const behaviour = body['behaviorConfig'];
    if (behaviour !== undefined) {
      if (typeof behaviour !== 'object' || behaviour === null || Array.isArray(behaviour)) {
        throw badRequest('"behaviorConfig" must be an object');
      }
      fields.behaviorConfig = { ...parseJsonObject(assistant.behavior_config), ...(behaviour as Record<string, unknown>) };
    }
    const knowledge = knowledgeIdsFrom(body, userId);
    if (knowledge !== null) {
      fields.behaviorConfig = {
        ...(fields.behaviorConfig ?? parseJsonObject(assistant.behavior_config)),
        knowledgeBaseIds: knowledge,
      };
    }

    if (Object.keys(fields).length === 0 && body['tools'] === undefined) {
      throw badRequest('No recognized assistant fields provided');
    }

    if (Object.keys(fields).length > 0) updateAssistant(id, userId, fields);
    const tools = parseTools(body['tools']);
    if (tools !== undefined) setAssistantTools(id, tools);

    res.json({ assistant: publicAssistant(getAssistantRaw(id)!, userId) });
  } catch (error) {
    next(error);
  }
});

assistantsRouter.delete('/:id', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const id = req.params['id'] as string;
    if (!deleteAssistant(id, userId)) throw notFound('Assistant not found');
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

assistantsRouter.post('/:id/duplicate', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const id = req.params['id'] as string;
    const source = getAssistantForUser(id, userId);
    if (!source) throw notFound('Assistant not found');
    const name = optionalString(bodyOf(req), 'name', 120);
    const copy = duplicateAssistant(id, userId, name);
    if (!copy) throw notFound('Assistant not found');
    res.status(201).json({ assistant: publicAssistant(copy, userId) });
  } catch (error) {
    next(error);
  }
});

assistantsRouter.get('/:id/preview', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const id = req.params['id'] as string;
    const context = resolveAssistantContext(id, userId);
    if (context === null) throw notFound('Assistant not found');

    res.json({
      preview: {
        id,
        name: context.assistant.name,
        avatarUrl: context.assistant.avatar_url ?? null,
        greeting: context.greeting,
        starters: context.starters,
        prompt: context.prompt,
        allowedTools: context.allowedTools,
        knowledgeFiles: context.knowledgeFiles,
        preferredModelId: context.assistant.preferred_model_id ?? null,
        category: context.assistant.category,
        visibility: context.assistant.visibility,
      },
    });
  } catch (error) {
    next(error);
  }
});

assistantsRouter.post('/:id/rate', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const id = req.params['id'] as string;
    if (!getAssistantForUser(id, userId)) throw notFound('Assistant not found');

    const body = bodyOf(req);
    const rating = body['rating'];
    if (typeof rating !== 'number' || !Number.isInteger(rating) || rating < 1 || rating > 5) {
      throw badRequest('"rating" must be an integer from 1 to 5');
    }
    const feedback = optionalString(body, 'feedback', 2000);
    const summary = rateAssistant({
      assistantId: id,
      userId,
      rating,
      ...(feedback !== undefined ? { feedback } : {}),
    });
    res.json({ ...summary, my_rating: rating });
  } catch (error) {
    next(error);
  }
});

assistantsRouter.post('/:id/favorite', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const id = req.params['id'] as string;
    if (!getAssistantForUser(id, userId)) throw notFound('Assistant not found');
    const body = bodyOf(req);
    const favorite =
      typeof body['favorite'] === 'boolean' ? body['favorite'] : !isAssistantFavorite(id, userId);
    setAssistantFavorite(id, userId, favorite);
    res.json({ is_favorite: favorite });
  } catch (error) {
    next(error);
  }
});

assistantsRouter.post('/:id/chat', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const id = req.params['id'] as string;
    const context = resolveAssistantContext(id, userId);
    if (context === null) throw notFound('Assistant not found');

    const body = bodyOf(req);
    const title = optionalString(body, 'title', 120) ?? context.assistant.name;
    const conversation = createConversation({
      userId,
      assistantId: id,
      title,
      ...(context.assistant.preferred_model_id !== null &&
      context.assistant.preferred_model_id !== undefined
        ? { modelId: context.assistant.preferred_model_id }
        : {}),
    });

    // The greeting is a client-side message, not a stored assistant turn: the
    // transcript opens with the user's own first message.
    res.status(201).json({
      conversation: getConversation(conversation.id, userId),
      greeting: context.greeting,
      starters: context.starters,
      allowedTools: context.allowedTools,
      assistant: {
        id,
        name: context.assistant.name,
        avatar_url: context.assistant.avatar_url ?? null,
        category: context.assistant.category,
        preferred_model_id: context.assistant.preferred_model_id ?? null,
      },
    });
  } catch (error) {
    next(error);
  }
});

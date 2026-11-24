/**
 * BYOK credential routes.
 *
 * Everything here is scoped to the signed-in account (requireAuth) and every
 * query is narrowed by user_id, so one account can never read, change, test or
 * delete another account's key — a foreign id answers 404, not 403, so the
 * endpoint does not confirm that the row exists.
 *
 * The plaintext key only ever travels inward: it is encrypted with AES-256-GCM
 * before the insert and the response carries `key_hint` instead. The stored
 * ciphertext is never echoed back either, and the connection test redacts the
 * key from any upstream text it reports.
 */

import { Router } from 'express';
import type { Request } from 'express';
import { z } from 'zod';
import {
  createUserCustomModel,
  createUserProviderKey,
  deleteUserCustomModel,
  deleteUserProviderKey,
  getUserCustomModel,
  getUserCustomModelsByUser,
  getUserProviderKeysByUser,
  updateUserCustomModel,
  updateUserProviderKey,
  verifyUserProviderKeyAccess,
  type UserCustomModelRow,
  type UserCustomModelUpdate,
  type UserProviderKeyRow,
} from '../db/repositories/byok.ts';
import { badRequest, notFound, unauthorized } from '../middleware/errors.ts';
import { requireAuth } from '../middleware/owner.ts';
import { rateLimit } from '../middleware/rate-limit.ts';
import { probeProviderModels } from '../providers/byok-connection.ts';
import { ADVANCED_PARAMS, MODEL_MODES } from '../providers/capabilities.ts';
import {
  BYOK_PROVIDER_PRESETS,
  BYOK_PROVIDER_SLUGS,
  resolveProviderBaseUrl,
  type ProviderSlug,
} from '../providers/byok-presets.ts';
import { decryptApiKey, encryptApiKey, keyHint } from '../security/byok.ts';
import { rejectPrivateProviderUrl } from '../security/outbound-guard.ts';

export const byokRouter = Router();

/**
 * Modes and parameters come from the capability registry, so a client cannot
 * save a value no code path understands.
 */
const MODEL_PARAMS = ADVANCED_PARAMS;

const MAX_LABEL_LENGTH = 80;
const MIN_API_KEY_LENGTH = 8;
const MAX_API_KEY_LENGTH = 512;
const MAX_BASE_URL_LENGTH = 2048;

// ---------------------------------------------------------------------------
// Shapes returned to the client
// ---------------------------------------------------------------------------

export interface PublicProviderKey {
  id: string;
  provider_slug: ProviderSlug;
  label: string;
  base_url: string | null;
  key_hint: string;
  is_enabled: boolean;
  last_verified_at: string | null;
  last_error: string | null;
  created_at: string;
  updated_at: string;
}

export interface PublicCustomModel {
  id: string;
  user_provider_key_id: string;
  model_identifier: string;
  display_name: string;
  description: string | null;
  context_window: number;
  max_output_tokens: number;
  modes: string[];
  supports_streaming: boolean;
  supports_vision: boolean;
  supports_image_gen: boolean;
  supports_web_search: boolean;
  supports_audio: boolean;
  supports_files: boolean;
  supports_tools: boolean;
  supports_json_mode: boolean;
  supported_params: string[];
  fallback_user_model_id: string | null;
  is_favorite: boolean;
  created_at: string;
}

/** JSON columns are written by this app, but a hand-edited row must not 500. */
function parseStringArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    return [];
  }
}

/**
 * The client-facing view of a stored key.
 *
 * Deliberately omits `encrypted_api_key`, `custom_headers_encrypted` and
 * `user_id`: the ciphertext is not a secret the browser needs, and nothing in
 * the UI is keyed by the account id.
 */
function toPublicKey(row: UserProviderKeyRow): PublicProviderKey {
  return {
    id: row.id,
    provider_slug: row.provider_slug,
    label: row.label,
    base_url: row.base_url ?? null,
    key_hint: row.key_hint,
    is_enabled: row.is_enabled === 1,
    last_verified_at: row.last_verified_at ?? null,
    last_error: row.last_error ?? null,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

function toPublicModel(row: UserCustomModelRow): PublicCustomModel {
  return {
    id: row.id,
    user_provider_key_id: row.user_provider_key_id,
    model_identifier: row.model_identifier,
    display_name: row.display_name,
    description: row.description ?? null,
    context_window: row.context_window,
    max_output_tokens: row.max_output_tokens,
    modes: parseStringArray(row.modes),
    supports_streaming: row.supports_streaming === 1,
    supports_vision: row.supports_vision === 1,
    supports_image_gen: row.supports_image_gen === 1,
    supports_web_search: row.supports_web_search === 1,
    supports_audio: row.supports_audio === 1,
    supports_files: row.supports_files === 1,
    supports_tools: row.supports_tools === 1,
    supports_json_mode: row.supports_json_mode === 1,
    supported_params: parseStringArray(row.supported_params),
    fallback_user_model_id: row.fallback_user_model_id ?? null,
    is_favorite: row.is_favorite === 1,
    created_at: row.created_at,
  };
}

// ---------------------------------------------------------------------------
// Request parsing
// ---------------------------------------------------------------------------

/** Parses a Zod schema into its value, or rejects with a 400 naming the field. */
function parseBody<T>(schema: z.ZodType<T>, body: unknown): T {
  const result = schema.safeParse(body ?? {});
  if (result.success) return result.data;

  const issue = result.error.issues[0];
  const field = issue === undefined ? '' : issue.path.join('.');
  const detail = issue?.message ?? 'Invalid request body';
  throw badRequest(field === '' ? detail : `${field}: ${detail}`, {
    code: 'invalid_request',
  });
}

function userIdOf(req: Request): string {
  // requireAuth already answered 401; this only narrows the type.
  if (!req.userId) throw unauthorized('Sign in required');
  return req.userId;
}

function idParam(req: Request): string {
  const id = req.params['id'];
  if (id === undefined || id === '') throw notFound('Not found');
  return id;
}

/** Rejects a provider endpoint that would turn this server into an SSRF proxy. */
function assertProviderUrl(url: string): string {
  const rejection = rejectPrivateProviderUrl(url);
  if (rejection !== null) throw badRequest(rejection, { code: 'invalid_base_url' });
  return url;
}

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

const baseUrlSchema = z
  .string()
  .trim()
  .min(1, 'must not be empty')
  .max(MAX_BASE_URL_LENGTH, `must be at most ${MAX_BASE_URL_LENGTH} characters`);

const createKeySchema = z.object({
  provider_slug: z.enum(BYOK_PROVIDER_SLUGS),
  label: z.string().trim().min(1).max(MAX_LABEL_LENGTH).optional(),
  api_key: z
    .string()
    .trim()
    .min(MIN_API_KEY_LENGTH, `must be at least ${MIN_API_KEY_LENGTH} characters`)
    .max(MAX_API_KEY_LENGTH, `must be at most ${MAX_API_KEY_LENGTH} characters`),
  base_url: baseUrlSchema.optional(),
});

const updateKeySchema = z
  .object({
    label: z.string().trim().min(1).max(MAX_LABEL_LENGTH).optional(),
    api_key: z
      .string()
      .trim()
      .min(MIN_API_KEY_LENGTH, `must be at least ${MIN_API_KEY_LENGTH} characters`)
      .max(MAX_API_KEY_LENGTH, `must be at most ${MAX_API_KEY_LENGTH} characters`)
      .optional(),
    base_url: baseUrlSchema.optional(),
    is_enabled: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: 'at least one field is required',
  });

const capabilityShape = {
  supports_streaming: z.boolean().optional(),
  supports_vision: z.boolean().optional(),
  supports_image_gen: z.boolean().optional(),
  supports_web_search: z.boolean().optional(),
  supports_audio: z.boolean().optional(),
  supports_files: z.boolean().optional(),
  supports_tools: z.boolean().optional(),
  supports_json_mode: z.boolean().optional(),
};

const createModelSchema = z.object({
  user_provider_key_id: z.string().uuid('must be a provider key id'),
  model_identifier: z.string().trim().min(1).max(200),
  display_name: z.string().trim().min(1).max(200),
  description: z.string().trim().max(2000).optional(),
  context_window: z.number().int().positive().max(10_000_000).optional(),
  max_output_tokens: z.number().int().positive().max(1_000_000).optional(),
  modes: z.array(z.enum(MODEL_MODES)).max(MODEL_MODES.length).optional(),
  supported_params: z.array(z.enum(MODEL_PARAMS)).max(MODEL_PARAMS.length).optional(),
  ...capabilityShape,
  fallback_user_model_id: z.string().uuid('must be a custom model id').optional(),
  is_favorite: z.boolean().optional(),
});

const updateModelSchema = z
  .object({
    display_name: z.string().trim().min(1).max(200).optional(),
    description: z.string().trim().max(2000).optional(),
    context_window: z.number().int().positive().max(10_000_000).optional(),
    max_output_tokens: z.number().int().positive().max(1_000_000).optional(),
    modes: z.array(z.enum(MODEL_MODES)).max(MODEL_MODES.length).optional(),
    supported_params: z.array(z.enum(MODEL_PARAMS)).max(MODEL_PARAMS.length).optional(),
    ...capabilityShape,
    fallback_user_model_id: z.string().uuid('must be a custom model id').optional(),
    is_favorite: z.boolean().optional(),
  })
  .refine((value) => Object.keys(value).length > 0, {
    message: 'at least one field is required',
  });

// ---------------------------------------------------------------------------
// Router
// ---------------------------------------------------------------------------

// A connection test makes this server call a third party, so it is rate
// limited per account rather than per IP: one key is enough to loop on.
const connectionTestLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  key: (req) => `byok-test:${req.ownerId}`,
  code: 'rate_limited',
  message: 'Too many connection tests. Please wait before trying again.',
});

byokRouter.use(requireAuth);

// --- Provider keys ---------------------------------------------------------

byokRouter.get('/keys', (req, res, next) => {
  try {
    const keys = getUserProviderKeysByUser(userIdOf(req)).map(toPublicKey);
    res.json({ keys });
  } catch (error) {
    next(error);
  }
});

byokRouter.post('/keys', (req, res, next) => {
  try {
    const userId = userIdOf(req);
    const body = parseBody(createKeySchema, req.body);

    const slug = body.provider_slug;
    const preset = BYOK_PROVIDER_PRESETS[slug];
    const baseUrl = resolveProviderBaseUrl(slug, body.base_url);
    if (baseUrl === undefined) {
      throw badRequest(`A "base_url" is required for the ${preset.label} provider`, {
        code: 'invalid_base_url',
      });
    }
    assertProviderUrl(baseUrl);

    const row = createUserProviderKey({
      userId,
      providerSlug: slug,
      label: body.label ?? preset.label,
      baseUrl,
      encryptedApiKey: encryptApiKey(body.api_key),
      keyHint: keyHint(body.api_key),
    });

    res.status(201).json({ key: toPublicKey(row) });
  } catch (error) {
    next(error);
  }
});

byokRouter.patch('/keys/:id', (req, res, next) => {
  try {
    const userId = userIdOf(req);
    const id = idParam(req);
    const body = parseBody(updateKeySchema, req.body);

    const existing = verifyUserProviderKeyAccess(id, userId);
    if (!existing) throw notFound('Provider key not found');

    const fields: Parameters<typeof updateUserProviderKey>[2] = {};

    if (body.label !== undefined) fields.label = body.label;

    if (body.api_key !== undefined) {
      fields.encrypted_api_key = encryptApiKey(body.api_key);
      fields.key_hint = keyHint(body.api_key);
      // The old credentials are gone, so an old verdict no longer describes
      // this row. A fresh test fills these back in.
      fields.last_verified_at = null;
      fields.last_error = null;
    }

    if (body.base_url !== undefined) {
      const baseUrl = resolveProviderBaseUrl(existing.provider_slug, body.base_url);
      if (baseUrl === undefined) {
        throw badRequest('A "base_url" is required for this provider', {
          code: 'invalid_base_url',
        });
      }
      fields.base_url = assertProviderUrl(baseUrl);
      fields.last_verified_at = null;
      fields.last_error = null;
    }

    if (body.is_enabled !== undefined) fields.is_enabled = body.is_enabled;

    updateUserProviderKey(id, userId, fields);

    const updated = verifyUserProviderKeyAccess(id, userId);
    if (!updated) throw notFound('Provider key not found');
    res.json({ key: toPublicKey(updated) });
  } catch (error) {
    next(error);
  }
});

byokRouter.delete('/keys/:id', (req, res, next) => {
  try {
    const deleted = deleteUserProviderKey(idParam(req), userIdOf(req));
    if (!deleted) throw notFound('Provider key not found');
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/byok/keys/:id/test
 *
 * Decrypts the stored key in memory, calls the provider's `/models` endpoint
 * and records the verdict on the row. Answers 200 either way: a rejected key is
 * a valid result of a test, not a server error.
 */
byokRouter.post('/keys/:id/test', connectionTestLimiter, async (req, res, next) => {
  try {
    const userId = userIdOf(req);
    const id = idParam(req);

    const row = verifyUserProviderKeyAccess(id, userId);
    if (!row) throw notFound('Provider key not found');

    const preset = BYOK_PROVIDER_PRESETS[row.provider_slug];
    const baseUrl = row.base_url ?? preset.baseUrl;
    if (baseUrl === undefined) {
      throw badRequest('This provider key has no base URL to test', {
        code: 'invalid_base_url',
      });
    }
    assertProviderUrl(baseUrl);

    const plaintext = decryptApiKey(row.encrypted_api_key);

    const result = await probeProviderModels({
      baseUrl,
      apiKey: plaintext,
      authStyle: preset.authStyle,
    });

    updateUserProviderKey(id, userId, {
      ...(result.ok
        ? { last_verified_at: new Date().toISOString(), last_error: null }
        : { last_error: result.error ?? 'Connection failed' }),
    });

    const updated = verifyUserProviderKeyAccess(id, userId) ?? row;

    res.json({
      ok: result.ok,
      models: result.models,
      ...(result.error !== undefined ? { error: result.error } : {}),
      key: toPublicKey(updated),
    });
  } catch (error) {
    next(error);
  }
});

// --- Custom models ---------------------------------------------------------

byokRouter.get('/models', (req, res, next) => {
  try {
    const models = getUserCustomModelsByUser(userIdOf(req)).map(toPublicModel);
    res.json({ models });
  } catch (error) {
    next(error);
  }
});

byokRouter.post('/models', (req, res, next) => {
  try {
    const userId = userIdOf(req);
    const body = parseBody(createModelSchema, req.body);

    const key = verifyUserProviderKeyAccess(body.user_provider_key_id, userId);
    if (!key) throw notFound('Provider key not found');

    if (body.fallback_user_model_id !== undefined) {
      assertOwnedFallback(body.fallback_user_model_id, userId);
    }

    const row = createUserCustomModel({
      userId,
      userProviderKeyId: body.user_provider_key_id,
      modelIdentifier: body.model_identifier,
      displayName: body.display_name,
      ...(body.description !== undefined ? { description: body.description } : {}),
      ...(body.context_window !== undefined ? { contextWindow: body.context_window } : {}),
      ...(body.max_output_tokens !== undefined ? { maxOutputTokens: body.max_output_tokens } : {}),
      ...(body.modes !== undefined ? { modes: [...body.modes] } : {}),
      ...(body.supports_streaming !== undefined
        ? { supportsStreaming: body.supports_streaming }
        : {}),
      ...(body.supports_vision !== undefined ? { supportsVision: body.supports_vision } : {}),
      ...(body.supports_image_gen !== undefined
        ? { supportsImageGen: body.supports_image_gen }
        : {}),
      ...(body.supports_web_search !== undefined
        ? { supportsWebSearch: body.supports_web_search }
        : {}),
      ...(body.supports_audio !== undefined ? { supportsAudio: body.supports_audio } : {}),
      ...(body.supports_files !== undefined ? { supportsFiles: body.supports_files } : {}),
      ...(body.supports_tools !== undefined ? { supportsTools: body.supports_tools } : {}),
      ...(body.supports_json_mode !== undefined
        ? { supportsJsonMode: body.supports_json_mode }
        : {}),
      ...(body.supported_params !== undefined
        ? { supportedParams: [...body.supported_params] }
        : {}),
      ...(body.fallback_user_model_id !== undefined
        ? { fallbackUserModelId: body.fallback_user_model_id }
        : {}),
      ...(body.is_favorite !== undefined ? { isFavorite: body.is_favorite } : {}),
    });

    res.status(201).json({ model: toPublicModel(row) });
  } catch (error) {
    next(error);
  }
});

byokRouter.patch('/models/:id', (req, res, next) => {
  try {
    const userId = userIdOf(req);
    const id = idParam(req);
    const body = parseBody(updateModelSchema, req.body);

    const existing = getUserCustomModel(id);
    if (!existing || existing.user_id !== userId) throw notFound('Custom model not found');

    if (body.fallback_user_model_id !== undefined) {
      if (body.fallback_user_model_id === id) {
        throw badRequest('A model cannot fall back to itself', { code: 'invalid_fallback' });
      }
      assertOwnedFallback(body.fallback_user_model_id, userId);
    }

    const fields: UserCustomModelUpdate = {};
    if (body.display_name !== undefined) fields.display_name = body.display_name;
    if (body.description !== undefined) fields.description = body.description;
    if (body.context_window !== undefined) fields.context_window = body.context_window;
    if (body.max_output_tokens !== undefined) fields.max_output_tokens = body.max_output_tokens;
    if (body.modes !== undefined) fields.modes = [...body.modes];
    if (body.supports_streaming !== undefined) fields.supports_streaming = body.supports_streaming;
    if (body.supports_vision !== undefined) fields.supports_vision = body.supports_vision;
    if (body.supports_image_gen !== undefined) fields.supports_image_gen = body.supports_image_gen;
    if (body.supports_web_search !== undefined) {
      fields.supports_web_search = body.supports_web_search;
    }
    if (body.supports_audio !== undefined) fields.supports_audio = body.supports_audio;
    if (body.supports_files !== undefined) fields.supports_files = body.supports_files;
    if (body.supports_tools !== undefined) fields.supports_tools = body.supports_tools;
    if (body.supports_json_mode !== undefined) {
      fields.supports_json_mode = body.supports_json_mode;
    }
    if (body.supported_params !== undefined) fields.supported_params = [...body.supported_params];
    if (body.fallback_user_model_id !== undefined) {
      fields.fallback_user_model_id = body.fallback_user_model_id;
    }
    if (body.is_favorite !== undefined) fields.is_favorite = body.is_favorite;

    updateUserCustomModel(id, userId, fields);

    const updated = getUserCustomModel(id);
    if (!updated || updated.user_id !== userId) throw notFound('Custom model not found');
    res.json({ model: toPublicModel(updated) });
  } catch (error) {
    next(error);
  }
});

byokRouter.delete('/models/:id', (req, res, next) => {
  try {
    const deleted = deleteUserCustomModel(idParam(req), userIdOf(req));
    if (!deleted) throw notFound('Custom model not found');
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

/** A fallback chain must stay inside the caller's own catalogue. */
function assertOwnedFallback(modelId: string, userId: string): void {
  const fallback = getUserCustomModel(modelId);
  if (!fallback || fallback.user_id !== userId) {
    throw badRequest('"fallback_user_model_id" must reference one of your own models', {
      code: 'invalid_fallback',
    });
  }
}

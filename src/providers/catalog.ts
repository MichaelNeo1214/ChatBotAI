/**
 * Hybrid model catalog.
 *
 * Two kinds of model are offered side by side:
 *
 *   platform_free — rows in `ai_models` flagged `is_platform_free = 1`. They run
 *                   on the deployment's own key and are metered by the free-tier
 *                   daily cap and concurrency limit.
 *   user_byok     — a signed-in account's own `user_custom_models` rows, each
 *                   bound to one encrypted `user_provider_keys` credential.
 *
 * The catalog never returns a credential: BYOK rows carry the provider slug and
 * `key_hint`, so the UI can show a "BYOK" badge without ever seeing the secret.
 *
 * Seeding is idempotent and lazy. It registers the deployment's free model the
 * first time the catalog is used so `/api/models` is never empty on a fresh
 * database; it does not store the platform key (that stays in the environment).
 */

import { config } from '../config.ts';
import {
  getUserCustomModelsByUser,
  getUserProviderKeysByUser,
  type UserCustomModelRow,
} from '../db/repositories/byok.ts';
import {
  createAiModel,
  createApiProvider,
  getApiProviderBySlug,
  listAiModels,
  updateApiProvider,
  type AiModelRow,
} from '../db/repositories/providers.ts';
import { capabilitiesOf } from './capabilities.ts';

export type CredentialSource = 'platform_free' | 'user_byok';

/** One selectable model, flattened for the client. */
export interface PublicModel {
  id: string;
  credential_source: CredentialSource;
  provider_slug: string;
  model_identifier: string;
  display_name: string;
  description: string | null;
  context_window: number;
  max_output_tokens: number;
  is_platform_free: boolean;
  is_default: boolean;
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
  min_plan_tier: string;
  /** Display-only hint of the stored credential; null for platform models. */
  key_hint: string | null;
  /** The `user_provider_keys` row a BYOK model is bound to. */
  user_provider_key_id: string | null;
  /**
   * False when the bound credential was disabled by its owner. The model stays
   * listed so the UI can show why it cannot be used; sending a turn to it fails
   * with `byok_key_unavailable` rather than quietly spending another key.
   */
  key_enabled: boolean;
}

/** Slug of the seeded platform provider row. */
const PLATFORM_PROVIDER_SLUG = 'openrouter';

/** Human label for the deployment's own free model. */
export const PLATFORM_FREE_DISPLAY_NAME = 'Platform OpenRouter Free';

let seeded = false;

/**
 * Registers the deployment's free model if it is not registered yet.
 *
 * Called lazily from the catalog and the gateway, so a process that never
 * touches models (the plain chat path on a mock provider) writes nothing.
 */
export function ensurePlatformCatalog(): void {
  if (seeded) return;

  let provider = getApiProviderBySlug(PLATFORM_PROVIDER_SLUG);
  if (!provider) {
    provider = createApiProvider({
      name: 'OpenRouter',
      slug: PLATFORM_PROVIDER_SLUG,
      baseUrl: config.provider.baseUrl,
      isPlatformFreePool: true,
      priority: 10,
      rateLimitRpm: 60,
    });
  } else if (provider.base_url !== config.provider.baseUrl) {
    // Keep the row pointing at whatever AI_BASE_URL the deployment now uses.
    updateApiProvider(provider.id, { base_url: config.provider.baseUrl });
    provider = getApiProviderBySlug(PLATFORM_PROVIDER_SLUG) ?? provider;
  }

  const existing = listAiModels({ providerId: provider.id, platformFreeOnly: true });
  const identifier = config.provider.model;

  if (!existing.some((row) => row.model_identifier === identifier)) {
    createAiModel({
      providerId: provider.id,
      modelIdentifier: identifier,
      displayName: PLATFORM_FREE_DISPLAY_NAME,
      description:
        "Free tier served on the deployment's own key. Rate and daily limits apply; add your own key for unlimited use.",
      isPlatformFree: true,
      contextWindow: 128_000,
      maxOutputTokens: 4096,
      modes: ['fast', 'low_latency'],
      supportsStreaming: true,
      // Honest defaults: the free router picks among many models, so no
      // optional capability is promised on its behalf.
      supportsVision: false,
      supportsImageGen: false,
      supportsWebSearch: false,
      supportsAudio: false,
      supportsFiles: false,
      supportsTools: false,
      supportsJsonMode: false,
      supportedParams: ['temperature', 'top_p', 'max_output_tokens', 'system_instruction'],
      isDefault: existing.length === 0,
      isEnabled: true,
      minPlanTier: 'free',
    });
  }

  seeded = true;
}

/** Maps a platform row to the shared shape. */
function publicPlatformModel(row: AiModelRow, providerSlug: string): PublicModel {
  const capabilities = capabilitiesOf(row);
  return {
    id: row.id,
    credential_source: 'platform_free',
    provider_slug: providerSlug,
    model_identifier: row.model_identifier,
    display_name: row.display_name,
    description: row.description ?? null,
    context_window: row.context_window,
    max_output_tokens: row.max_output_tokens,
    is_platform_free: true,
    is_default: row.is_default === 1,
    ...capabilities,
    min_plan_tier: row.min_plan_tier,
    key_hint: null,
    user_provider_key_id: null,
    key_enabled: true,
  };
}

/** Maps a user's own model row to the shared shape. */
function publicByokModel(
  row: UserCustomModelRow,
  providerSlug: string,
  keyHint: string | null,
  keyEnabled: boolean,
): PublicModel {
  const capabilities = capabilitiesOf(row);
  return {
    id: row.id,
    credential_source: 'user_byok',
    provider_slug: providerSlug,
    model_identifier: row.model_identifier,
    display_name: row.display_name,
    description: row.description ?? null,
    context_window: row.context_window,
    max_output_tokens: row.max_output_tokens,
    is_platform_free: false,
    is_default: false,
    ...capabilities,
    min_plan_tier: 'free',
    key_hint: keyHint,
    user_provider_key_id: row.user_provider_key_id,
    key_enabled: keyEnabled,
  };
}

/**
 * Every model this caller may select.
 *
 * Guests and signed-out visitors get the platform pool only. A signed-in
 * account additionally sees its own custom models, including ones whose key was
 * disabled (`key_enabled: false`) so the UI can explain the state. A model
 * whose provider key row is gone entirely is dropped — there is nothing left to
 * route it to.
 */
export function listCatalogModels(userId: string | undefined): PublicModel[] {
  ensurePlatformCatalog();

  const platformRows = listAiModels({ platformFreeOnly: true, enabledOnly: true });
  const models: PublicModel[] = platformRows.map((row) =>
    publicPlatformModel(row, PLATFORM_PROVIDER_SLUG),
  );

  if (userId === undefined) return models;

  const keys = getUserProviderKeysByUser(userId);
  const keyById = new Map(keys.map((key) => [key.id, key]));

  for (const row of getUserCustomModelsByUser(userId)) {
    const key = keyById.get(row.user_provider_key_id);
    if (!key) continue;
    models.push(publicByokModel(row, key.provider_slug, key.key_hint, key.is_enabled === 1));
  }

  return models;
}

/**
 * Finds one catalog model for a caller.
 *
 * Deliberately scoped: a BYOK row belonging to another account is not found, so
 * a guessed id answers `unknown_model` instead of leaking its existence.
 */
export function findCatalogModel(id: string, userId: string | undefined): PublicModel | undefined {
  return listCatalogModels(userId).find((model) => model.id === id);
}

/** True when the id is shaped like a catalog row id (a UUID). */
export function isCatalogModelId(value: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

/** Exported for the gateway, which reconstructs capabilities from the descriptor. */
export function descriptorCapabilities(model: PublicModel): {
  supported_params: string[];
  max_output_tokens: number;
} {
  return {
    supported_params: model.supported_params,
    max_output_tokens: model.max_output_tokens,
  };
}

/**
 * AI Gateway inference router.
 *
 * One place decides which credential pays for a turn:
 *
 *   platform_free — the deployment's own key, metered by the free-tier limits.
 *   user_byok     — the caller's encrypted key, decrypted in memory for the
 *                   length of the request and never persisted or logged.
 *
 * A catalogue id (UUID) selects a model explicitly; anything else is treated as
 * a legacy picker label and routed exactly as before, so existing clients and
 * stored conversations keep working.
 *
 * Two rules are load-bearing:
 *   1. A BYOK turn never silently borrows the platform key. If the stored
 *      credential is unusable the client gets `byok_key_unavailable`, unless
 *      ALLOW_BYOK_FALLBACK_TO_FREE explicitly opts into the free pool.
 *   2. A platform-free turn never borrows a user key.
 */

import { config } from '../config.ts';
import { getApiProviderBySlug } from '../db/repositories/providers.ts';
import { verifyUserProviderKeyAccess } from '../db/repositories/byok.ts';
import { HttpError, badRequest } from '../middleware/errors.ts';
import { AnthropicProvider } from '../providers/anthropic.ts';
import { OpenAICompatibleProvider } from '../providers/openai-compatible.ts';
import { BYOK_PROVIDER_PRESETS } from '../providers/byok-presets.ts';
import {
  findCatalogModel,
  isCatalogModelId,
  listCatalogModels,
  type CredentialSource,
  type PublicModel,
} from '../providers/catalog.ts';
import {
  isDefaultModelLabel,
  isDemoProvider,
  provider as bootProvider,
  resolveProviderForRequest,
} from '../providers/index.ts';
import type { ChatProvider } from '../providers/types.ts';
import { decryptApiKey } from '../security/byok.ts';

export interface InferenceTarget {
  provider: ChatProvider;
  /** Model id sent upstream. */
  upstreamModel: string;
  /**
   * What to store on the conversation. Matches the request label on the legacy
   * path (including `undefined`), so existing history keeps its exact value.
   */
  modelLabel?: string;
  credentialSource: CredentialSource;
  /** Present only when the turn was routed through the catalogue. */
  catalogModel?: PublicModel;
}

/** The platform model to use when nothing was picked. */
function defaultPlatformModel(): PublicModel | undefined {
  const models = listCatalogModels(undefined);
  return models.find((model) => model.is_default) ?? models[0];
}

/** Builds the deployment-keyed provider for a platform-free model. */
function platformTarget(model: PublicModel): InferenceTarget {
  // The mock provider is a documented offline mode: keep streaming canned
  // replies rather than failing every free-tier turn on a missing key.
  if (isDemoProvider()) {
    return {
      provider: bootProvider,
      upstreamModel: model.model_identifier,
      modelLabel: model.display_name,
      credentialSource: 'platform_free',
      catalogModel: model,
    };
  }

  const apiKey = config.openrouterApiKey !== '' ? config.openrouterApiKey : config.provider.apiKey;
  if (apiKey === '') {
    throw new HttpError(
      503,
      'The free tier is not configured on this deployment. Add your own API key to continue.',
      { code: 'platform_unavailable' },
    );
  }

  // The model row may live under a different provider slug than the boot
  // provider; its own base URL wins when it has one.
  const providerRow = getApiProviderBySlug(model.provider_slug);
  const baseUrl = providerRow?.base_url ?? config.provider.baseUrl;

  const chatProvider = new OpenAICompatibleProvider({
    baseUrl,
    apiKey,
    model: model.model_identifier,
    reasoningEffort: config.provider.reasoningEffort,
    systemPrompt: config.provider.systemPrompt,
  });

  return {
    provider: chatProvider,
    upstreamModel: model.model_identifier,
    modelLabel: model.display_name,
    credentialSource: 'platform_free',
    catalogModel: model,
  };
}

/** Builds a provider on the caller's own decrypted credential. */
function byokTarget(model: PublicModel, userId: string | undefined): InferenceTarget {
  const keyId = model.user_provider_key_id;
  const key = keyId !== null && userId !== undefined
    ? verifyUserProviderKeyAccess(keyId, userId)
    : undefined;

  if (!key || key.is_enabled !== 1) {
    if (config.allowByokFallbackToFree) {
      const fallback = defaultPlatformModel();
      if (fallback !== undefined) return platformTarget(fallback);
    }
    throw new HttpError(
      409,
      'The API key for this model is unavailable. Re-enter it in Settings → API keys.',
      { code: 'byok_key_unavailable' },
    );
  }

  const preset = BYOK_PROVIDER_PRESETS[key.provider_slug];
  const baseUrl = key.base_url ?? preset.baseUrl;
  if (baseUrl === undefined) {
    throw badRequest('This model has no provider endpoint configured.', {
      code: 'invalid_provider_config',
    });
  }

  let apiKey: string;
  try {
    apiKey = decryptApiKey(key.encrypted_api_key);
  } catch {
    throw new HttpError(
      409,
      'The stored API key could not be decrypted. Re-enter it in Settings → API keys.',
      { code: 'byok_key_corrupt' },
    );
  }

  // Anthropic's adapter talks to the SDK's fixed endpoint; for that auth style
  // the stored base URL is used by the connection probe only.
  const chatProvider =
    preset.authStyle === 'anthropic'
      ? new AnthropicProvider({ apiKey, model: model.model_identifier })
      : new OpenAICompatibleProvider({
          baseUrl,
          apiKey,
          model: model.model_identifier,
        });

  return {
    provider: chatProvider,
    upstreamModel: model.model_identifier,
    modelLabel: model.display_name,
    credentialSource: 'user_byok',
    catalogModel: model,
  };
}

/**
 * Resolves the provider, upstream model id and credential source for one turn.
 *
 * Throws an HttpError for anything the client can fix (unknown model, unusable
 * key, unconfigured free tier), so the route can answer before any SSE frame.
 */
export function resolveInferenceTarget(input: {
  model: string | undefined;
  headers: unknown;
  userId?: string;
}): InferenceTarget {
  const requested = (input.model ?? '').trim();

  if (requested !== '' && isCatalogModelId(requested)) {
    const catalogModel = findCatalogModel(requested, input.userId);
    if (!catalogModel) throw badRequest('Unknown model.', { code: 'unknown_model' });

    return catalogModel.credential_source === 'user_byok'
      ? byokTarget(catalogModel, input.userId)
      : platformTarget(catalogModel);
  }

  // Legacy picker label path: identical behaviour to before the catalogue.
  const legacy = resolveProviderForRequest({
    modelLabel: input.model,
    headers: input.headers,
  });

  const isFreeTier = isDefaultModelLabel(input.model);

  return {
    provider: legacy.provider,
    upstreamModel: legacy.model,
    ...(input.model !== undefined ? { modelLabel: input.model } : {}),
    credentialSource: isFreeTier ? 'platform_free' : 'user_byok',
  };
}

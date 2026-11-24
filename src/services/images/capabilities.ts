/**
 * Image capability registry.
 *
 * `supports_image_gen` and `supports_vision` are separate flags with separate
 * consequences. A model that can read an image is not thereby able to draw one,
 * and a model that can draw one is not thereby able to read one. The UI asks this
 * module what is available before showing a button, and the routes ask it again
 * before spending a request, so a control cannot be enabled for a capability the
 * selected model never advertised.
 */

import { findCatalogModel, isCatalogModelId, type PublicModel } from '../../providers/catalog.ts';
import { ImageError } from './types.ts';

/** One selectable model, described only by what it can do with pixels. */
export interface ImageModelCapability {
  id: string;
  display_name: string;
  provider_slug: string;
  credential_source: 'platform_free' | 'user_byok';
  supports_image_gen: boolean;
  supports_vision: boolean;
  key_enabled: boolean;
}

export interface ImageCapabilityReport {
  image_generation: {
    available: boolean;
    models: ImageModelCapability[];
    /** Why nothing is available, when nothing is. */
    reason: string | null;
  };
  vision: {
    available: boolean;
    models: ImageModelCapability[];
    reason: string | null;
  };
  /** Durable, key-free transforms: always on. */
  local_editing: {
    available: true;
    operations: string[];
    formats: string[];
  };
}

export function imageModelOf(model: PublicModel): ImageModelCapability {
  return {
    id: model.id,
    display_name: model.display_name,
    provider_slug: model.provider_slug,
    credential_source: model.credential_source,
    supports_image_gen: model.supports_image_gen === true,
    supports_vision: model.supports_vision === true,
    key_enabled: model.key_enabled !== false,
  };
}

/**
 * Builds the registry view the client consumes.
 *
 * A BYOK model whose stored key was disabled is reported but never offered as
 * available: listing it would advertise a button that answers
 * `byok_key_unavailable` on click.
 */
export function imageCapabilityReport(models: PublicModel[]): ImageCapabilityReport {
  const usable = models.filter((model) => model.key_enabled !== false);

  const generation = usable.filter((model) => model.supports_image_gen === true);
  const vision = usable.filter((model) => model.supports_vision === true);

  return {
    image_generation: {
      available: generation.length > 0,
      models: generation.map(imageModelOf),
      reason:
        generation.length === 0
          ? 'No selected model advertises image generation. Add an image model or a provider key that supports it.'
          : null,
    },
    vision: {
      available: vision.length > 0,
      models: vision.map(imageModelOf),
      reason:
        vision.length === 0
          ? 'No selected model advertises vision. Choose a multimodal model to ask about an image.'
          : null,
    },
    local_editing: {
      available: true,
      operations: ['crop', 'resize', 'convert', 'store'],
      formats: ['png', 'jpg', 'webp'],
    },
  };
}

/** True when this one model may be asked to generate. */
export function canGenerateWith(model: PublicModel | undefined): boolean {
  return model !== undefined && model.supports_image_gen === true && model.key_enabled !== false;
}

/** True when this one model may be asked to read an image. */
export function canReadWith(model: PublicModel | undefined): boolean {
  return model !== undefined && model.supports_vision === true && model.key_enabled !== false;
}

/**
 * Refuses a catalog model that does not advertise image generation.
 *
 * A bare provider/model string cannot be checked — it may be a model the
 * catalogue has never heard of — but a catalogue id can, and must: it carries
 * the flags the user saw when they picked it.
 */
export function assertImageGenerationModel(modelId: string | undefined, userId: string | undefined): void {
  const requested = (modelId ?? '').trim();
  if (requested === '' || !isCatalogModelId(requested)) return;

  const model = findCatalogModel(requested, userId);
  if (!model) {
    throw new ImageError('model_unsupported', 'Unknown model.', { details: { model: requested } });
  }
  if (model.supports_image_gen !== true) {
    throw new ImageError(
      'image_generation_unsupported',
      `${model.display_name} does not advertise image generation. Choose an image model.`,
      { details: { model: model.id, display_name: model.display_name } },
    );
  }
  if (model.key_enabled === false) {
    throw new ImageError(
      'image_generation_unsupported',
      `The API key for ${model.display_name} is disabled. Re-enable it in Settings → API keys.`,
      { details: { model: model.id, key_enabled: false } },
    );
  }
}

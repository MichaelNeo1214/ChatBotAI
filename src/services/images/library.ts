/**
 * Image orchestration: credentials, generation, editing, versions and storage.
 *
 * This is the one place that answers "who pays for this picture, and what
 * happens to it afterwards". The rules, in order:
 *
 *   1. A key sent on the request (BYOK headers) wins, and is never stored.
 *   2. Otherwise a signed-in user's own saved key is used, chosen by which
 *      provider can actually generate images — a vision-only key is skipped
 *      rather than tried and failed.
 *   3. Otherwise the deployment's own image key, when one is configured.
 *   4. Otherwise, in the documented offline mode, a deterministic placeholder is
 *      rendered locally and labelled as such.
 *
 * Persistence requires an account, because `generated_images` references
 * `users(id)`. A guest can still generate and see the result; it simply is not
 * kept, and the response says so instead of pretending it was saved.
 */

import { randomUUID } from 'node:crypto';
import { config } from '../../config.ts';
import {
  countOwnedImages,
  createImageRecord,
  deleteOwnedImage,
  getOwnedImage,
  listOwnedImages,
  listOwnedVersions,
  type GeneratedImageRecord,
} from '../../db/repositories/images.ts';
import { getUserProviderKeysByUser } from '../../db/repositories/byok.ts';
import { isDemoProvider } from '../../providers/index.ts';
import { decryptApiKey } from '../../security/byok.ts';
import {
  editWithProvider,
  generateWithProvider,
  providerImageSupport,
  type ImageProviderRequest,
  type ProviderImageInput,
  type ProviderImageSupport,
  type RawGeneratedImage,
} from './adapters.ts';
import { assertImageGenerationModel } from './capabilities.ts';
import { enhanceImagePrompt, operationInstruction, styleSuffix } from './prompt.ts';
import { syntheticImage } from './placeholder.ts';
import {
  MIME_BY_FORMAT,
  sniffImage,
  transformImage,
  type ImageFormat,
} from './transform.ts';
import {
  ImageError,
  MASK_OPERATIONS,
  dimensionsFor,
  isAspectRatio,
  isImageStyle,
  isLocalOperation,
  isResolutionPreset,
  sizeLabel,
  type AspectRatio,
  type EditOperation,
  type ImageStyle,
  type ResolutionPreset,
} from './types.ts';
import {
  deleteImageBlob,
  parseImageDataUrl,
  readImageBlob,
  saveImageBlob,
  toDataUrl,
  keyFor,
} from './store.ts';

// ---------------------------------------------------------------------------
// Public shapes
// ---------------------------------------------------------------------------

export interface PublicImage {
  id: string;
  prompt: string;
  enhanced_prompt: string | null;
  model: string;
  provider: string;
  aspect_ratio: string;
  resolution: string;
  style: string | null;
  format: string;
  width: number;
  height: number;
  parent_image_id: string | null;
  conversation_id: string | null;
  created_at: string;
  /** Same-origin URL for a stored image; null for an unsaved result. */
  url: string | null;
  /** Present only when the image was not stored (guest or save:false). */
  data_url?: string;
  saved: boolean;
  demo: boolean;
}

// ---------------------------------------------------------------------------
// Credentials
// ---------------------------------------------------------------------------

export interface ResolvedCredential {
  support: ProviderImageSupport;
  apiKey: string;
  baseUrl?: string;
  model?: string;
  source: 'request' | 'stored' | 'platform' | 'demo';
}

/** Provider order used when a user has several keys and no explicit choice. */
const PREFERRED_PROVIDERS: readonly string[] = [
  'openai',
  'google',
  'openrouter',
  'together',
  'fireworks',
  'xai',
  'custom',
];

/** Maps a base URL to the provider it clearly belongs to. */
function inferProviderFromBaseUrl(baseUrl: string): string {
  const value = baseUrl.toLowerCase();
  if (value.includes('generativelanguage.googleapis.com')) return 'google';
  if (value.includes('openrouter.ai')) return 'openrouter';
  if (value.includes('api.openai.com')) return 'openai';
  if (value.includes('together.xyz')) return 'together';
  if (value.includes('fireworks.ai')) return 'fireworks';
  if (value.includes('api.x.ai')) return 'xai';
  return 'custom';
}

function headerOf(headers: unknown, name: string): string {
  const bag = headers as Record<string, unknown> | undefined;
  if (bag === undefined || bag === null) return '';
  const wanted = name.toLowerCase();

  for (const [key, value] of Object.entries(bag)) {
    if (key.toLowerCase() !== wanted) continue;
    if (typeof value === 'string') return value.trim();
    if (Array.isArray(value) && typeof value[0] === 'string') return value[0].trim();
  }
  return '';
}

/**
 * Resolves who generates this image.
 *
 * `provider` is the slug the client picked (optional); `model` is a model id
 * override. Both are validated against the adapter table, so an unknown slug is
 * a clear 400 rather than a request to nowhere.
 */
export function resolveImageCredential(input: {
  userId?: string;
  headers?: unknown;
  provider?: string;
  model?: string;
}): ResolvedCredential {
  const headerKey = headerOf(input.headers, 'X-Provider-Key');
  const headerBase = headerOf(input.headers, 'X-Provider-Base-Url');
  const headerModel = headerOf(input.headers, 'X-Provider-Model');

  if (headerKey !== '') {
    const slug =
      input.provider !== undefined && input.provider.trim() !== ''
        ? input.provider.trim().toLowerCase()
        : headerBase !== ''
          ? inferProviderFromBaseUrl(headerBase)
          : 'openai';

    return {
      support: providerImageSupport(slug),
      apiKey: headerKey,
      ...(headerBase !== '' ? { baseUrl: headerBase } : {}),
      ...(headerModel !== '' ? { model: headerModel } : {}),
      source: 'request',
    };
  }

  if (input.provider !== undefined && input.provider.trim() !== '') {
    const explicit = providerImageSupport(input.provider);
    if (explicit.kind === 'unsupported') {
      throw new ImageError('provider_unsupported', `${explicit.label} cannot generate images.`, {
        details: { provider: explicit.slug, note: explicit.note },
      });
    }
    if (input.userId === undefined) {
      throw new ImageError('missing_image_key', 'Add a key for this provider in Settings to generate images.', {
        details: { provider: explicit.slug },
      });
    }
  }

  if (input.userId !== undefined) {
    const keys = getUserProviderKeysByUser(input.userId).filter((key) => key.is_enabled === 1);
    const ordered = [...keys].sort((a, b) => {
      const rank = (slug: string): number => {
        const index = PREFERRED_PROVIDERS.indexOf(slug);
        return index === -1 ? PREFERRED_PROVIDERS.length : index;
      };
      return rank(a.provider_slug) - rank(b.provider_slug);
    });

    for (const key of ordered) {
      if (input.provider !== undefined && input.provider.trim() !== '' && key.provider_slug !== input.provider) {
        continue;
      }
      const support = providerImageSupport(key.provider_slug);
      if (!support.supportsGeneration) continue;

      let apiKey: string;
      try {
        apiKey = decryptApiKey(key.encrypted_api_key);
      } catch {
        continue; // an unreadable key is the key manager's problem, not this request's
      }
      if (apiKey === '') continue;

      return {
        support,
        apiKey,
        ...(key.base_url !== undefined && key.base_url !== null ? { baseUrl: key.base_url } : {}),
        ...(input.model !== undefined && input.model.trim() !== ''
          ? { model: input.model.trim() }
          : {}),
        source: 'stored',
      };
    }

    // An explicitly chosen provider is never silently swapped for a different
    // one: a user who picked OpenAI and holds only a Gemini key is told so.
    if (input.provider !== undefined && input.provider.trim() !== '') {
      const chosen = providerImageSupport(input.provider);
      throw new ImageError(
        'missing_image_key',
        `Add a key for ${chosen.label} in Settings to generate images with it.`,
        { details: { provider: chosen.slug } },
      );
    }
  }

  const platform = config.images;
  if (platform.apiKey !== '') {
    return {
      support: providerImageSupport(platform.provider),
      apiKey: platform.apiKey,
      ...(platform.baseUrl !== '' ? { baseUrl: platform.baseUrl } : {}),
      ...(input.model !== undefined && input.model.trim() !== ''
        ? { model: input.model.trim() }
        : platform.model !== ''
          ? { model: platform.model }
          : {}),
      source: 'platform',
    };
  }

  if (isDemoProvider()) {
    return {
      support: providerImageSupport('custom'),
      apiKey: '',
      source: 'demo',
    };
  }

  throw new ImageError(
    'missing_image_key',
    'Image generation needs a provider key. Add one in Settings → API keys, or sign in to use your own.',
    { details: { providers: PREFERRED_PROVIDERS } },
  );
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

interface ParsedRequestOptions {
  prompt: string;
  count: number;
  aspectRatio: AspectRatio;
  resolution: ResolutionPreset;
  style: ImageStyle;
  enhance: boolean;
}

export function parseGenerationOptions(body: Record<string, unknown>): ParsedRequestOptions {
  const prompt = typeof body['prompt'] === 'string' ? body['prompt'].trim() : '';
  if (prompt === '') throw new ImageError('prompt_required', '"prompt" is required.');
  if (prompt.length > 4000) {
    throw new ImageError('invalid_request', '"prompt" must be at most 4000 characters.');
  }

  const countRaw = body['count'];
  const count =
    countRaw === undefined || countRaw === null
      ? 1
      : typeof countRaw === 'number'
        ? Math.trunc(countRaw)
        : Number.parseInt(String(countRaw), 10);
  if (!Number.isInteger(count) || count < 1 || count > config.images.maxBatch) {
    throw new ImageError(
      'invalid_request',
      `"count" must be an integer between 1 and ${config.images.maxBatch}.`,
    );
  }

  if (body['aspectRatio'] !== undefined && !isAspectRatio(body['aspectRatio'])) {
    throw new ImageError('invalid_request', '"aspectRatio" must be 1:1, 16:9, 9:16, 4:3 or 3:4.');
  }
  if (body['resolution'] !== undefined && !isResolutionPreset(body['resolution'])) {
    throw new ImageError('invalid_request', '"resolution" must be standard, hd or max.');
  }
  if (body['style'] !== undefined && body['style'] !== null && !isImageStyle(body['style'])) {
    throw new ImageError('invalid_request', '"style" is not a known style preset.');
  }

  return {
    prompt,
    count,
    aspectRatio: isAspectRatio(body['aspectRatio']) ? body['aspectRatio'] : '1:1',
    resolution: isResolutionPreset(body['resolution']) ? body['resolution'] : 'hd',
    style: isImageStyle(body['style']) ? body['style'] : 'none',
    enhance: body['enhance'] === true,
  };
}

/** Dimension of a stored/uploaded image, falling back to the requested frame. */
function dimensionsOf(bytes: Uint8Array, fallback: { width: number; height: number }): {
  width: number;
  height: number;
} {
  const info = sniffImage(bytes);
  return info ? { width: info.width, height: info.height } : fallback;
}

/**
 * A display label for a stored image's provider.
 *
 * The row records the model id, not the provider slug, so the label is derived:
 * a vendor-prefixed model (`google/...`) names its provider, the local renderer
 * and transform engine name themselves, and anything else stays honest.
 */
function providerLabelOf(model: string): string {
  if (model === 'demo-renderer') return 'demo';
  if (model === 'local-transform') return 'local';
  return model.includes('/') ? (model.split('/')[0] ?? 'unspecified') : 'unspecified';
}

export function publicImage(
  row: GeneratedImageRecord,
  extras: { url?: string | null; dataUrl?: string; width?: number; height?: number; demo?: boolean } = {},
): PublicImage {
  const bytes = extras.width === undefined || extras.height === undefined ? readImageBlob(row.storage_key) : null;
  const info = bytes === null ? null : sniffImage(bytes);

  return {
    id: row.id,
    prompt: row.prompt,
    enhanced_prompt: row.enhanced_prompt,
    model: row.model_identifier,
    provider: providerLabelOf(row.model_identifier),
    aspect_ratio: row.aspect_ratio,
    resolution: row.resolution,
    style: row.style,
    format: row.format,
    width: extras.width ?? info?.width ?? 0,
    height: extras.height ?? info?.height ?? 0,
    parent_image_id: row.parent_image_id,
    conversation_id: row.conversation_id,
    created_at: row.created_at,
    url: extras.url === undefined ? `/api/images/library/${row.id}/file` : extras.url,
    ...(extras.dataUrl !== undefined ? { data_url: extras.dataUrl } : {}),
    saved: true,
    demo: extras.demo === true,
  };
}

function unsavedImage(result: {
  id: string;
  prompt: string;
  enhancedPrompt: string | null;
  model: string;
  aspectRatio: string;
  resolution: string;
  style: string | null;
  parentImageId: string | null;
  conversationId: string | null;
  dataUrl: string;
  bytes: Uint8Array;
  format: ImageFormat;
  demo: boolean;
}): PublicImage {
  const info = sniffImage(result.bytes);
  return {
    id: result.id,
    prompt: result.prompt,
    enhanced_prompt: result.enhancedPrompt,
    model: result.model,
    provider: result.demo ? 'demo' : providerLabelOf(result.model),
    aspect_ratio: result.aspectRatio,
    resolution: result.resolution,
    style: result.style,
    format: result.format,
    width: info?.width ?? 0,
    height: info?.height ?? 0,
    parent_image_id: result.parentImageId,
    conversation_id: result.conversationId,
    created_at: new Date().toISOString(),
    url: null,
    data_url: result.dataUrl,
    saved: false,
    demo: result.demo,
  };
}

// ---------------------------------------------------------------------------
// Generation
// ---------------------------------------------------------------------------

export interface GenerateImagesInput {
  ownerId: string;
  userId?: string;
  body: Record<string, unknown>;
  headers?: unknown;
  signal?: AbortSignal;
}

export interface GenerateImagesOutcome {
  images: PublicImage[];
  /** The prompt the generator actually received. */
  prompt: string;
  enhanced_prompt: string | null;
  provider: string;
  model: string;
  demo: boolean;
  warnings: string[];
  saved: boolean;
}

async function bytesOfInput(input: { dataUrl?: string; imageId?: string; userId?: string }): Promise<{
  bytes: Uint8Array;
  format: ImageFormat;
  mimeType: string;
}> {
  if (input.imageId !== undefined && input.imageId !== '') {
    if (input.userId === undefined) {
      throw new ImageError('auth_required', 'Sign in to use a library image as a reference.');
    }
    const row = getOwnedImage(input.imageId, input.userId);
    if (!row) throw new ImageError('not_found', 'Image not found.');
    const bytes = readImageBlob(row.storage_key);
    if (!bytes) throw new ImageError('not_found', 'That image file is no longer available.');
    const info = sniffImage(bytes);
    if (!info) throw new ImageError('invalid_image_data', 'The stored image is unreadable.');
    return { bytes, format: info.format, mimeType: MIME_BY_FORMAT[info.format] };
  }

  const parsed = parseImageDataUrl(input.dataUrl);
  return { bytes: parsed.bytes, format: parsed.format, mimeType: parsed.mimeType };
}

/** Runs one generation through the adapter (or the demo renderer). */
async function runGeneration(
  credential: ResolvedCredential,
  request: {
    prompt: string;
    count: number;
    width: number;
    height: number;
    model?: string;
    referenceImages?: ProviderImageInput[];
    signal?: AbortSignal;
  },
): Promise<RawGeneratedImage[]> {
  if (credential.source === 'demo') {
    return Array.from({ length: request.count }, (_, index) => {
      const painted = syntheticImage({
        prompt: request.prompt,
        width: request.width,
        height: request.height,
        seed: `image-${index}`,
      });
      return { bytes: painted.bytes, mimeType: 'image/png', format: 'png' as ImageFormat };
    });
  }

  const providerRequest: ImageProviderRequest = {
    prompt: request.prompt,
    count: request.count,
    width: request.width,
    height: request.height,
    apiKey: credential.apiKey,
    ...(request.model !== undefined ? { model: request.model } : credential.model !== undefined ? { model: credential.model } : {}),
    ...(credential.baseUrl !== undefined ? { baseUrl: credential.baseUrl } : {}),
    ...(request.referenceImages !== undefined ? { referenceImages: request.referenceImages } : {}),
    ...(request.signal !== undefined ? { signal: request.signal } : {}),
  };

  return generateWithProvider(credential.support, providerRequest);
}

/**
 * Generates one or more images and stores them for a signed-in account.
 *
 * `referenceImageId` / `referenceDataUrl` make this reference-guided generation:
 * the image is passed to the provider alongside the prompt, which is how
 * "keep this character, new scene" and image variations work.
 */
export async function generateImages(input: GenerateImagesInput): Promise<GenerateImagesOutcome> {
  if (!config.featureFlags.imageGeneration) {
    throw new ImageError('feature_disabled', 'Image generation is disabled on this deployment.');
  }

  const body = input.body;
  const options = parseGenerationOptions(body);
  assertImageGenerationModel(
    typeof body['model'] === 'string' ? body['model'] : undefined,
    input.userId,
  );
  const credential = resolveImageCredential({
    ...(input.userId !== undefined ? { userId: input.userId } : {}),
    headers: input.headers,
    ...(typeof body['provider'] === 'string' && body['provider'] !== ''
      ? { provider: body['provider'] }
      : {}),
    ...(typeof body['model'] === 'string' && body['model'] !== '' ? { model: body['model'] } : {}),
  });

  // A guest's result is returned but not kept: there is no user row to own it.
  // An explicit `save: false` lets a signed-in caller do the same (a preview).
  const save = input.userId !== undefined && body['save'] !== false;
  const warnings: string[] = [];

  const { width, height } = dimensionsFor(options.aspectRatio, options.resolution);

  let prompt = options.prompt;
  let enhancedPrompt: string | null = null;
  if (options.enhance) {
    const enhancement = await enhanceImagePrompt({
      prompt: options.prompt,
      style: options.style,
      ratio: options.aspectRatio,
      ...(typeof body['model'] === 'string' && body['model'] !== '' ? { model: body['model'] } : {}),
      ...(input.userId !== undefined ? { userId: input.userId } : {}),
      headers: input.headers,
      ...(input.signal !== undefined ? { signal: input.signal } : {}),
    });
    prompt = enhancement.prompt;
    enhancedPrompt = enhancement.prompt;
    if (enhancement.warning !== undefined) warnings.push(enhancement.warning);
  } else {
    const suffix = styleSuffix(options.style);
    if (suffix !== '') prompt = `${prompt}, ${suffix}`;
  }

  const referenceId = typeof body['referenceImageId'] === 'string' ? body['referenceImageId'] : '';
  const referenceDataUrl = typeof body['referenceImageDataUrl'] === 'string'
    ? body['referenceImageDataUrl']
    : '';
  let referenceImages: ProviderImageInput[] | undefined;
  let parentImageId: string | null =
    typeof body['parentImageId'] === 'string' && body['parentImageId'] !== ''
      ? body['parentImageId']
      : null;

  if (referenceId !== '' || referenceDataUrl !== '') {
    const reference = await bytesOfInput({
      ...(referenceId !== '' ? { imageId: referenceId } : {}),
      ...(referenceDataUrl !== '' ? { dataUrl: referenceDataUrl } : {}),
      ...(input.userId !== undefined ? { userId: input.userId } : {}),
    });
    referenceImages = [{ mimeType: reference.mimeType, bytes: reference.bytes }];
    if (parentImageId === null && referenceId !== '') parentImageId = referenceId;
  }

  const generated = await runGeneration(credential, {
    prompt,
    count: options.count,
    width,
    height,
    ...(typeof body['model'] === 'string' && body['model'] !== '' ? { model: body['model'] } : {}),
    ...(referenceImages !== undefined ? { referenceImages } : {}),
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
  });

  const model =
    typeof body['model'] === 'string' && body['model'] !== ''
      ? body['model']
      : credential.model ?? credential.support.defaultModel ?? 'demo-renderer';

  const conversationId =
    typeof body['conversationId'] === 'string' && body['conversationId'] !== ''
      ? body['conversationId']
      : null;

  const images: PublicImage[] = generated.map((result) => {
    const id = randomUUID();

    if (!save || input.userId === undefined) {
      return unsavedImage({
        id,
        prompt,
        enhancedPrompt,
        model,
        aspectRatio: options.aspectRatio,
        resolution: sizeLabel(width, height),
        style: options.style === 'none' ? null : options.style,
        parentImageId,
        conversationId,
        dataUrl: toDataUrl(result.bytes, result.mimeType),
        bytes: result.bytes,
        format: result.format,
        demo: credential.source === 'demo',
      });
    }

    const storageKey = saveImageBlob(id, result.bytes, result.format);
    const row = createImageRecord({
      id,
      userId: input.userId,
      conversationId,
      parentImageId,
      prompt,
      enhancedPrompt,
      modelIdentifier: credential.source === 'demo' ? 'demo-renderer' : model,
      aspectRatio: options.aspectRatio,
      resolution: sizeLabel(width, height),
      style: options.style === 'none' ? null : options.style,
      storageKey,
      format: result.format,
    });

    const info = sniffImage(result.bytes);
    return publicImage(row, {
      ...(info ? { width: info.width, height: info.height } : {}),
      demo: credential.source === 'demo',
    });
  });

  return {
    images,
    prompt,
    enhanced_prompt: enhancedPrompt,
    provider: credential.source === 'demo' ? 'demo' : credential.support.slug,
    model: credential.source === 'demo' ? 'demo-renderer' : model,
    demo: credential.source === 'demo',
    warnings,
    saved: save,
  };
}

/** Generates further images from an existing one, keeping the lineage. */
export async function createVariations(input: {
  userId?: string;
  imageId: string;
  body: Record<string, unknown>;
  headers?: unknown;
  signal?: AbortSignal;
}): Promise<GenerateImagesOutcome> {
  if (input.userId === undefined) {
    throw new ImageError('auth_required', 'Sign in to make variations of a library image.');
  }
  const parent = getOwnedImage(input.imageId, input.userId);
  if (!parent) throw new ImageError('not_found', 'Image not found.');

  const extra = typeof input.body['prompt'] === 'string' ? input.body['prompt'].trim() : '';

  return generateImages({
    ownerId: input.userId,
    userId: input.userId,
    headers: input.headers,
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
    body: {
      ...input.body,
      prompt: extra !== '' ? extra : parent.prompt,
      referenceImageId: parent.id,
      parentImageId: parent.id,
      enhance: false,
      save: true,
    },
  });
}

// ---------------------------------------------------------------------------
// Editing
// ---------------------------------------------------------------------------

export interface EditOutcome {
  image: PublicImage;
  operation: EditOperation;
  parent_image_id: string | null;
  warnings: string[];
}

function parseCrop(value: unknown): { x: number; y: number; width: number; height: number } {
  const bag = (typeof value === 'object' && value !== null ? value : {}) as Record<string, unknown>;
  const number = (raw: unknown): number => {
    const parsed = typeof raw === 'number' ? raw : Number.parseFloat(String(raw ?? ''));
    if (!Number.isFinite(parsed)) {
      throw new ImageError('invalid_request', 'A crop needs numeric x, y, width and height.');
    }
    return parsed;
  };
  return {
    x: number(bag['x']),
    y: number(bag['y']),
    width: number(bag['width']),
    height: number(bag['height']),
  };
}

/**
 * Applies an edit and records it as a new version.
 *
 * Local operations (crop, resize, convert, store) never touch a vendor. Provider
 * operations send the source image — and the mask, when the operation needs one —
 * to whichever provider the caller's credential resolves to.
 */
export async function editImage(input: {
  userId?: string;
  body: Record<string, unknown>;
  headers?: unknown;
  signal?: AbortSignal;
}): Promise<EditOutcome> {
  if (!config.featureFlags.imageGeneration) {
    throw new ImageError('feature_disabled', 'Image editing is disabled on this deployment.');
  }

  const body = input.body;
  const operationRaw = body['operation'];
  if (typeof operationRaw !== 'string' || !isEditOperationName(operationRaw)) {
    throw new ImageError('invalid_request', `"operation" must be one of ${EDIT_OPERATION_NAMES}.`);
  }
  const operation = operationRaw as EditOperation;

  const sourceId = typeof body['image_id'] === 'string' ? body['image_id'] : '';
  const sourceDataUrl = typeof body['image_data_url'] === 'string' ? body['image_data_url'] : '';
  if (sourceId === '' && sourceDataUrl === '') {
    throw new ImageError('image_required', 'Editing needs "image_id" or "image_data_url".');
  }

  let parent: GeneratedImageRecord | undefined;
  if (sourceId !== '') {
    if (input.userId === undefined) {
      throw new ImageError('auth_required', 'Sign in to edit a library image.');
    }
    parent = getOwnedImage(sourceId, input.userId);
    if (!parent) throw new ImageError('not_found', 'Image not found.');
  }

  const source = await bytesOfInput({
    ...(sourceId !== '' ? { imageId: sourceId } : {}),
    ...(sourceDataUrl !== '' ? { dataUrl: sourceDataUrl } : {}),
    ...(input.userId !== undefined ? { userId: input.userId } : {}),
  });
  const sourceInfo = sniffImage(source.bytes);
  if (!sourceInfo) throw new ImageError('invalid_image_data', 'The source image is unreadable.');

  const prompt = typeof body['prompt'] === 'string' ? body['prompt'].trim() : '';
  const maskRaw = typeof body['mask_data_url'] === 'string' ? body['mask_data_url'] : '';
  if (MASK_OPERATIONS.includes(operation) && maskRaw === '') {
    throw new ImageError('mask_required', `${operation.replace(/_/g, ' ')} needs a mask of the area to change.`);
  }

  // Same rule as generation: an account is needed to keep a version, and a
  // guest still receives the edited bytes so the studio works without signing in.
  const save = input.userId !== undefined && body['save'] !== false;
  const warnings: string[] = [];

  let resultBytes: Uint8Array = source.bytes;
  let resultFormat: ImageFormat = source.format;

  if (isLocalOperation(operation)) {
    if (operation === 'store') {
      // The browser did the pixel work (canvas handles JPEG and WebP); the
      // server's job is to validate and keep exactly those bytes.
      resultBytes = source.bytes;
      resultFormat = source.format;
    } else if (operation === 'crop') {
      const cropped = transformImage(source.bytes, { crop: parseCrop(body['crop']) });
      resultBytes = cropped.bytes;
      resultFormat = cropped.format;
    } else if (operation === 'resize') {
      const width = Number.parseInt(String(body['width'] ?? ''), 10);
      const height = Number.parseInt(String(body['height'] ?? ''), 10);
      if (!Number.isInteger(width) || !Number.isInteger(height) || width < 1 || height < 1) {
        throw new ImageError('invalid_request', 'A resize needs positive integer "width" and "height".');
      }
      const resized = transformImage(source.bytes, { resize: { width, height } });
      resultBytes = resized.bytes;
      resultFormat = resized.format;
    } else {
      const format = typeof body['format'] === 'string' ? body['format'].toLowerCase() : 'png';
      if (format !== 'png' && format !== 'jpeg' && format !== 'jpg' && format !== 'webp') {
        throw new ImageError('invalid_request', '"format" must be png, jpg or webp.');
      }
      // Server-side encoding exists for PNG only. Asking for JPEG or WebP here
      // is answered with a named error that points at the canvas path, rather
      // than a PNG that claims to be something else.
      const target = format === 'jpg' ? 'jpeg' : format;
      const converted = transformImage(source.bytes, {
        format: target as 'png' | 'jpeg' | 'webp',
      });
      resultBytes = converted.bytes;
      resultFormat = converted.format;
    }
  } else {
    assertImageGenerationModel(
      typeof body['model'] === 'string' ? body['model'] : undefined,
      input.userId,
    );
    if (sourceId === '' && sourceInfo.format === 'gif') {
      throw new ImageError('unsupported_format', 'GIF cannot be sent to an image editing model.');
    }

    const credential = resolveImageCredential({
      ...(input.userId !== undefined ? { userId: input.userId } : {}),
      headers: input.headers,
      ...(typeof body['provider'] === 'string' && body['provider'] !== ''
        ? { provider: body['provider'] }
        : {}),
      ...(typeof body['model'] === 'string' && body['model'] !== '' ? { model: body['model'] } : {}),
    });

    if (credential.source === 'demo') {
      // Offline mode still has to show the whole versioning flow, so the edit is
      // a deterministic re-render of the source dimensions.
      const painted = syntheticImage({
        prompt: `${parent?.prompt ?? prompt}|${operation}`,
        width: sourceInfo.width,
        height: sourceInfo.height,
        seed: operation,
      });
      resultBytes = painted.bytes;
      resultFormat = 'png';
      warnings.push('Offline mode: the edit was rendered locally instead of by an image model.');
    } else {
      const instructions = operationInstruction(operation, prompt);

      const mask = maskRaw !== '' ? parseImageDataUrl(maskRaw) : undefined;
      const request: ImageProviderRequest = {
        prompt: instructions,
        count: 1,
        width: sourceInfo.width,
        height: sourceInfo.height,
        apiKey: credential.apiKey,
        ...(credential.model !== undefined ? { model: credential.model } : {}),
        ...(credential.baseUrl !== undefined ? { baseUrl: credential.baseUrl } : {}),
        referenceImages: [{ mimeType: source.mimeType, bytes: source.bytes }],
        ...(mask !== undefined ? { mask: { mimeType: mask.mimeType, bytes: mask.bytes } } : {}),
        ...(input.signal !== undefined ? { signal: input.signal } : {}),
      };

      const edited = await editWithProvider(credential.support, request, operation);
      const first = edited[0];
      if (!first) throw new ImageError('upstream_error', 'The provider returned no edited image.', { status: 502 });
      resultBytes = first.bytes;
      resultFormat = first.format;
    }
  }

  const parentImageId = parent?.id ?? null;
  const promptForRow = prompt !== '' ? prompt : (parent?.prompt ?? `${operation} edit`);
  const aspectRatio = parent?.aspect_ratio ?? aspectFor(sourceInfo.width, sourceInfo.height);
  const info = sniffImage(resultBytes);

  if (!save || input.userId === undefined) {
    return {
      image: unsavedImage({
        id: randomUUID(),
        prompt: promptForRow,
        enhancedPrompt: null,
        model: parent?.model_identifier ?? 'local-transform',
        aspectRatio,
        resolution: sizeLabel(info?.width ?? sourceInfo.width, info?.height ?? sourceInfo.height),
        style: parent?.style ?? null,
        parentImageId,
        conversationId: parent?.conversation_id ?? null,
        dataUrl: toDataUrl(resultBytes, MIME_BY_FORMAT[resultFormat]),
        bytes: resultBytes,
        format: resultFormat,
        demo: false,
      }),
      operation,
      parent_image_id: parentImageId,
      warnings,
    };
  }

  const id = randomUUID();
  const storageKey = saveImageBlob(id, resultBytes, resultFormat);
  const row = createImageRecord({
    id,
    userId: input.userId,
    conversationId: parent?.conversation_id ?? null,
    parentImageId,
    prompt: promptForRow,
    modelIdentifier: isLocalOperation(operation) ? 'local-transform' : (parent?.model_identifier ?? 'image-model'),
    aspectRatio,
    resolution: sizeLabel(info?.width ?? sourceInfo.width, info?.height ?? sourceInfo.height),
    style: parent?.style ?? null,
    // A mask is kept as a marker only; the full data URL is neither needed nor
    // durable, and storing it would bloat every row.
    maskDataUrl: maskRaw !== '' ? 'masked' : null,
    storageKey,
    format: resultFormat,
  });

  return {
    image: publicImage(row, {
      ...(info ? { width: info.width, height: info.height } : {}),
      url: `/api/images/library/${row.id}/file`,
    }),
    operation,
    parent_image_id: parentImageId,
    warnings,
  };
}

const EDIT_OPERATION_NAMES = [
  'edit',
  'inpaint',
  'outpaint',
  'background_removal',
  'object_removal',
  'object_replace',
  'enhance',
  'upscale',
  'style',
  'crop',
  'resize',
  'convert',
  'store',
].join(', ');

function isEditOperationName(value: string): boolean {
  return EDIT_OPERATION_NAMES.split(', ').includes(value);
}

function aspectFor(width: number, height: number): string {
  const ratio = width / height;
  const candidates: { label: string; value: number }[] = [
    { label: '1:1', value: 1 },
    { label: '16:9', value: 16 / 9 },
    { label: '9:16', value: 9 / 16 },
    { label: '4:3', value: 4 / 3 },
    { label: '3:4', value: 3 / 4 },
  ];
  let best = candidates[0];
  if (!best) return '1:1';
  for (const candidate of candidates) {
    if (Math.abs(candidate.value - ratio) < Math.abs(best.value - ratio)) best = candidate;
  }
  return best.label;
}

// ---------------------------------------------------------------------------
// Library
// ---------------------------------------------------------------------------

export function listLibrary(input: {
  userId: string;
  query?: string;
  limit?: number;
  offset?: number;
}): { images: PublicImage[]; total: number } {
  const rows = listOwnedImages({
    userId: input.userId,
    ...(input.query !== undefined ? { query: input.query } : {}),
    ...(input.limit !== undefined ? { limit: input.limit } : {}),
    ...(input.offset !== undefined ? { offset: input.offset } : {}),
  });

  return {
    images: rows.map((row) => publicImage(row)),
    // The full count, not this page's length, so pagination is honest.
    total: countOwnedImages({
      userId: input.userId,
      ...(input.query !== undefined ? { query: input.query } : {}),
    }),
  };
}

export function readLibraryImage(input: { userId: string | undefined; id: string }): {
  row: GeneratedImageRecord;
  bytes: Uint8Array;
  mimeType: string;
  width: number;
  height: number;
} {
  if (input.userId === undefined) {
    throw new ImageError('auth_required', 'Sign in to open your image library.');
  }
  const row = getOwnedImage(input.id, input.userId);
  if (!row) throw new ImageError('not_found', 'Image not found.');

  const bytes = readImageBlob(row.storage_key);
  if (!bytes) throw new ImageError('not_found', 'That image file is no longer available.');
  const info = sniffImage(bytes);
  if (!info) throw new ImageError('invalid_image_data', 'The stored image is unreadable.');

  return { row, bytes, mimeType: MIME_BY_FORMAT[info.format], width: info.width, height: info.height };
}

export function imageDetail(input: { userId: string | undefined; id: string }): {
  image: PublicImage;
  data_url: string;
  versions: PublicImage[];
} {
  const opened = readLibraryImage(input);
  return {
    image: publicImage(opened.row, { width: opened.width, height: opened.height }),
    data_url: toDataUrl(opened.bytes, opened.mimeType),
    versions:
      input.userId === undefined
        ? []
        : listOwnedVersions(opened.row.id, input.userId).map((row) => publicImage(row)),
  };
}

export function imageVersions(input: { userId: string | undefined; id: string }): PublicImage[] {
  if (input.userId === undefined) {
    throw new ImageError('auth_required', 'Sign in to see image versions.');
  }
  const row = getOwnedImage(input.id, input.userId);
  if (!row) throw new ImageError('not_found', 'Image not found.');
  return listOwnedVersions(row.id, input.userId).map((version) => publicImage(version));
}

export function deleteLibraryImage(input: { userId: string | undefined; id: string }): void {
  if (input.userId === undefined) {
    throw new ImageError('auth_required', 'Sign in to delete a library image.');
  }
  const row = getOwnedImage(input.id, input.userId);
  if (!row) throw new ImageError('not_found', 'Image not found.');

  deleteOwnedImage(row.id, input.userId);
  deleteImageBlob(row.storage_key);
}

/** Exposed for tests that need the on-disk key of a fresh id. */
export const storageKeyFor = keyFor;

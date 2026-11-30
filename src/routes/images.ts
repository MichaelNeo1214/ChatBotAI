/**
 * Image generation, editing, understanding and library.
 *
 *   POST /api/images/generate            text-to-image (and reference-guided)
 *   POST /api/images/variations          more images from an existing one
 *   POST /api/images/edit                model edits and local transforms
 *   POST /api/images/transform           deterministic crop / resize / convert
 *   POST /api/images/enhance-prompt      prompt refinement only
 *   POST /api/images/vision              image understanding, mode by mode
 *
 *   GET    /api/images/capabilities      what the selected models can do
 *   GET    /api/images/library           the caller's image library (searchable)
 *   GET    /api/images/history           generation history (newest first)
 *   GET    /api/images/library/:id       metadata, data URL and versions
 *   GET    /api/images/library/:id/file  the stored bytes
 *   GET    /api/images/library/:id/versions
 *   DELETE /api/images/library/:id
 *
 * Generation works for a guest (the result is returned but not kept), because
 * chat itself works without an account. Anything that touches the library needs
 * a session: `generated_images` is owned by a user row.
 */

import { Router } from 'express';
import type { Request } from 'express';
import { config } from '../config.ts';
import { listCatalogModels } from '../providers/catalog.ts';
import { HttpError, badRequest, notFound } from '../middleware/errors.ts';
import { rateLimit } from '../middleware/rate-limit.ts';
import { assertImageQuota } from '../services/billing/quota.ts';
import { imageCapabilityReport } from '../services/images/capabilities.ts';
import {
  createVariations,
  deleteLibraryImage,
  editImage,
  generateImages,
  imageDetail,
  imageVersions,
  listLibrary,
  readLibraryImage,
} from '../services/images/library.ts';
import { providerImageSupportList } from '../services/images/adapters.ts';
import { enhanceImagePrompt } from '../services/images/prompt.ts';
import { transformImage } from '../services/images/transform.ts';
import { parseImageDataUrl, toDataUrl } from '../services/images/store.ts';
import {
  ImageError,
  MAX_VISION_IMAGES,
  dimensionsFor,
  isAspectRatio,
  isImageStyle,
  isResolutionPreset,
  isVisionMode,
} from '../services/images/types.ts';
import { analyseImages } from '../services/images/vision.ts';
import { recordActivity } from '../services/activity.ts';

export const imagesRouter = Router();

const limited = (max: number, message: string) =>
  rateLimit({
    windowMs: 60_000,
    max,
    key: (req) => `images:${req.ownerId}`,
    message,
    code: 'rate_limited',
  });

const generateLimiter = limited(10, 'You are generating images too quickly. Please wait a moment.');
const editLimiter = limited(20, 'You are editing images too quickly. Please wait a moment.');
const visionLimiter = limited(20, 'You are sending images too quickly. Please wait a moment.');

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

function positiveInt(value: unknown, field: string, max: number): number | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  const parsed = typeof value === 'number' ? value : Number.parseInt(String(value), 10);
  if (!Number.isInteger(parsed) || parsed <= 0 || parsed > max) {
    throw badRequest(`"${field}" must be an integer between 1 and ${max}`);
  }
  return parsed;
}

/** Turns any slice error into the HTTP shape the client already understands. */
function rethrow(error: unknown): never {
  if (error instanceof ImageError) {
    throw new HttpError(error.status, error.message, {
      code: error.code,
      ...(error.details !== undefined ? { extra: error.details } : {}),
    });
  }
  throw error;
}

// ---------------------------------------------------------------------------
// Capabilities
// ---------------------------------------------------------------------------

imagesRouter.get('/capabilities', (req, res, next) => {
  try {
    const models = listCatalogModels(req.userId);
    res.json({
      capabilities: imageCapabilityReport(models),
      providers: providerImageSupportList().map((support) => ({
        slug: support.slug,
        label: support.label,
        supports_generation: support.supportsGeneration,
        supports_editing: support.supportsEditing,
        supports_inpainting: support.supportsInpainting,
        supports_vision: support.supportsVision,
        note: support.note,
      })),
      options: {
        aspect_ratios: ['1:1', '16:9', '9:16', '4:3', '3:4'],
        resolutions: ['standard', 'hd', 'max'],
        styles: [
          'none',
          'photographic',
          'illustration',
          'digital-art',
          'watercolor',
          'three-d',
          'anime',
          'minimal',
          'cinematic',
        ],
        max_batch: config.images.maxBatch,
        max_vision_images: MAX_VISION_IMAGES,
        available: config.featureFlags.imageGeneration,
      },
    });
  } catch (error) {
    next(error);
  }
});

// ---------------------------------------------------------------------------
// Generation
// ---------------------------------------------------------------------------

imagesRouter.post('/generate', generateLimiter, async (req, res, next) => {
  try {
    if (req.userId !== undefined) {
      const requested = (req.body as Record<string, unknown> | undefined)?.['count'];
      const count =
        typeof requested === 'number' && Number.isInteger(requested) && requested > 0
          ? Math.min(requested, 4)
          : 1;
      assertImageQuota(req.userId, count);
    }
    const outcome = await generateImages({
      ownerId: req.ownerId,
      ...(req.userId !== undefined ? { userId: req.userId } : {}),
      body: bodyOf(req),
      headers: req.headers,
    });

    // Activity Center (Section 19.2): a saved generation is real work that
    // happened. A guest generation is saved nowhere and has no feed to write to.
    if (req.userId !== undefined && outcome.saved) {
      recordActivity({
        userId: req.userId,
        type: 'image_generation',
        title: `Image generated: ${outcome.prompt.slice(0, 80)}`,
        status: 'completed',
        entityType: 'image',
        entityId: outcome.images[0]?.id,
        actionUrl: '/images',
        metadata: { model: outcome.model, count: outcome.images.length },
      });
    }

    res.json({
      images: outcome.images,
      prompt: outcome.prompt,
      enhanced_prompt: outcome.enhanced_prompt,
      provider: outcome.provider,
      model: outcome.model,
      demo: outcome.demo,
      saved: outcome.saved,
      warnings: outcome.warnings,
    });
  } catch (error) {
    try {
      rethrow(error);
    } catch (mapped) {
      next(mapped);
    }
  }
});

imagesRouter.post('/variations', generateLimiter, async (req, res, next) => {
  try {
    const body = bodyOf(req);
    const imageId = typeof body['image_id'] === 'string' ? body['image_id'].trim() : '';
    if (imageId === '') throw badRequest('"image_id" is required');

    const outcome = await createVariations({
      ...(req.userId !== undefined ? { userId: req.userId } : {}),
      imageId,
      body: {
        ...body,
        count: positiveInt(body['count'], 'count', config.images.maxBatch) ?? 2,
      },
      headers: req.headers,
    });

    res.json({
      images: outcome.images,
      prompt: outcome.prompt,
      enhanced_prompt: outcome.enhanced_prompt,
      provider: outcome.provider,
      model: outcome.model,
      demo: outcome.demo,
      saved: outcome.saved,
      warnings: outcome.warnings,
    });
  } catch (error) {
    try {
      rethrow(error);
    } catch (mapped) {
      next(mapped);
    }
  }
});

imagesRouter.post('/enhance-prompt', generateLimiter, async (req, res, next) => {
  try {
    const body = bodyOf(req);
    const prompt = typeof body['prompt'] === 'string' ? body['prompt'].trim() : '';
    if (prompt === '') throw badRequest('"prompt" is required');

    const outcome = await enhanceImagePrompt({
      prompt,
      ...(isImageStyle(body['style']) ? { style: body['style'] } : {}),
      ratio: isAspectRatio(body['aspectRatio']) ? body['aspectRatio'] : '1:1',
      ...(typeof body['model'] === 'string' && body['model'] !== '' ? { model: body['model'] } : {}),
      ...(req.userId !== undefined ? { userId: req.userId } : {}),
      headers: req.headers,
    });

    res.json({
      prompt: outcome.prompt,
      enhanced: outcome.enhanced,
      source: outcome.source,
      ...(outcome.warning !== undefined ? { warning: outcome.warning } : {}),
    });
  } catch (error) {
    try {
      rethrow(error);
    } catch (mapped) {
      next(mapped);
    }
  }
});

// ---------------------------------------------------------------------------
// Editing
// ---------------------------------------------------------------------------

imagesRouter.post('/edit', editLimiter, async (req, res, next) => {
  try {
    const outcome = await editImage({
      ...(req.userId !== undefined ? { userId: req.userId } : {}),
      body: bodyOf(req),
      headers: req.headers,
    });

    res.json({
      image: outcome.image,
      operation: outcome.operation,
      parent_image_id: outcome.parent_image_id,
      warnings: outcome.warnings,
    });
  } catch (error) {
    try {
      rethrow(error);
    } catch (mapped) {
      next(mapped);
    }
  }
});

/**
 * Deterministic transform endpoint.
 *
 * Nothing is persisted unless `save` is true and the caller is signed in, so the
 * studio can preview a crop without creating a version.
 */
imagesRouter.post('/transform', editLimiter, (req, res, next) => {
  try {
    const body = bodyOf(req);
    const parsed = parseImageDataUrl(body['image_data_url'], {
      maxBytes: config.images.maxUploadBytes,
    });

    const cropRaw = body['crop'];
    const crop =
      typeof cropRaw === 'object' && cropRaw !== null
        ? {
            x: Number((cropRaw as Record<string, unknown>)['x'] ?? 0),
            y: Number((cropRaw as Record<string, unknown>)['y'] ?? 0),
            width: Number((cropRaw as Record<string, unknown>)['width'] ?? parsed.width),
            height: Number((cropRaw as Record<string, unknown>)['height'] ?? parsed.height),
          }
        : undefined;

    const resizeRaw = body['resize'];
    const resize =
      typeof resizeRaw === 'object' && resizeRaw !== null
        ? {
            width: Number((resizeRaw as Record<string, unknown>)['width']),
            height: Number((resizeRaw as Record<string, unknown>)['height']),
          }
        : undefined;

    const formatRaw = typeof body['format'] === 'string' ? body['format'].toLowerCase() : 'png';
    if (formatRaw !== 'png' && formatRaw !== 'jpeg' && formatRaw !== 'jpg' && formatRaw !== 'webp') {
      throw badRequest('"format" must be png, jpg or webp');
    }

    const result = transformImage(parsed.bytes, {
      ...(crop !== undefined ? { crop } : {}),
      ...(resize !== undefined ? { resize } : {}),
      ...(formatRaw !== 'png' ? { format: formatRaw === 'jpg' ? 'jpeg' : (formatRaw as 'jpeg' | 'webp') } : {}),
    });

    res.json({
      image: {
        data_url: toDataUrl(result.bytes, 'image/png'),
        format: result.format,
        width: result.width,
        height: result.height,
        bytes: result.bytes.length,
      },
      source: { format: parsed.format, width: parsed.width, height: parsed.height },
    });
  } catch (error) {
    try {
      rethrow(error);
    } catch (mapped) {
      next(mapped);
    }
  }
});

// ---------------------------------------------------------------------------
// Vision
// ---------------------------------------------------------------------------

imagesRouter.post('/vision', visionLimiter, async (req, res, next) => {
  try {
    const body = bodyOf(req);
    const rawImages = body['images'];

    let images: string[] = [];
    if (typeof body['image_data_url'] === 'string' && body['image_data_url'] !== '') {
      images = [body['image_data_url']];
    }
    if (Array.isArray(rawImages)) {
      images = rawImages.filter((entry): entry is string => typeof entry === 'string');
    }
    if (images.length === 0) throw badRequest('Attach at least one image to analyse');

    const modeRaw = body['mode'];
    if (modeRaw !== undefined && !isVisionMode(modeRaw)) {
      throw badRequest('"mode" is not a known vision mode');
    }

    const outcome = await analyseImages({
      mode: isVisionMode(modeRaw) ? modeRaw : 'general',
      question: typeof body['question'] === 'string' ? body['question'] : '',
      images,
      ...(typeof body['model'] === 'string' && body['model'] !== '' ? { model: body['model'] } : {}),
      ...(req.userId !== undefined ? { userId: req.userId } : {}),
      headers: req.headers,
    });

    res.setHeader('Cache-Control', 'private, no-store');
    res.json(outcome);
  } catch (error) {
    try {
      rethrow(error);
    } catch (mapped) {
      next(mapped);
    }
  }
});

// ---------------------------------------------------------------------------
// Library
// ---------------------------------------------------------------------------

function requireUserId(req: Request): string {
  if (req.userId === undefined) {
    throw new HttpError(401, 'Sign in to open your image library.', { code: 'auth_required' });
  }
  return req.userId;
}

imagesRouter.get('/library', (req, res, next) => {
  try {
    const userId = requireUserId(req);
    const query = typeof req.query['q'] === 'string' ? req.query['q'] : undefined;
    const limit = positiveInt(req.query['limit'], 'limit', 200) ?? 50;
    const offset = positiveInt(req.query['offset'], 'offset', 100_000) ?? 0;

    const result = listLibrary({
      userId,
      ...(query !== undefined ? { query } : {}),
      limit,
      offset,
    });

    res.setHeader('Cache-Control', 'private, no-store');
    res.json({
      images: result.images,
      total: result.total,
      limit,
      offset,
      options: {
        styles: ['none', 'photographic', 'illustration', 'digital-art', 'watercolor', 'three-d', 'anime', 'minimal', 'cinematic'],
        aspect_ratios: ['1:1', '16:9', '9:16', '4:3', '3:4'],
        resolutions: ['standard', 'hd', 'max'],
        max_batch: config.images.maxBatch,
      },
    });
  } catch (error) {
    next(error);
  }
});

imagesRouter.get('/history', (req, res, next) => {
  try {
    const userId = requireUserId(req);
    const limit = positiveInt(req.query['limit'], 'limit', 200) ?? 50;
    const result = listLibrary({ userId, limit, offset: 0 });
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({ history: result.images, total: result.total });
  } catch (error) {
    next(error);
  }
});

imagesRouter.get('/library/:id', (req, res, next) => {
  try {
    const detail = imageDetail({ userId: requireUserId(req), id: paramOf(req, 'id') });
    res.setHeader('Cache-Control', 'private, no-store');
    res.json(detail);
  } catch (error) {
    try {
      rethrow(error);
    } catch (mapped) {
      next(mapped);
    }
  }
});

imagesRouter.get('/library/:id/versions', (req, res, next) => {
  try {
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({ versions: imageVersions({ userId: requireUserId(req), id: paramOf(req, 'id') }) });
  } catch (error) {
    try {
      rethrow(error);
    } catch (mapped) {
      next(mapped);
    }
  }
});

imagesRouter.get('/library/:id/file', (req, res, next) => {
  try {
    const opened = readLibraryImage({ userId: requireUserId(req), id: paramOf(req, 'id') });

    res.setHeader('Content-Type', opened.mimeType);
    res.setHeader('Content-Length', String(opened.bytes.length));
    // Per-account content: a shared cache must never hold it.
    res.setHeader('Cache-Control', 'private, max-age=300');
    res.setHeader('Content-Disposition', 'inline');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.status(200).end(Buffer.from(opened.bytes));
  } catch (error) {
    try {
      rethrow(error);
    } catch (mapped) {
      next(mapped);
    }
  }
});

imagesRouter.delete('/library/:id', (req, res, next) => {
  try {
    deleteLibraryImage({ userId: requireUserId(req), id: paramOf(req, 'id') });
    res.status(204).end();
  } catch (error) {
    try {
      rethrow(error);
    } catch (mapped) {
      next(mapped);
    }
  }
});

/** Dimensions helper used by the client to preview a frame before generating. */
imagesRouter.get('/frame', (req, res) => {
  const ratio = req.query['aspectRatio'];
  const resolution = req.query['resolution'];
  const frame = dimensionsFor(
    isAspectRatio(ratio) ? ratio : '1:1',
    isResolutionPreset(resolution) ? resolution : 'hd',
  );
  res.json({ width: frame.width, height: frame.height });
});


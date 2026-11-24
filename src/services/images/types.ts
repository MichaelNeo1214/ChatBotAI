/**
 * Shared vocabulary for image generation, editing and understanding.
 *
 * Image generation and image understanding are separate capabilities with
 * separate credentials and separate endpoints. Nothing here treats one as a
 * proxy for the other: `supports_image_gen` describes a model that can *produce*
 * pixels, `supports_vision` describes a model that can *read* them.
 */

/** Aspect ratios the UI offers. Every adapter maps these to its own size field. */
export const ASPECT_RATIOS = ['1:1', '16:9', '9:16', '4:3', '3:4'] as const;
export type AspectRatio = (typeof ASPECT_RATIOS)[number];

/** Long-edge pixel budgets, exposed as friendly names. */
export const RESOLUTION_PRESETS = ['standard', 'hd', 'max'] as const;
export type ResolutionPreset = (typeof RESOLUTION_PRESETS)[number];

export const RESOLUTION_LONG_EDGE: Readonly<Record<ResolutionPreset, number>> = {
  standard: 768,
  hd: 1024,
  max: 1536,
};

/** Style presets appended to the prompt, or sent as a vendor style field. */
export const IMAGE_STYLES = [
  'none',
  'photographic',
  'illustration',
  'digital-art',
  'watercolor',
  'three-d',
  'anime',
  'minimal',
  'cinematic',
] as const;
export type ImageStyle = (typeof IMAGE_STYLES)[number];

export const STYLE_HINTS: Readonly<Record<ImageStyle, string>> = {
  none: '',
  photographic: 'photorealistic photograph, natural lighting, sharp focus, 35mm lens',
  illustration: 'clean editorial illustration, flat shading, confident linework',
  'digital-art': 'polished digital art, dramatic rim light, rich colour grading',
  watercolor: 'soft watercolour painting, visible paper grain, gentle washes',
  'three-d': '3D render, soft global illumination, matte materials, depth of field',
  anime: 'anime key visual, cel shading, expressive eyes, clean outlines',
  minimal: 'minimal composition, generous negative space, muted palette',
  cinematic: 'cinematic still, anamorphic framing, volumetric light, film grain',
};

export const MIN_BATCH = 1;
export const MAX_BATCH = 4;

/** Longest prompt we forward upstream. */
export const MAX_PROMPT_LENGTH = 4000;
/** A single decoded image may not exceed this, so a base64 body stays bounded. */
export const MAX_IMAGE_BYTES = 8 * 1024 * 1024;
/** Total images a vision request may carry. */
export const MAX_VISION_IMAGES = 6;

/** Vision analysis modes, each with a purpose-built instruction. */
export const VISION_MODES = [
  'general',
  'ocr',
  'screenshot',
  'chart',
  'diagram',
  'document',
  'graph',
  'product',
  'compare',
] as const;
export type VisionMode = (typeof VISION_MODES)[number];

export const VISION_MODE_LABELS: Readonly<Record<VisionMode, string>> = {
  general: 'Describe & answer',
  ocr: 'Extract text (OCR)',
  screenshot: 'Analyse screenshot',
  chart: 'Read chart',
  diagram: 'Read diagram',
  document: 'Scanned document',
  graph: 'Read graph',
  product: 'Product photo',
  compare: 'Compare images',
};

/**
 * Editing operations.
 *
 * Provider operations change pixels with a model; local operations are
 * deterministic transforms that work with no key at all.
 */
export const EDIT_OPERATIONS = [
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
] as const;
export type EditOperation = (typeof EDIT_OPERATIONS)[number];

export const LOCAL_OPERATIONS: readonly EditOperation[] = ['crop', 'resize', 'convert', 'store'];

export const PROVIDER_OPERATIONS: readonly EditOperation[] = [
  'edit',
  'inpaint',
  'outpaint',
  'background_removal',
  'object_removal',
  'object_replace',
  'enhance',
  'upscale',
  'style',
];

/** Operations that need a mask before they mean anything. */
export const MASK_OPERATIONS: readonly EditOperation[] = ['inpaint', 'outpaint', 'object_removal'];

/**
 * Every failure this slice can report to a client.
 *
 * `code` is stable and checked by the UI; `status` is the HTTP status the route
 * answers with. Keeping both here means the adapters, the library and the
 * routes cannot disagree about what a given failure is called.
 */
export type ImageErrorCode =
  | 'feature_disabled'
  | 'invalid_request'
  | 'prompt_required'
  | 'image_required'
  | 'missing_image_key'
  | 'image_generation_unsupported'
  | 'image_edit_unsupported'
  | 'vision_unsupported'
  | 'provider_unsupported'
  | 'model_unsupported'
  | 'unsupported_format'
  | 'invalid_image_data'
  | 'image_too_large'
  | 'codec_unavailable'
  | 'mask_required'
  | 'not_found'
  | 'auth_required'
  | 'rate_limited'
  | 'upstream_error';

export class ImageError extends Error {
  readonly code: ImageErrorCode;
  readonly status: number;
  readonly details: Record<string, unknown> | undefined;

  constructor(
    code: ImageErrorCode,
    message: string,
    options: { status?: number; details?: Record<string, unknown> } = {},
  ) {
    super(message);
    this.name = 'ImageError';
    this.code = code;
    this.status = options.status ?? statusFor(code);
    this.details = options.details;
  }
}

function statusFor(code: ImageErrorCode): number {
  switch (code) {
    case 'auth_required':
      return 401;
    case 'not_found':
      return 404;
    case 'rate_limited':
      return 429;
    case 'upstream_error':
      return 502;
    case 'feature_disabled':
    case 'invalid_request':
    case 'prompt_required':
    case 'image_required':
    case 'missing_image_key':
    case 'image_generation_unsupported':
    case 'image_edit_unsupported':
    case 'vision_unsupported':
    case 'provider_unsupported':
    case 'model_unsupported':
    case 'unsupported_format':
    case 'invalid_image_data':
    case 'image_too_large':
    case 'mask_required':
      return 400;
    case 'codec_unavailable':
      return 415;
  }
  return 400;
}

export function isAspectRatio(value: unknown): value is AspectRatio {
  return typeof value === 'string' && (ASPECT_RATIOS as readonly string[]).includes(value);
}

export function isResolutionPreset(value: unknown): value is ResolutionPreset {
  return typeof value === 'string' && (RESOLUTION_PRESETS as readonly string[]).includes(value);
}

export function isImageStyle(value: unknown): value is ImageStyle {
  return typeof value === 'string' && (IMAGE_STYLES as readonly string[]).includes(value);
}

export function isVisionMode(value: unknown): value is VisionMode {
  return typeof value === 'string' && (VISION_MODES as readonly string[]).includes(value);
}

export function isEditOperation(value: unknown): value is EditOperation {
  return typeof value === 'string' && (EDIT_OPERATIONS as readonly string[]).includes(value);
}

export const isLocalOperation = (value: EditOperation): boolean => LOCAL_OPERATIONS.includes(value);

/**
 * Pixel dimensions for a ratio and resolution preset.
 *
 * Dimensions are rounded to a multiple of 8 because diffusion backbones are
 * trained on aligned latents; an unaligned size makes some vendors answer 400.
 * No edge exceeds 2048, which keeps one image well under the upload ceiling.
 */
export function dimensionsFor(
  ratio: AspectRatio,
  resolution: ResolutionPreset,
): { width: number; height: number } {
  const longEdge = RESOLUTION_LONG_EDGE[resolution];
  const [left, right] = ratio.split(':');
  const w = Number(left);
  const h = Number(right);
  const scale = longEdge / Math.max(w, h);

  const align = (value: number): number =>
    Math.max(8, Math.min(2048, Math.round(value / 8) * 8));

  return { width: align(w * scale), height: align(h * scale) };
}

/** `1024x1024` — the `resolution` column's stored form. */
export function sizeLabel(width: number, height: number): string {
  return `${width}x${height}`;
}

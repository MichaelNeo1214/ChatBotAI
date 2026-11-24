/**
 * Image understanding (vision).
 *
 * Vision is routed to a chat model that advertises `supports_vision`; it is a
 * separate capability from generation and never borrows an image-generation
 * credential. Each analysis mode is a purpose-built instruction rather than a
 * label: "OCR" has to mean "transcribe, do not summarise", and "chart" has to
 * mean "read the axes", or the answer is generic prose about a picture.
 *
 * When the model locates something it appends a region marker, which is parsed
 * into structured citations the UI can highlight. A model that cannot do this
 * simply returns none — the answer is never padded with invented boxes.
 */

import { findCatalogModel, isCatalogModelId, type PublicModel } from '../../providers/catalog.ts';
import type { ChatImage } from '../../providers/types.ts';
import { resolveInferenceTarget } from '../gateway.ts';
import { parseImageDataUrl } from './store.ts';
import {
  ImageError,
  MAX_VISION_IMAGES,
  type VisionMode,
} from './types.ts';

export interface VisionRegion {
  /** Percentages of the image, 0–100. */
  x: number;
  y: number;
  width: number;
  height: number;
  title: string;
}

const REGION_MARKER =
  /\[region\s+x=(\d{1,3}(?:\.\d+)?)%?\s+y=(\d{1,3}(?:\.\d+)?)%?\s+w=(\d{1,3}(?:\.\d+)?)%?\s+h=(\d{1,3}(?:\.\d+)?)%?(?:\s+title="([^"]*)")?\]/gi;

const MODE_INSTRUCTIONS: Readonly<Record<VisionMode, string>> = {
  general:
    'Describe the image accurately, then answer the question. Lead with the most useful observation, not with a list of colours.',
  ocr:
    'Transcribe every piece of visible text exactly, in reading order, preserving line breaks. ' +
    'Do not translate, summarise or correct spelling. Mark unreadable words as [illegible]. ' +
    'After the transcription, list anything that looks like a heading, table or form field.',
  screenshot:
    'This is a screenshot of a user interface. Say what application or page it appears to be, ' +
    'describe the visible controls and their state, transcribe any error or status message exactly, ' +
    'and then give concrete steps to accomplish what the user asks.',
  chart:
    'This is a chart. State the chart type, what each axis measures and in what unit, then read the ' +
    'data: approximate values for the labelled points, the overall trend, and any outlier. ' +
    'Say plainly when a value cannot be read from the image.',
  diagram:
    'This is a diagram. List its components in order of flow, name every visible label, and describe ' +
    'how the parts connect. Do not invent parts that are not drawn.',
  document:
    'This is a scanned document. Transcribe it section by section, keeping headings, numbered items ' +
    'and table rows in order. Note stamps, signatures and handwritten marks separately, and flag ' +
    'anything illegible rather than guessing.',
  graph:
    'This is a data graph. Identify the series and their legend, the axis ranges, the notable peaks, ' +
    'dips and crossings, and describe the trend each series shows.',
  product:
    'This is a product photo. Identify the product and its category, then describe materials, colour, ' +
    'condition, visible branding, packaging and background. Say if the photo is too unclear to judge condition.',
  compare:
    'Compare the attached images with each other. For every difference, name which image it applies to, ' +
    'what exactly differs, and why it matters for the question. Call out anything identical only briefly.',
};

/** The full instruction sent with a vision request. */
export function visionPrompt(mode: VisionMode, question: string, imageCount: number): string {
  const lines = [
    `You are analysing ${imageCount === 1 ? 'one image' : `${imageCount} images`}.`,
    MODE_INSTRUCTIONS[mode],
    'Only state what is visible. If something is not in the image, say so instead of guessing.',
    'Answer in the language of the question.',
    'When you can point at something, append a marker on its own line in exactly this form,',
    'replacing each placeholder with a number and dropping the angle brackets:',
    '[region x=<left>% y=<top>% w=<width>% h=<height>% title="short label"]',
    'Use percentages of the image width and height. Only add a marker you can actually locate.',
  ];

  if (question.trim() !== '') {
    lines.push('', `Question: ${question.trim()}`);
  }

  return lines.join('\n');
}

/**
 * Extracts structured regions from a model answer.
 *
 * Out-of-range values are clamped instead of dropped, because a model that says
 * `w=120%` still meant "most of the width".
 */
export function parseRegions(answer: string): VisionRegion[] {
  const regions: VisionRegion[] = [];
  const clamp = (value: number, max: number): number => Math.max(0, Math.min(max, value));

  for (const match of answer.matchAll(REGION_MARKER)) {
    const x = Number.parseFloat(match[1] ?? '');
    const y = Number.parseFloat(match[2] ?? '');
    const width = Number.parseFloat(match[3] ?? '');
    const height = Number.parseFloat(match[4] ?? '');
    if (![x, y, width, height].every((value) => Number.isFinite(value))) continue;

    const left = clamp(x, 100);
    const top = clamp(y, 100);
    regions.push({
      x: left,
      y: top,
      width: clamp(width, 100 - left),
      height: clamp(height, 100 - top),
      title: (match[5] ?? '').trim() || 'Region',
    });
  }

  return regions;
}

/** The answer without its region markers, which the UI renders as overlays. */
export function withoutRegionMarkers(answer: string): string {
  return answer
    .replace(REGION_MARKER, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/**
 * Refuses a catalog model that does not advertise vision.
 *
 * Guessing that "it is probably multimodal" is how a user ends up sending six
 * screenshots to a text-only model and getting a hallucinated description.
 */
export function assertVisionModel(modelId: string | undefined, userId: string | undefined): void {
  const requested = (modelId ?? '').trim();
  if (requested === '' || !isCatalogModelId(requested)) return;

  const model: PublicModel | undefined = findCatalogModel(requested, userId);
  if (!model) {
    throw new ImageError('model_unsupported', 'Unknown model.', { details: { model: requested } });
  }
  if (model.supports_vision !== true || model.key_enabled === false) {
    throw new ImageError(
      'vision_unsupported',
      `${model.display_name} does not advertise image understanding. Choose a multimodal model.`,
      { details: { model: model.id, display_name: model.display_name } },
    );
  }
}

export interface VisionAnalysisInput {
  mode: VisionMode;
  question: string;
  /** Data URLs from the browser, validated here. */
  images: string[];
  model?: string;
  userId?: string;
  headers?: unknown;
  signal?: AbortSignal;
}

export interface VisionAnalysis {
  answer: string;
  regions: VisionRegion[];
  mode: VisionMode;
  model: string;
  image_count: number;
}

/** Sends the images and the mode instruction to a vision-capable model. */
export async function analyseImages(input: VisionAnalysisInput): Promise<VisionAnalysis> {
  if (input.images.length === 0) {
    throw new ImageError('image_required', 'Attach at least one image to analyse.');
  }
  if (input.images.length > MAX_VISION_IMAGES) {
    throw new ImageError(
      'invalid_request',
      `At most ${MAX_VISION_IMAGES} images can be analysed at once.`,
    );
  }

  assertVisionModel(input.model, input.userId);

  const parsed = input.images.map((dataUrl) => parseImageDataUrl(dataUrl, { maxBytes: 6 * 1024 * 1024 }));
  const images: ChatImage[] = parsed.map((image) => ({
    mimeType: image.mimeType,
    data: Buffer.from(image.bytes).toString('base64'),
  }));

  const target = resolveInferenceTarget({
    model: input.model,
    headers: input.headers,
    userId: input.userId,
  });

  const content = visionPrompt(input.mode, input.question, images.length);
  let answer = '';

  for await (const delta of target.provider.streamChat({
    messages: [{ role: 'user', content, images }],
    model: target.upstreamModel,
    ...(input.signal !== undefined ? { signal: input.signal } : {}),
  })) {
    answer += delta;
  }

  const trimmed = answer.trim();
  if (trimmed === '') {
    throw new ImageError('upstream_error', 'The vision model returned an empty answer.', { status: 502 });
  }

  return {
    answer: withoutRegionMarkers(trimmed),
    regions: parseRegions(trimmed),
    mode: input.mode,
    model: target.upstreamModel,
    image_count: images.length,
  };
}

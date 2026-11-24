/**
 * Provider adapters for image generation and editing.
 *
 * Each provider is described by what it can actually do, and each operation is
 * implemented by exactly one adapter kind:
 *
 *   openai-images   POST {base}/images/generations and /images/edits  (OpenAI, xAI)
 *   gemini-images   POST {base}/models/{id}:generateContent           (Google)
 *   chat-image      POST {base}/chat/completions with image modalities (OpenRouter, Together)
 *   unsupported     the vendor has no image API this app calls          (Anthropic, Groq, …)
 *
 * A caller asking an unsupported provider for an image gets a named error, not a
 * silent fallback to a different provider or an empty result. When a provider
 * can generate but cannot inpaint (Gemini), that is its own error too, so the UI
 * can disable exactly the controls that will not work.
 */

import { upstreamErrorInfo } from '../../providers/errors.ts';
import { createHostnameGuard, fetchPublicUrl } from '../search/ssrf.ts';
import { MIME_BY_FORMAT, sniffImage, type ImageFormat } from './transform.ts';
import { ImageError, MAX_IMAGE_BYTES, type EditOperation } from './types.ts';

export type ImageAdapterKind = 'openai-images' | 'gemini-images' | 'chat-image' | 'unsupported';

export interface ProviderImageSupport {
  slug: string;
  label: string;
  kind: ImageAdapterKind;
  supportsGeneration: boolean;
  supportsEditing: boolean;
  supportsInpainting: boolean;
  supportsVision: boolean;
  defaultModel: string | null;
  /** Present when some capability is deliberately not offered. */
  note: string | null;
}

const SUPPORT: Readonly<Record<string, ProviderImageSupport>> = {
  openai: {
    slug: 'openai',
    label: 'OpenAI',
    kind: 'openai-images',
    supportsGeneration: true,
    supportsEditing: true,
    supportsInpainting: true,
    supportsVision: true,
    defaultModel: 'gpt-image-2',
    note: null,
  },
  google: {
    slug: 'google',
    label: 'Google Gemini',
    kind: 'gemini-images',
    supportsGeneration: true,
    supportsEditing: true,
    supportsInpainting: false,
    supportsVision: true,
    defaultModel: 'gemini-3.1-flash-image',
    note: 'Gemini edits with a reference image, but does not accept an inpainting mask.',
  },
  openrouter: {
    slug: 'openrouter',
    label: 'OpenRouter',
    kind: 'chat-image',
    supportsGeneration: true,
    supportsEditing: true,
    supportsInpainting: false,
    supportsVision: true,
    defaultModel: 'google/gemini-3.1-flash-image',
    note: 'OpenRouter image models are called through chat completions, so mask inpainting is not available.',
  },
  together: {
    slug: 'together',
    label: 'Together AI',
    kind: 'chat-image',
    supportsGeneration: true,
    supportsEditing: true,
    supportsInpainting: false,
    supportsVision: true,
    defaultModel: 'black-forest-labs/FLUX.1-schnell',
    note: 'Together image models are called through chat completions; there is no mask parameter.',
  },
  fireworks: {
    slug: 'fireworks',
    label: 'Fireworks AI',
    kind: 'openai-images',
    supportsGeneration: true,
    supportsEditing: false,
    supportsInpainting: false,
    supportsVision: false,
    defaultModel: 'accounts/fireworks/models/flux-1-schnell',
    note: 'Fireworks exposes text-to-image only; edits need a provider that accepts a source image.',
  },
  xai: {
    slug: 'xai',
    label: 'xAI',
    kind: 'openai-images',
    supportsGeneration: true,
    supportsEditing: false,
    supportsInpainting: true,
    supportsVision: true,
    defaultModel: 'grok-2-image',
    note: 'xAI generates images; edits are limited to its own image API surface.',
  },
  custom: {
    slug: 'custom',
    label: 'Custom OpenAI-compatible endpoint',
    kind: 'openai-images',
    supportsGeneration: true,
    supportsEditing: true,
    supportsInpainting: true,
    supportsVision: true,
    defaultModel: null,
    note: 'A custom endpoint is assumed to implement the OpenAI Images API; its own errors are reported as-is.',
  },
  anthropic: {
    slug: 'anthropic',
    label: 'Anthropic',
    kind: 'unsupported',
    supportsGeneration: false,
    supportsEditing: false,
    supportsInpainting: false,
    supportsVision: true,
    defaultModel: null,
    note: 'Anthropic models read images but do not generate them.',
  },
  deepseek: {
    slug: 'deepseek',
    label: 'DeepSeek',
    kind: 'unsupported',
    supportsGeneration: false,
    supportsEditing: false,
    supportsInpainting: false,
    supportsVision: false,
    defaultModel: null,
    note: 'DeepSeek offers no image generation or vision endpoint here.',
  },
  groq: {
    slug: 'groq',
    label: 'Groq',
    kind: 'unsupported',
    supportsGeneration: false,
    supportsEditing: false,
    supportsInpainting: false,
    supportsVision: true,
    defaultModel: null,
    note: 'Groq serves vision-language models but no image generation endpoint.',
  },
  mistral: {
    slug: 'mistral',
    label: 'Mistral',
    kind: 'unsupported',
    supportsGeneration: false,
    supportsEditing: false,
    supportsInpainting: false,
    supportsVision: true,
    defaultModel: null,
    note: 'Mistral reads images (Pixtral) but does not generate them.',
  },
};

const FALLBACK: ProviderImageSupport = {
  slug: 'unknown',
  label: 'This provider',
  kind: 'unsupported',
  supportsGeneration: false,
  supportsEditing: false,
  supportsInpainting: false,
  supportsVision: false,
  defaultModel: null,
  note: 'No image adapter is registered for this provider.',
};

export function providerImageSupport(slug: string): ProviderImageSupport {
  return SUPPORT[slug.trim().toLowerCase()] ?? { ...FALLBACK, slug };
}

/** Every provider this module can describe, for the capability endpoint. */
export function providerImageSupportList(): ProviderImageSupport[] {
  return Object.values(SUPPORT);
}

/** Resolves a base URL without a trailing slash. */
function baseOf(baseUrl: string | undefined, fallback: string): string {
  const raw = baseUrl !== undefined && baseUrl.trim() !== '' ? baseUrl.trim() : fallback;
  return raw.replace(/\/+$/, '');
}

export interface ProviderImageInput {
  mimeType: string;
  bytes: Uint8Array;
}

export interface ImageProviderRequest {
  prompt: string;
  /** Requested number of images; the adapter may return fewer. */
  count: number;
  width: number;
  height: number;
  apiKey: string;
  model?: string;
  baseUrl?: string;
  referenceImages?: ProviderImageInput[];
  mask?: ProviderImageInput | undefined;
  signal?: AbortSignal;
  /** Injected in tests; production uses the global fetch. */
  fetchImpl?: typeof fetch;
}

export interface RawGeneratedImage {
  bytes: Uint8Array;
  mimeType: string;
  format: ImageFormat;
}

const OPENAI_BASE = 'https://api.openai.com/v1';
const GEMINI_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const OPENROUTER_BASE = 'https://openrouter.ai/api/v1';

function baseFor(support: ProviderImageSupport, override: string | undefined): string {
  switch (support.slug) {
    case 'openai':
      return baseOf(override, OPENAI_BASE);
    case 'google':
      return baseOf(override, GEMINI_BASE);
    case 'openrouter':
      return baseOf(override, OPENROUTER_BASE);
    default:
      return baseOf(override, '');
  }
}

function modelFor(support: ProviderImageSupport, override: string | undefined): string {
  const trimmed = override?.trim() ?? '';
  if (trimmed !== '') return trimmed;
  if (support.defaultModel !== null) return support.defaultModel;
  throw new ImageError('invalid_request', 'This provider needs an explicit model id for image generation.');
}

/** Turns a non-2xx vendor response into a named failure carrying its message. */
async function upstreamFailure(response: Response, support: ProviderImageSupport): Promise<ImageError> {
  const text = await response.text().catch(() => '');
  const info = upstreamErrorInfo(response.status, response.statusText, text);
  return new ImageError('upstream_error', `${support.label}: ${info.message}`, {
    status: 502,
    details: {
      provider: support.slug,
      upstream_status: response.status,
      ...(info.code !== undefined ? { upstream_code: info.code } : {}),
    },
  });
}

/** Sniffs bytes a vendor returned, so a mislabelled payload is caught here. */
function toRawImage(bytes: Uint8Array): RawGeneratedImage {
  if (bytes.length === 0) {
    throw new ImageError('upstream_error', 'The image provider returned an empty image.', { status: 502 });
  }
  if (bytes.length > MAX_IMAGE_BYTES) {
    throw new ImageError('upstream_error', 'The image provider returned an image that is too large.', {
      status: 502,
    });
  }
  const info = sniffImage(bytes);
  if (!info) {
    throw new ImageError('upstream_error', 'The image provider returned data that is not an image.', {
      status: 502,
    });
  }
  return { bytes, mimeType: MIME_BY_FORMAT[info.format], format: info.format };
}

function decodeBase64(raw: string): Uint8Array | null {
  const compact = raw.replace(/\s+/g, '');
  if (compact === '' || !/^[A-Za-z0-9+/]+={0,2}$/.test(compact)) return null;
  try {
    const bytes = new Uint8Array(Buffer.from(compact, 'base64'));
    return bytes.length === 0 ? null : bytes;
  } catch {
    return null;
  }
}

/** Fetches a vendor-hosted result URL through the same SSRF guard as search. */
async function downloadResult(url: string): Promise<Uint8Array> {
  if (!/^https:\/\//i.test(url)) {
    throw new ImageError('upstream_error', 'The image provider returned a non-https image URL.', {
      status: 502,
    });
  }
  try {
    const fetched = await fetchPublicUrl(url, {
      guard: createHostnameGuard(),
      maxBytes: MAX_IMAGE_BYTES,
      timeoutMs: 20_000,
      maxRedirects: 3,
    });
    return fetched.body;
  } catch (error) {
    throw new ImageError(
      'upstream_error',
      `The generated image could not be downloaded: ${error instanceof Error ? error.message : 'unknown error'}`,
      { status: 502 },
    );
  }
}

/** Inline image parts shared by the Gemini and chat adapters. */
function dataUrlOf(image: ProviderImageInput): string {
  return `data:${image.mimeType};base64,${Buffer.from(image.bytes).toString('base64')}`;
}

async function generateOpenAiImages(
  support: ProviderImageSupport,
  request: ImageProviderRequest,
): Promise<RawGeneratedImage[]> {
  const base = baseFor(support, request.baseUrl);
  if (base === '') {
    throw new ImageError('invalid_request', `${support.label} needs a base URL for image generation.`);
  }
  const fetchImpl = request.fetchImpl ?? fetch;
  const model = modelFor(support, request.model);

  const response = await fetchImpl(`${base}/images/generations`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${request.apiKey}`,
    },
    signal: request.signal ?? null,
    body: JSON.stringify({
      model,
      prompt: request.prompt,
      n: request.count,
      size: `${request.width}x${request.height}`,
    }),
  });

  if (!response.ok) throw await upstreamFailure(response, support);

  const payload = (await response.json()) as {
    data?: { b64_json?: unknown; url?: unknown }[];
  };
  const entries = Array.isArray(payload.data) ? payload.data : [];
  if (entries.length === 0) {
    throw new ImageError('upstream_error', `${support.label} returned no image.`, { status: 502 });
  }

  const images: RawGeneratedImage[] = [];
  for (const entry of entries.slice(0, request.count)) {
    if (typeof entry.b64_json === 'string') {
      const bytes = decodeBase64(entry.b64_json);
      if (bytes) images.push(toRawImage(bytes));
      continue;
    }
    if (typeof entry.url === 'string' && entry.url !== '') {
      images.push(toRawImage(await downloadResult(entry.url)));
    }
  }

  if (images.length === 0) {
    throw new ImageError('upstream_error', `${support.label} returned no usable image data.`, { status: 502 });
  }
  return images;
}

async function editOpenAiImages(
  support: ProviderImageSupport,
  request: ImageProviderRequest,
  operation: EditOperation,
): Promise<RawGeneratedImage[]> {
  const base = baseFor(support, request.baseUrl);
  if (base === '') {
    throw new ImageError('invalid_request', `${support.label} needs a base URL for image editing.`);
  }

  const source = request.referenceImages?.[0];
  if (!source) {
    throw new ImageError('image_required', 'Editing needs a source image.');
  }

  const fetchImpl = request.fetchImpl ?? fetch;
  const model = modelFor(support, request.model);

  const form = new FormData();
  form.append('model', model);
  form.append('prompt', request.prompt);
  form.append('n', String(request.count));
  form.append('size', `${request.width}x${request.height}`);
  form.append(
    'image',
    new Blob([source.bytes], { type: source.mimeType }),
    `source.${source.mimeType === 'image/webp' ? 'webp' : source.mimeType === 'image/jpeg' ? 'jpg' : 'png'}`,
  );
  if (request.mask) {
    form.append(
      'mask',
      new Blob([request.mask.bytes], { type: request.mask.mimeType }),
      'mask.png',
    );
  }
  // Inpainting and background work are expressed in the prompt by the caller;
  // the vendor API has no operation enum, so nothing else changes here.
  void operation;

  const response = await fetchImpl(`${base}/images/edits`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${request.apiKey}` },
    signal: request.signal ?? null,
    body: form,
  });

  if (!response.ok) throw await upstreamFailure(response, support);

  const payload = (await response.json()) as {
    data?: { b64_json?: unknown; url?: unknown }[];
  };
  const entries = Array.isArray(payload.data) ? payload.data : [];
  const images: RawGeneratedImage[] = [];
  for (const entry of entries.slice(0, request.count)) {
    if (typeof entry.b64_json === 'string') {
      const bytes = decodeBase64(entry.b64_json);
      if (bytes) images.push(toRawImage(bytes));
    } else if (typeof entry.url === 'string' && entry.url !== '') {
      images.push(toRawImage(await downloadResult(entry.url)));
    }
  }

  if (images.length === 0) {
    throw new ImageError('upstream_error', `${support.label} returned no edited image.`, { status: 502 });
  }
  return images;
}

interface GeminiPart {
  text?: unknown;
  inlineData?: { mimeType?: unknown; data?: unknown };
  inline_data?: { mime_type?: unknown; data?: unknown };
}

async function callGeminiImages(
  support: ProviderImageSupport,
  request: ImageProviderRequest,
): Promise<RawGeneratedImage[]> {
  const base = baseFor(support, request.baseUrl);
  const model = modelFor(support, request.model);
  const fetchImpl = request.fetchImpl ?? fetch;

  const parts: GeminiPart[] = [{ text: request.prompt }];
  for (const image of request.referenceImages ?? []) {
    parts.push({
      inline_data: {
        mime_type: image.mimeType,
        data: Buffer.from(image.bytes).toString('base64'),
      },
    });
  }
  if (request.mask) {
    // Gemini has no mask channel, so the mask travels as an extra image with
    // an explicit instruction rather than being silently dropped.
    parts.push({ text: 'The next image is a mask: white marks the region to change, black means keep.' });
    parts.push({
      inline_data: {
        mime_type: request.mask.mimeType,
        data: Buffer.from(request.mask.bytes).toString('base64'),
      },
    });
  }

  const body: Record<string, unknown> = {
    contents: [{ role: 'user', parts }],
    generationConfig: { responseModalities: ['TEXT', 'IMAGE'] },
  };
  if (request.count > 1) {
    (body['generationConfig'] as Record<string, unknown>)['candidateCount'] = request.count;
  }

  const response = await fetchImpl(`${base}/models/${encodeURIComponent(model)}:generateContent`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-goog-api-key': request.apiKey,
    },
    signal: request.signal ?? null,
    body: JSON.stringify(body),
  });

  if (!response.ok) throw await upstreamFailure(response, support);

  const payload = (await response.json()) as {
    candidates?: { content?: { parts?: GeminiPart[] }; finishReason?: string }[];
  };

  const images: RawGeneratedImage[] = [];
  for (const candidate of payload.candidates ?? []) {
    for (const part of candidate.content?.parts ?? []) {
      const inline = part.inlineData ?? part.inline_data;
      if (!inline) continue;
      const data = inline.data;
      if (typeof data !== 'string' || data === '') continue;
      const bytes = decodeBase64(data);
      if (bytes) images.push(toRawImage(bytes));
    }
  }

  if (images.length === 0) {
    // A refusal comes back as text with no image part; report the text.
    const text = (payload.candidates ?? [])
      .flatMap((candidate) => candidate.content?.parts ?? [])
      .map((part) => (typeof part.text === 'string' ? part.text : ''))
      .filter((part) => part !== '')
      .join(' ')
      .trim();
    throw new ImageError(
      'upstream_error',
      text !== '' ? text : `${support.label} returned no image.`,
      { status: 502 },
    );
  }

  return images.slice(0, request.count);
}

interface ChatImageResponse {
  choices?: {
    message?: {
      content?: unknown;
      images?: { image_url?: { url?: unknown }; imageUrl?: unknown }[];
    };
  }[];
}

async function callChatImage(
  support: ProviderImageSupport,
  request: ImageProviderRequest,
): Promise<RawGeneratedImage[]> {
  const base = baseFor(support, request.baseUrl);
  if (base === '') {
    throw new ImageError('invalid_request', `${support.label} needs a base URL for image generation.`);
  }
  const model = modelFor(support, request.model);
  const fetchImpl = request.fetchImpl ?? fetch;

  const content: Record<string, unknown>[] = [{ type: 'text', text: request.prompt }];
  for (const image of request.referenceImages ?? []) {
    content.push({ type: 'image_url', image_url: { url: dataUrlOf(image) } });
  }

  const response = await fetchImpl(`${base}/chat/completions`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${request.apiKey}`,
    },
    signal: request.signal ?? null,
    body: JSON.stringify({
      model,
      messages: [{ role: 'user', content }],
      modalities: ['image', 'text'],
    }),
  });

  if (!response.ok) throw await upstreamFailure(response, support);

  const payload = (await response.json()) as ChatImageResponse;
  const message = payload.choices?.[0]?.message;
  const images: RawGeneratedImage[] = [];

  for (const entry of message?.images ?? []) {
    const url = entry.image_url?.url;
    if (typeof url !== 'string' || url === '') continue;
    const dataUrl = /^data:([^;]+);base64,([\s\S]+)$/i.exec(url);
    if (dataUrl) {
      const bytes = decodeBase64(dataUrl[2] ?? '');
      if (bytes) images.push(toRawImage(bytes));
      continue;
    }
    images.push(toRawImage(await downloadResult(url)));
  }

  if (images.length === 0) {
    const text = typeof message?.content === 'string' ? message.content.trim() : '';
    throw new ImageError(
      'upstream_error',
      text !== '' ? `${support.label}: ${text}` : `${support.label} returned no image.`,
      { status: 502 },
    );
  }

  return images.slice(0, request.count);
}

function requireGeneration(support: ProviderImageSupport): void {
  if (!support.supportsGeneration || support.kind === 'unsupported') {
    throw new ImageError(
      'provider_unsupported',
      `${support.label} cannot generate images${support.note ? `. ${support.note}` : '.'}`,
      { details: { provider: support.slug } },
    );
  }
}

/** Generates images with one provider. */
export async function generateWithProvider(
  support: ProviderImageSupport,
  request: ImageProviderRequest,
): Promise<RawGeneratedImage[]> {
  requireGeneration(support);

  if (support.kind === 'openai-images') return generateOpenAiImages(support, request);
  if (support.kind === 'gemini-images') return callGeminiImages(support, request);
  return callChatImage(support, request);
}

/** Edits an image with one provider, or explains why it cannot. */
export async function editWithProvider(
  support: ProviderImageSupport,
  request: ImageProviderRequest,
  operation: EditOperation,
): Promise<RawGeneratedImage[]> {
  requireGeneration(support);

  if (!support.supportsEditing) {
    throw new ImageError(
      'image_edit_unsupported',
      `${support.label} cannot edit an existing image${support.note ? `. ${support.note}` : '.'}`,
      { details: { provider: support.slug, operation } },
    );
  }

  const needsMask = operation === 'inpaint' || operation === 'outpaint';
  if (needsMask && !support.supportsInpainting) {
    throw new ImageError(
      'image_edit_unsupported',
      `${support.label} does not support mask-based ${operation === 'inpaint' ? 'inpainting' : 'outpainting'}.`,
      { details: { provider: support.slug, operation, supports_inpainting: false } },
    );
  }

  if (support.kind === 'openai-images') return editOpenAiImages(support, request, operation);
  if (support.kind === 'gemini-images') return callGeminiImages(support, request);
  return callChatImage(support, request);
}

/**
 * Prompt construction for image generation and editing.
 *
 * Prompt enhancement is LLM-assisted when a real model is reachable and
 * deterministic otherwise. The deterministic path is not a stub: it adds the
 * style, composition and quality vocabulary a bare prompt usually lacks, which
 * is what most of the benefit is. The model path is only ever an improvement on
 * top of it, and any failure falls back to it rather than failing the request.
 */

import { isDemoProvider } from '../../providers/index.ts';
import { resolveInferenceTarget } from '../gateway.ts';
import { STYLE_HINTS, type AspectRatio, type EditOperation, type ImageStyle } from './types.ts';

/** Composition advice that matches the requested frame. */
const RATIO_HINTS: Readonly<Record<AspectRatio, string>> = {
  '1:1': 'centred square composition',
  '16:9': 'wide cinematic composition with room to breathe on both sides',
  '9:16': 'tall vertical composition, subject centred in the lower third',
  '4:3': 'balanced landscape composition',
  '3:4': 'classic portrait composition',
};

/** Quality vocabulary applied only when the prompt does not already carry it. */
const QUALITY_TERMS = 'high detail, coherent lighting, clean edges';

export function styleSuffix(style: ImageStyle | undefined): string {
  if (style === undefined) return '';
  return STYLE_HINTS[style] ?? '';
}

/** The prompt actually sent upstream: the user's words plus style and framing. */
export function composePrompt(prompt: string, style: ImageStyle | undefined, ratio: AspectRatio): string {
  const parts = [prompt.trim()];
  const styleHint = styleSuffix(style);
  if (styleHint !== '') parts.push(styleHint);
  parts.push(RATIO_HINTS[ratio]);
  return parts.filter((part) => part !== '').join(', ');
}

const ENHANCE_SYSTEM =
  'You rewrite prompts for an image generator. Reply with the improved prompt only: ' +
  'one paragraph, no preamble, no quotes, no markdown. Keep every concrete detail the ' +
  'user gave, add visual specifics (subject, setting, composition, lighting, palette, ' +
  'medium), and never add people, text or brands the user did not ask for.';

/** Deterministic refinement: always available, never fails. */
export function heuristicEnhance(prompt: string, style: ImageStyle | undefined, ratio: AspectRatio): string {
  const base = prompt.trim().replace(/\s+/g, ' ');
  const lower = base.toLowerCase();

  const additions: string[] = [];
  const styleHint = styleSuffix(style);
  if (styleHint !== '' && !base.includes(styleHint)) additions.push(styleHint);

  const ratioHint = RATIO_HINTS[ratio];
  if (!lower.includes('composition')) additions.push(ratioHint);

  if (!/detail|sharp|high quality|photorealistic|render/.test(lower)) {
    additions.push(QUALITY_TERMS);
  }

  const prefix = /^(a |an |the )/i.test(base) ? '' : 'A detailed image of ';
  const composed = `${prefix}${base}${additions.length > 0 ? `, ${additions.join(', ')}` : ''}`;
  return composed.slice(0, 1200);
}

export interface EnhanceOptions {
  prompt: string;
  style?: ImageStyle;
  ratio: AspectRatio;
  model?: string;
  userId?: string;
  headers?: unknown;
  signal?: AbortSignal;
}

export interface EnhanceOutcome {
  prompt: string;
  enhanced: boolean;
  source: 'heuristic' | 'model';
  warning?: string;
}

function cleanModelAnswer(raw: string): string {
  return raw
    .replace(/^```[a-z]*\s*/i, '')
    .replace(/```$/i, '')
    .replace(/^\s*(?:enhanced\s+)?prompt\s*:\s*/i, '')
    .replace(/^["'“”]+|["'“”]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Refines a prompt for the generator.
 *
 * The model gets at most eight seconds and a strict output contract. Anything
 * that fails — no key, a refusal, an empty answer, a wildly long answer — keeps
 * the deterministic result, so enhancement can never be the reason a generation
 * does not happen.
 */
export async function enhanceImagePrompt(options: EnhanceOptions): Promise<EnhanceOutcome> {
  const fallback = heuristicEnhance(options.prompt, options.style, options.ratio);
  if (isDemoProvider()) {
    return { prompt: fallback, enhanced: true, source: 'heuristic' };
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 8000);
  const abort = (): void => controller.abort();
  options.signal?.addEventListener('abort', abort);

  try {
    const target = resolveInferenceTarget({
      model: options.model,
      headers: options.headers,
      userId: options.userId,
    });

    const request =
      `${ENHANCE_SYSTEM}\n\nStyle: ${options.style ?? 'none'}\nFrame: ${options.ratio}\n` +
      `Original prompt: ${options.prompt}\n\nImproved prompt:`;

    let answer = '';
    for await (const chunk of target.provider.streamChat({
      messages: [{ role: 'user', content: request }],
      model: target.upstreamModel,
      signal: controller.signal,
    })) {
      answer += chunk;
      if (answer.length > 4000) break;
    }

    const cleaned = cleanModelAnswer(answer);
    if (cleaned.length < 8) {
      return {
        prompt: fallback,
        enhanced: true,
        source: 'heuristic',
        warning: 'The model returned no usable refinement; a local enhancement was used.',
      };
    }

    // A model that ignores the contract and keeps the style/framing out still
    // gets both, because those come from the controls the user set.
    const composed = composePrompt(cleaned.slice(0, 900), options.style, options.ratio);
    return { prompt: composed, enhanced: true, source: 'model' };
  } catch (error) {
    const reason = error instanceof Error && error.message !== '' ? error.message : 'unknown error';
    return {
      prompt: fallback,
      enhanced: true,
      source: 'heuristic',
      warning: `Prompt enhancement fell back to the local rewrite (${reason}).`,
    };
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener('abort', abort);
  }
}

/**
 * The instruction sent to an editing provider for one operation.
 *
 * Providers have no operation enum, so the semantics of "remove the masked
 * object" have to live in the prompt. These templates are what make the same
 * endpoint serve nine different edits.
 */
export function operationInstruction(operation: EditOperation, prompt: string): string {
  const detail = prompt.trim();
  switch (operation) {
    case 'inpaint':
      return `Repaint only the masked region: ${detail || 'continue the surrounding scene naturally'}. Keep every unmasked pixel unchanged.`;
    case 'outpaint':
      return `Extend the picture into the masked border area so the scene continues naturally: ${detail || 'match the existing lighting and perspective'}.`;
    case 'background_removal':
      return 'Remove the background completely and place the subject on a plain transparent background, keeping hair and edge detail.';
    case 'object_removal':
      return `Erase the masked object and reconstruct the background behind it: ${detail || 'continue the surrounding texture'}.`;
    case 'object_replace':
      return `Replace the masked object with ${detail || 'a different object of similar size'}, matching perspective, scale and lighting.`;
    case 'enhance':
      return 'Enhance this photograph: reduce noise, sharpen fine detail, correct white balance and recover highlight and shadow detail. Do not change the composition or add elements.';
    case 'upscale':
      return 'Upscale this image, reconstructing fine texture and clean edges without altering the subject, framing or colours.';
    case 'style':
      return `Restyle this image as ${detail || 'a different artistic medium'}, keeping the original composition, subject and layout.`;
    case 'edit':
    default:
      return detail !== '' ? `Edit this image: ${detail}. Keep everything else unchanged.` : 'Improve this image without changing its subject.';
  }
}

/**
 * Capability registry.
 *
 * A model is described by what it can actually do, not by its name. The catalog
 * stores those flags per model (platform rows in `ai_models`, user rows in
 * `user_custom_models`) and this module turns them into one shape the API and
 * the gateway both consume.
 *
 * The same lists back the BYOK model editor, so a client cannot save a mode or
 * an advanced parameter that no code path understands.
 */

import type { ChatParameters } from './types.ts';

/** Response modes a model can be advertised under. */
export const MODEL_MODES = [
  'fast',
  'reasoning',
  'high_quality',
  'coding',
  'creative',
  'low_latency',
] as const;

export type ModelMode = (typeof MODEL_MODES)[number];

/** Advanced generation parameters, under their documented snake_case names. */
export const ADVANCED_PARAMS = [
  'temperature',
  'top_p',
  'max_output_tokens',
  'frequency_penalty',
  'presence_penalty',
  'seed',
  'system_instruction',
  'json_mode',
  'streaming',
] as const;

export type AdvancedParam = (typeof ADVANCED_PARAMS)[number];

/** Per-model capabilities as the API exposes them. */
export interface ModelCapabilities {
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
}

/** The capability columns shared by `ai_models` and `user_custom_models`. */
export interface CapabilityColumns {
  modes: string;
  supports_streaming: number;
  supports_vision: number;
  supports_image_gen: number;
  supports_web_search: number;
  supports_audio: number;
  supports_files: number;
  supports_tools: number;
  supports_json_mode: number;
  supported_params: string;
}

/** JSON array columns are written by this app; a hand-edited row must not throw. */
export function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((item): item is string => typeof item === 'string');
  } catch {
    return [];
  }
}

/** Maps a stored row's 0/1 columns and JSON arrays onto booleans and arrays. */
export function capabilitiesOf(row: CapabilityColumns): ModelCapabilities {
  return {
    modes: parseJsonStringArray(row.modes),
    supports_streaming: row.supports_streaming === 1,
    supports_vision: row.supports_vision === 1,
    supports_image_gen: row.supports_image_gen === 1,
    supports_web_search: row.supports_web_search === 1,
    supports_audio: row.supports_audio === 1,
    supports_files: row.supports_files === 1,
    supports_tools: row.supports_tools === 1,
    supports_json_mode: row.supports_json_mode === 1,
    supported_params: parseJsonStringArray(row.supported_params),
  };
}

/**
 * Which advanced parameter a populated ChatParameters field corresponds to.
 *
 * `streaming` has no ChatParameters counterpart on the provider side; it is a
 * transport preference the route enforces itself.
 */
const PARAM_OF_FIELD: ReadonlyArray<readonly [keyof ChatParameters, AdvancedParam]> = [
  ['systemPrompt', 'system_instruction'],
  ['temperature', 'temperature'],
  ['topP', 'top_p'],
  ['maxTokens', 'max_output_tokens'],
  ['frequencyPenalty', 'frequency_penalty'],
  ['presencePenalty', 'presence_penalty'],
  ['seed', 'seed'],
  ['jsonMode', 'json_mode'],
];

export interface CapabilityCheck {
  ok: boolean;
  /** Reason suitable for a 400 body; absent when `ok`. */
  error?: string;
}

/**
 * Checks supplied parameters against a model's advertised capabilities.
 *
 * An empty `supported_params` list means "not declared", which is treated as
 * unrestricted: a user who saved a custom model without filling in the list
 * should still be able to chat. A declared list is enforced, so a client cannot
 * send `seed` to a model that never claimed to accept it.
 */
export function validateForModel(
  parameters: ChatParameters,
  capabilities: { supported_params: string[]; max_output_tokens: number },
): CapabilityCheck {
  const declared = capabilities.supported_params;

  if (declared.length > 0) {
    for (const [field, apiName] of PARAM_OF_FIELD) {
      if (parameters[field] === undefined) continue;
      if (!declared.includes(apiName)) {
        return {
          ok: false,
          error: `"parameters.${apiName}" is not supported by this model.`,
        };
      }
    }
  }

  const maxTokens = parameters.maxTokens;
  if (maxTokens !== undefined && capabilities.max_output_tokens > 0) {
    if (maxTokens > capabilities.max_output_tokens) {
      return {
        ok: false,
        error: `"parameters.max_output_tokens" must be at most ${capabilities.max_output_tokens} for this model.`,
      };
    }
  }

  return { ok: true };
}

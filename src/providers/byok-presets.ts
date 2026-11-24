/**
 * Canonical catalogue of providers a user can store a key for.
 *
 * This is the single source of truth for the provider slugs: the SQLite CHECK
 * constraint in src/db/schema.sql, the repository type and the BYOK routes all
 * derive from the list below. Adding a provider means adding one entry here and
 * extending the CHECK constraint.
 *
 * `authStyle` decides how the connection probe talks to the vendor's `/models`
 * endpoint: OpenAI-compatible vendors want `Authorization: Bearer`, Anthropic
 * wants `x-api-key` plus an API version header.
 */

export const BYOK_PROVIDER_SLUGS = [
  'openrouter',
  'openai',
  'anthropic',
  'google',
  'deepseek',
  'groq',
  'mistral',
  'xai',
  'together',
  'fireworks',
  'custom',
] as const;

export type ProviderSlug = (typeof BYOK_PROVIDER_SLUGS)[number];

export type ByokAuthStyle = 'bearer' | 'anthropic';

export interface ByokProviderPreset {
  slug: ProviderSlug;
  /** Human-readable name for the key manager UI. */
  label: string;
  authStyle: ByokAuthStyle;
  /**
   * Default API root, without a trailing slash. Absent for `custom`, where the
   * caller must supply one.
   */
  baseUrl?: string;
}

export const BYOK_PROVIDER_PRESETS: Readonly<Record<ProviderSlug, ByokProviderPreset>> = {
  openrouter: {
    slug: 'openrouter',
    label: 'OpenRouter',
    authStyle: 'bearer',
    baseUrl: 'https://openrouter.ai/api/v1',
  },
  openai: {
    slug: 'openai',
    label: 'OpenAI',
    authStyle: 'bearer',
    baseUrl: 'https://api.openai.com/v1',
  },
  anthropic: {
    slug: 'anthropic',
    label: 'Anthropic',
    authStyle: 'anthropic',
    baseUrl: 'https://api.anthropic.com/v1',
  },
  google: {
    slug: 'google',
    label: 'Google Gemini',
    authStyle: 'bearer',
    baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
  },
  deepseek: {
    slug: 'deepseek',
    label: 'DeepSeek',
    authStyle: 'bearer',
    baseUrl: 'https://api.deepseek.com/v1',
  },
  groq: {
    slug: 'groq',
    label: 'Groq',
    authStyle: 'bearer',
    baseUrl: 'https://api.groq.com/openai/v1',
  },
  mistral: {
    slug: 'mistral',
    label: 'Mistral',
    authStyle: 'bearer',
    baseUrl: 'https://api.mistral.ai/v1',
  },
  xai: {
    slug: 'xai',
    label: 'xAI',
    authStyle: 'bearer',
    baseUrl: 'https://api.x.ai/v1',
  },
  together: {
    slug: 'together',
    label: 'Together AI',
    authStyle: 'bearer',
    baseUrl: 'https://api.together.xyz/v1',
  },
  fireworks: {
    slug: 'fireworks',
    label: 'Fireworks AI',
    authStyle: 'bearer',
    baseUrl: 'https://api.fireworks.ai/inference/v1',
  },
  custom: {
    slug: 'custom',
    label: 'Custom OpenAI-compatible endpoint',
    authStyle: 'bearer',
    // No default: the caller picks the endpoint.
  },
};

/** True when `value` names a provider in the catalogue. */
export function isProviderSlug(value: unknown): value is ProviderSlug {
  return (
    typeof value === 'string' &&
    (BYOK_PROVIDER_SLUGS as readonly string[]).includes(value)
  );
}

/**
 * The API root a key is stored with.
 *
 * A provider without a built-in URL (only `custom` today) gets `undefined`, and
 * the route layer turns that into a 400 rather than storing an unusable key.
 */
export function resolveProviderBaseUrl(
  slug: ProviderSlug,
  override: string | undefined,
): string | undefined {
  const trimmed = override?.trim() ?? '';
  if (trimmed !== '') return trimmed.replace(/\/+$/, '');
  return BYOK_PROVIDER_PRESETS[slug].baseUrl;
}

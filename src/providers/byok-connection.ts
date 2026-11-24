/**
 * Server-side connection check for a stored BYOK credential.
 *
 * A connection test authenticates against the provider's `/models` endpoint and
 * reports the model ids it advertises. That both proves the key works and lets
 * the client sync its model list instead of asking the user to type ids by
 * hand. Providers that do not implement `/models` fail the check honestly
 * (non-2xx) rather than claiming success.
 *
 * The plaintext key travels only in a request header here. It is never logged,
 * never placed in the returned error text (any accidental echo is redacted),
 * and never returned to the caller.
 */

import type { ByokAuthStyle } from './byok-presets.ts';

/** Fixed Anthropic API version header for its `/models` endpoint. */
export const ANTHROPIC_VERSION = '2023-06-01';

const TIMEOUT_MS = 8_000;
const MAX_ERROR_LENGTH = 300;

export interface ProviderProbeResult {
  ok: boolean;
  /** Model ids advertised by the provider; empty when the probe failed. */
  models: string[];
  /** Short, key-free reason for a failure. Absent when `ok`. */
  error?: string;
}

/** Strips the API key from provider text and bounds the message length. */
function redact(text: string, apiKey: string): string {
  const trimmed = text.trim().replace(/\s+/g, ' ');
  const safe = apiKey === '' ? trimmed : trimmed.split(apiKey).join('[redacted]');
  return safe.length > MAX_ERROR_LENGTH ? `${safe.slice(0, MAX_ERROR_LENGTH)}…` : safe;
}

/** Host of a URL, for messages that must not include the full endpoint. */
function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return 'the provider';
  }
}

/**
 * Pulls model ids out of a `/models` payload.
 *
 * OpenAI-compatible vendors answer `{ data: [{ id }] }`; Anthropic answers the
 * same envelope with extra fields. Anything else is treated as "no models
 * listed" rather than an error, because a 2xx response already proves the key.
 */
function readModelIds(payload: unknown): string[] {
  const data = (payload as { data?: unknown } | null)?.data;
  if (!Array.isArray(data)) return [];

  const ids: string[] = [];
  for (const entry of data) {
    const id = (entry as { id?: unknown } | null)?.id;
    if (typeof id === 'string' && id !== '' && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

/** Base URL with any trailing slashes removed. */
function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, '');
}

/**
 * Probes one provider credential.
 *
 * Always resolves: transport failures and upstream errors come back as
 * `{ ok: false, error }` so the route can record `last_error` and answer 200
 * with the outcome, instead of turning a bad key into a 5xx.
 */
export async function probeProviderModels(input: {
  baseUrl: string;
  apiKey: string;
  authStyle: ByokAuthStyle;
}): Promise<ProviderProbeResult> {
  const base = normalizeBaseUrl(input.baseUrl);
  if (base === '') {
    return { ok: false, models: [], error: 'No base URL is configured for this provider.' };
  }

  const url = `${base}/models`;
  const headers: Record<string, string> = { accept: 'application/json' };

  if (input.authStyle === 'anthropic') {
    headers['x-api-key'] = input.apiKey;
    headers['anthropic-version'] = ANTHROPIC_VERSION;
  } else {
    headers.authorization = `Bearer ${input.apiKey}`;
  }

  let response: Response;
  try {
    response = await fetch(url, { headers, signal: AbortSignal.timeout(TIMEOUT_MS) });
  } catch (error) {
    const timedOut = error instanceof Error && error.name === 'TimeoutError';
    const reason = timedOut
      ? `timed out after ${TIMEOUT_MS / 1000}s`
      : error instanceof Error
        ? redact(error.message, input.apiKey)
        : 'network error';
    return { ok: false, models: [], error: `Could not reach ${hostOf(url)}: ${reason}` };
  }

  const rawBody = await response.text().catch(() => '');

  if (!response.ok) {
    const detail = rawBody === '' ? '' : `: ${redact(rawBody, input.apiKey)}`;
    return {
      ok: false,
      models: [],
      error: `${hostOf(url)} answered HTTP ${response.status}${detail}`,
    };
  }

  let payload: unknown = null;
  try {
    payload = rawBody === '' ? null : JSON.parse(rawBody);
  } catch {
    return {
      ok: false,
      models: [],
      error: `${hostOf(url)} returned a response that is not valid JSON.`,
    };
  }

  return { ok: true, models: readModelIds(payload) };
}

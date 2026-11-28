/**
 * Share-link helpers: opaque tokens, PII redaction and password handling.
 *
 * A share token is 32 hex characters (128 bits), unguessable and independent of
 * the conversation id, so revoking a link never touches the conversation and the
 * public endpoint cannot be walked by id.
 */

import { randomBytes } from 'node:crypto';

/** Emails, phone-like numbers, API keys, bearer tokens and IPs are the PII we can detect reliably. */
const EMAIL_PATTERN = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
// Numbers written with separators and an optional country code, e.g.
// `+1 (415) 555-0142`. This runs before the looser digit run below.
const FORMATTED_PHONE_PATTERN = /(?:\+?\d{1,3}[\s.-]?)?\(?\d{3}\)?[\s.-]?\d{3}[\s.-]?\d{4}\b/g;
const PHONE_PATTERN = /(?:\+?\d[\s-]?){9,15}\d/g;
const CARD_PATTERN = /\b\d{13,19}\b/g;
// Provider keys: OpenAI/Anthropic style `sk-…`, GitHub, AWS access key ids.
const API_KEY_PATTERN = /\b(?:sk-[A-Za-z0-9_-]{12,}|pk-[A-Za-z0-9_-]{12,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16})\b/g;
// `Authorization: Bearer …` values, including JWT-shaped tokens.
const BEARER_PATTERN = /\bBearer\s+[A-Za-z0-9._~+/=-]{10,}/gi;
const IPV4_PATTERN = /\b(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)\b/g;

export const REDACTION = '[redacted]';

/**
 * Removes the obvious personal identifiers from shared text.
 *
 * Order matters: keys and bearer tokens go first, then cards, emails, IPs and
 * finally the looser phone pattern, which would otherwise eat an IP or card in
 * pieces. Redaction is best-effort by design — the share dialog says so — but
 * it consistently covers the identifier shapes the product promises to mask.
 */
export function redactPii(text: string): string {
  return text
    .replace(API_KEY_PATTERN, REDACTION)
    .replace(BEARER_PATTERN, REDACTION)
    .replace(CARD_PATTERN, REDACTION)
    .replace(EMAIL_PATTERN, REDACTION)
    .replace(IPV4_PATTERN, REDACTION)
    .replace(FORMATTED_PHONE_PATTERN, REDACTION)
    .replace(PHONE_PATTERN, REDACTION);
}

/** 128-bit opaque token, hex encoded. */
export function createShareToken(): string {
  return randomBytes(16).toString('hex');
}

/** True for the only shape this app issues, so lookups cannot be probed. */
export function isShareToken(value: string): boolean {
  return /^[0-9a-f]{32}$/.test(value);
}

/** Merges a message id list with redacted copies, used by the public reader. */
export function redactMessages<T extends { content: string }>(messages: T[]): T[] {
  return messages.map((message) => ({ ...message, content: redactPii(message.content) }));
}

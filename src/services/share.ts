/**
 * Share-link helpers: opaque tokens, PII redaction and password handling.
 *
 * A share token is 32 hex characters (128 bits), unguessable and independent of
 * the conversation id, so revoking a link never touches the conversation and the
 * public endpoint cannot be walked by id.
 */

import { randomBytes } from 'node:crypto';

/** Emails, phone-like numbers and long digit runs are the PII we can detect reliably. */
const EMAIL_PATTERN = /[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/gi;
const PHONE_PATTERN = /(?:\+?\d[\s-]?){9,15}\d/g;
const CARD_PATTERN = /\b\d{13,19}\b/g;

export const REDACTION = '[redacted]';

/**
 * Removes the obvious personal identifiers from shared text.
 *
 * Order matters: cards are masked before the looser phone pattern, which would
 * otherwise eat a card number in pieces.
 */
export function redactPii(text: string): string {
  return text
    .replace(CARD_PATTERN, REDACTION)
    .replace(EMAIL_PATTERN, REDACTION)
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

/**
 * RFC 6238 TOTP and RFC 4648 base32 (Section 23.1, optional MFA).
 *
 * No dependency: HMAC-SHA1 over a 30-second counter is a dozen lines, and a
 * hand-rolled implementation is auditable in one screen. Backup codes are
 * SHA-256 hashed before storage and consumed one at a time.
 */

import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
export const TOTP_DIGITS = 6;
export const TOTP_PERIOD_SECONDS = 30;

export function base32Encode(buffer: Buffer): string {
  let bits = 0;
  let value = 0;
  let output = '';
  for (const byte of buffer) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      output += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) output += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  return output;
}

export function base32Decode(input: string): Buffer {
  const normalised = input.replace(/=+$/g, '').replace(/\s+/g, '').toUpperCase();
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const character of normalised) {
    const index = BASE32_ALPHABET.indexOf(character);
    if (index === -1) throw new Error('Invalid base32 character');
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bytes.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(bytes);
}

/** A fresh 160-bit secret, which is the length RFC 4226 recommends. */
export function generateTotpSecret(): string {
  return base32Encode(randomBytes(20));
}

export function totpCode(secret: string, at: Date = new Date()): string {
  const counter = Math.floor(at.getTime() / 1000 / TOTP_PERIOD_SECONDS);
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac('sha1', base32Decode(secret)).update(buffer).digest();
  const offset = digest[digest.length - 1]! & 0x0f;
  const binary =
    ((digest[offset]! & 0x7f) << 24) |
    ((digest[offset + 1]! & 0xff) << 16) |
    ((digest[offset + 2]! & 0xff) << 8) |
    (digest[offset + 3]! & 0xff);
  return String(binary % 10 ** TOTP_DIGITS).padStart(TOTP_DIGITS, '0');
}

/** Constant-time verification with a ±1 step window for clock drift. */
export function verifyTotp(
  secret: string,
  code: string,
  options: { window?: number; now?: Date } = {},
): boolean {
  const normalised = code.replace(/\s+/g, '');
  if (!new RegExp(`^\\d{${TOTP_DIGITS}}$`).test(normalised)) return false;
  const window = options.window ?? 1;
  const now = options.now ?? new Date();
  for (let step = -window; step <= window; step += 1) {
    const candidate = totpCode(secret, new Date(now.getTime() + step * TOTP_PERIOD_SECONDS * 1000));
    if (timingSafeEqual(Buffer.from(candidate), Buffer.from(normalised))) return true;
  }
  return false;
}

/** `otpauth://` URI that Authenticator apps scan. */
export function totpUri(input: { secret: string; account: string; issuer?: string }): string {
  const issuer = input.issuer ?? 'ChatBotAI';
  const label = `${issuer}:${input.account}`;
  const params = new URLSearchParams({
    secret: input.secret,
    issuer,
    algorithm: 'SHA1',
    digits: String(TOTP_DIGITS),
    period: String(TOTP_PERIOD_SECONDS),
  });
  return `otpauth://totp/${encodeURIComponent(label)}?${params.toString()}`;
}

export interface BackupCodeSet {
  /** Shown to the account once; never stored in plaintext. */
  plain: string[];
  /** SHA-256 hex digests stored in `users.totp_backup_codes`. */
  hashed: string[];
}

export function generateBackupCodes(count = 8): BackupCodeSet {
  const plain = Array.from({ length: count }, () => {
    const raw = randomBytes(5).toString('hex').toUpperCase();
    return `${raw.slice(0, 5)}-${raw.slice(5)}`;
  });
  return { plain, hashed: plain.map(hashBackupCode) };
}

export function hashBackupCode(code: string): string {
  return createHash('sha256').update(code.replace(/[\s-]/g, '').toUpperCase()).digest('hex');
}

/**
 * True when `code` matches one of the stored digests, in which case that digest
 * is removed so a backup code can never be used twice.
 */
export function consumeBackupCode(storedJson: string | null, code: string): { ok: boolean; remaining: string[] } {
  let stored: string[] = [];
  try {
    const parsed: unknown = JSON.parse(storedJson ?? '[]');
    if (Array.isArray(parsed)) stored = parsed.filter((entry): entry is string => typeof entry === 'string');
  } catch {
    stored = [];
  }
  const digest = hashBackupCode(code);
  const index = stored.findIndex((entry) => {
    if (entry.length !== digest.length) return false;
    return timingSafeEqual(Buffer.from(entry), Buffer.from(digest));
  });
  if (index === -1) return { ok: false, remaining: stored };
  return { ok: true, remaining: stored.filter((_entry, position) => position !== index) };
}

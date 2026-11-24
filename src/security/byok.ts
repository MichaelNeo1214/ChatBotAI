/**
 * Bring-Your-Own-Key (BYOK) envelope encryption.
 *
 * User API keys are encrypted at rest with AES-256-GCM using a server-side
 * master secret (BYOK_ENCRYPTION_KEY). Each encryption uses a fresh random
 * 96-bit IV and produces an authentication tag. The ciphertext, IV and tag
 * are bundled together as the stored value; plaintext is never logged, never
 * cached, and never returned to the client (only a key_hint is).
 *
 * Format of the stored ciphertext string:
 *   base64url(iv:12 || ciphertext:var || tag:16)
 *
 * Decryption happens strictly in backend RAM inside the AI Gateway at
 * inference time and the plaintext is immediately dereferenced.
 */

import { createCipheriv, createDecipheriv, randomBytes, timingSafeEqual } from 'node:crypto';
import { config } from '../config.ts';

const ALGORITHM = 'aes-256-gcm';
const IV_LENGTH = 12; // 96-bit IV, recommended for GCM
const TAG_LENGTH = 16; // GCM authentication tag
const KEY_LENGTH = 32; // AES-256

/** Master encryption key, decoded once at boot. Throws if missing or invalid. */
let masterKey: Buffer;

function loadMasterKey(): Buffer {
  const raw = config.byokEncryptionKey;
  if (raw === undefined || raw === '') {
    throw new Error('BYOK_ENCRYPTION_KEY is not set. Set it to a base64-encoded 32-byte secret.');
  }
  let key: Buffer;
  try {
    key = Buffer.from(raw, 'base64');
  } catch {
    throw new Error('BYOK_ENCRYPTION_KEY must be valid base64.');
  }
  if (key.length !== KEY_LENGTH) {
    throw new Error(`BYOK_ENCRYPTION_KEY must decode to exactly ${KEY_LENGTH} bytes (AES-256), got ${key.length}.`);
  }
  return key;
}

/** Lazily load and validate the master key on first use. */
function getMasterKey(): Buffer {
  if (masterKey === undefined) {
    masterKey = loadMasterKey();
  }
  return masterKey;
}

/** Produces a display-safe hint from a plaintext API key, e.g. `sk-...7f3a`. */
export function keyHint(plaintext: string): string {
  if (plaintext.length <= 8) return '••••••••';
  const prefix = plaintext.slice(0, 4);
  const suffix = plaintext.slice(-4);
  return `${prefix}...${suffix}`;
}

/** Encrypts a plaintext API key. Returns the stored ciphertext string. */
export function encryptApiKey(plaintext: string): string {
  const key = getMasterKey();
  const iv = randomBytes(IV_LENGTH);
  const cipher = createCipheriv(ALGORITHM, key, iv);
  cipher.setAAD(Buffer.from('byok-api-key', 'utf8'));
  const ciphertext = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  const payload = Buffer.concat([iv, ciphertext, tag]);
  return payload.toString('base64url');
}

/** Decrypts a stored ciphertext string back to the plaintext API key. */
export function decryptApiKey(ciphertextString: string): string {
  const key = getMasterKey();
  const payload = Buffer.from(ciphertextString, 'base64url');
  if (payload.length < IV_LENGTH + TAG_LENGTH) {
    throw new Error('Stored BYOK ciphertext is too short to contain IV + tag.');
  }
  const iv = payload.subarray(0, IV_LENGTH);
  const tag = payload.subarray(payload.length - TAG_LENGTH);
  const ciphertext = payload.subarray(IV_LENGTH, payload.length - TAG_LENGTH);

  const decipher = createDecipheriv(ALGORITHM, key, iv);
  decipher.setAAD(Buffer.from('byok-api-key', 'utf8'));
  decipher.setAuthTag(tag);
  const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  return decrypted.toString('utf8');
}

/** Constant-time comparison of two key hints (used only for hint matching, never plaintext). */
export function compareKeyHints(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  const ha = Buffer.from(a, 'utf8');
  const hb = Buffer.from(b, 'utf8');
  return timingSafeEqual(ha, hb);
}

export { ALGORITHM, IV_LENGTH, TAG_LENGTH, KEY_LENGTH };

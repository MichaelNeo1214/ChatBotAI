/**
 * Web Push delivery (Sections 7.3 and 19.1).
 *
 * Implements the browser protocol rather than a vendor API:
 *
 *   RFC 8291  aes128gcm payload encryption (ECDH P-256 + HKDF + AES-128-GCM)
 *   RFC 8292  VAPID ES256 JWT identifying this deployment
 *
 * Keys come from VAPID_PUBLIC_KEY / VAPID_PRIVATE_KEY (base64url, raw 65-byte
 * public point and 32-byte private scalar). With no keys configured, delivery
 * is reported as skipped with a clear reason instead of pretending to send.
 */

import { createCipheriv, createDecipheriv, createECDH, createHmac, createPrivateKey, createSign, randomBytes } from 'node:crypto';
import { listPushSubscriptions, recordPushDelivery } from '../../db/repositories/activity.ts';
import { logApplication } from '../application-log.ts';

export interface PushPayload {
  title: string;
  body: string;
  url?: string;
  tag?: string;
}

export interface PushDeliveryResult {
  configured: boolean;
  attempted: number;
  delivered: number;
  failed: number;
  reason?: string;
}

function env(name: string): string {
  return (process.env[name] ?? '').trim();
}

function fromBase64Url(value: string): Buffer {
  const normalised = value.replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalised.padEnd(normalised.length + ((4 - (normalised.length % 4)) % 4), '=');
  return Buffer.from(padded, 'base64');
}

function toBase64Url(value: Buffer): string {
  return value.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/g, '');
}

export function vapidKeys(): { publicKey: string; privateKey: string; subject: string } | null {
  const publicKey = env('VAPID_PUBLIC_KEY');
  const privateKey = env('VAPID_PRIVATE_KEY');
  if (publicKey === '' || privateKey === '') return null;
  return {
    publicKey,
    privateKey,
    subject: env('VAPID_SUBJECT') || 'mailto:admin@chatbotai.local',
  };
}

export function pushConfigured(): boolean {
  return vapidKeys() !== null;
}

function hmac(key: Buffer, data: Buffer): Buffer {
  return createHmac('sha256', key).update(data).digest();
}

/** One-block HKDF-Expand, which is all aes128gcm needs (16 and 12 bytes). */
function hkdf(salt: Buffer, ikm: Buffer, info: Buffer, length: number): Buffer {
  const prk = hmac(salt, ikm);
  return hmac(prk, Buffer.concat([info, Buffer.from([0x01])])).subarray(0, length);
}

export interface EncryptedPush {
  body: Buffer;
  /** Exposed for round-trip verification in tests. */
  salt: Buffer;
  serverPublicKey: Buffer;
}

/** Encrypts one payload for one subscription (RFC 8291). */
export function encryptPushPayload(payload: Buffer, p256dh: string, auth: string): EncryptedPush {
  const userAgentPublic = fromBase64Url(p256dh);
  const authSecret = fromBase64Url(auth);
  if (userAgentPublic.length !== 65 || userAgentPublic[0] !== 0x04) {
    throw new Error('Invalid p256dh subscription key');
  }
  if (authSecret.length !== 16) throw new Error('Invalid auth subscription secret');

  const ecdh = createECDH('prime256v1');
  ecdh.generateKeys();
  const serverPublic = ecdh.getPublicKey();
  const sharedSecret = ecdh.computeSecret(userAgentPublic);

  const salt = randomBytes(16);
  // PRK_key = HMAC-SHA-256(auth_secret, ecdh_secret)
  const prkKey = hmac(authSecret, sharedSecret);
  const keyInfo = Buffer.concat([
    Buffer.from('WebPush: info\0', 'utf8'),
    userAgentPublic,
    serverPublic,
  ]);
  // IKM = HMAC-SHA-256(PRK_key, key_info || 0x01)
  const ikm = hmac(prkKey, Buffer.concat([keyInfo, Buffer.from([0x01])]));

  const cek = hkdf(salt, ikm, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16);
  const nonce = hkdf(salt, ikm, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12);

  // 0x02 is the last-record delimiter for a single-record message.
  const plaintext = Buffer.concat([payload, Buffer.from([0x02])]);
  const cipher = createCipheriv('aes-128-gcm', cek, nonce);
  const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final(), cipher.getAuthTag()]);

  const recordSize = Buffer.alloc(4);
  recordSize.writeUInt32BE(4096);
  const header = Buffer.concat([salt, recordSize, Buffer.from([serverPublic.length]), serverPublic]);

  return { body: Buffer.concat([header, ciphertext]), salt, serverPublicKey: serverPublic };
}

/** Decrypts a payload. Used by tests to prove the encryption is real. */
export function decryptPushPayload(
  body: Buffer,
  userAgentPrivateKey: Buffer,
  userAgentPublicKey: Buffer,
  auth: Buffer,
): Buffer {
  const salt = body.subarray(0, 16);
  const idLength = body[20]!;
  const serverPublic = body.subarray(21, 21 + idLength);
  const ciphertext = body.subarray(21 + idLength);

  const ecdh = createECDH('prime256v1');
  ecdh.setPrivateKey(userAgentPrivateKey);
  const sharedSecret = ecdh.computeSecret(serverPublic);

  const prkKey = hmac(auth, sharedSecret);
  const keyInfo = Buffer.concat([
    Buffer.from('WebPush: info\0', 'utf8'),
    userAgentPublicKey,
    serverPublic,
  ]);
  const ikm = hmac(prkKey, Buffer.concat([keyInfo, Buffer.from([0x01])]));
  const cek = hkdf(salt, ikm, Buffer.from('Content-Encoding: aes128gcm\0', 'utf8'), 16);
  const nonce = hkdf(salt, ikm, Buffer.from('Content-Encoding: nonce\0', 'utf8'), 12);

  const tag = ciphertext.subarray(ciphertext.length - 16);
  const data = ciphertext.subarray(0, ciphertext.length - 16);
  const decipher = createDecipheriv('aes-128-gcm', cek, nonce);
  decipher.setAuthTag(tag);
  const padded = Buffer.concat([decipher.update(data), decipher.final()]);
  // Strip the trailing record delimiter (and any padding zeroes before it).
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0x00) end -= 1;
  return padded.subarray(0, Math.max(end, 0));
}

function vapidAuthorization(endpoint: string, keys: NonNullable<ReturnType<typeof vapidKeys>>): string {
  const audience = new URL(endpoint).origin;
  const header = toBase64Url(Buffer.from(JSON.stringify({ typ: 'JWT', alg: 'ES256' })));
  const payload = toBase64Url(
    Buffer.from(
      JSON.stringify({
        aud: audience,
        exp: Math.floor(Date.now() / 1000) + 12 * 60 * 60,
        sub: keys.subject,
      }),
    ),
  );

  const publicKey = fromBase64Url(keys.publicKey);
  if (publicKey.length !== 65) throw new Error('VAPID_PUBLIC_KEY must be an uncompressed P-256 point');
  const jwk = {
    kty: 'EC',
    crv: 'P-256',
    d: toBase64Url(fromBase64Url(keys.privateKey)),
    x: toBase64Url(publicKey.subarray(1, 33)),
    y: toBase64Url(publicKey.subarray(33, 65)),
  };
  const key = createPrivateKey({ key: jwk, format: 'jwk' });
  const signer = createSign('SHA256');
  signer.update(`${header}.${payload}`);
  signer.end();
  const signature = signer.sign({ key, dsaEncoding: 'ieee-p1363' });
  return `vapid t=${header}.${payload}.${toBase64Url(signature)}, k=${keys.publicKey}`;
}

/** Sends one notification to every active subscription the account owns. */
export async function sendPushToUser(
  userId: string,
  payload: PushPayload,
  fetchImpl: typeof fetch = fetch,
): Promise<PushDeliveryResult> {
  const subscriptions = listPushSubscriptions(userId).filter((row) => row.status === 'active');
  const keys = vapidKeys();
  if (keys === null) {
    return {
      configured: false,
      attempted: 0,
      delivered: 0,
      failed: 0,
      reason: 'vapid_not_configured',
    };
  }
  if (subscriptions.length === 0) {
    return { configured: true, attempted: 0, delivered: 0, failed: 0, reason: 'no_subscriptions' };
  }

  const plaintext = Buffer.from(JSON.stringify(payload), 'utf8');
  let delivered = 0;
  let failed = 0;

  for (const subscription of subscriptions) {
    try {
      const encrypted = encryptPushPayload(plaintext, subscription.p256dh, subscription.auth);
      const response = await fetchImpl(subscription.endpoint, {
        method: 'POST',
        headers: {
          TTL: '120',
          'Content-Encoding': 'aes128gcm',
          'Content-Type': 'application/octet-stream',
          Authorization: vapidAuthorization(subscription.endpoint, keys),
          Urgency: 'normal',
        },
        body: encrypted.body,
      });

      if (response.ok) {
        recordPushDelivery(subscription.id, userId, { ok: true });
        delivered += 1;
      } else {
        const error = `Push endpoint answered HTTP ${response.status}`;
        recordPushDelivery(subscription.id, userId, { ok: false, error });
        failed += 1;
      }
    } catch (error) {
      const message = error instanceof Error && error.message !== '' ? error.message : 'Push delivery failed';
      recordPushDelivery(subscription.id, userId, { ok: false, error: message });
      failed += 1;
      logApplication({
        level: 'warn',
        scope: 'push',
        message: `Push delivery failed for ${subscription.id}`,
        metadata: { error: message },
      });
    }
  }

  return { configured: true, attempted: subscriptions.length, delivered, failed };
}

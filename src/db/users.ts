import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { config } from '../config.ts';
import { db } from './index.ts';

export interface UserRow {
  id: string;
  email: string;
  email_key: string;
  name: string;
  password_hash: string;
  created_at: string;
  email_verified?: number;
  email_verification_token?: string | null;
  email_verification_expires_at?: string | null;
  totp_secret?: string | null;
  totp_backup_codes?: string | null;
  totp_enabled?: number;
  /** Firebase subject for a Google-linked account. */
  google_uid?: string | null;
  /** 'email' for a password account, 'google' for one created by Google. */
  auth_provider?: string;
  /** Avatar supplied by Google, when the account was linked. */
  avatar_url?: string | null;
}

/** A user without the password hash — safe to send to a client. */
export type PublicUser = Pick<UserRow, 'id' | 'email' | 'name' | 'created_at'> & {
  email_verified: boolean;
  mfa_enabled: boolean;
};

export const SESSION_TTL_DAYS = 30;

const statements = {
  insertUser: db.prepare(
    `INSERT INTO users (id, email, email_key, name, password_hash) VALUES (?, ?, ?, ?, ?)`,
  ),
  findByEmailKey: db.prepare(`SELECT * FROM users WHERE email_key = ?`),
  findById: db.prepare(`SELECT * FROM users WHERE id = ?`),
  insertSession: db.prepare(
    `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)`,
  ),
  findSession: db.prepare(
    `SELECT user_id FROM sessions WHERE token_hash = ? AND expires_at > datetime('now')`,
  ),
  deleteSession: db.prepare(`DELETE FROM sessions WHERE token_hash = ?`),
  deleteUserSessions: db.prepare(`DELETE FROM sessions WHERE user_id = ?`),
  deleteUserConversations: db.prepare(`DELETE FROM conversations WHERE user_id = ?`),
  deleteUser: db.prepare(`DELETE FROM users WHERE id = ?`),
  deleteExpired: db.prepare(`DELETE FROM sessions WHERE expires_at <= datetime('now')`),
  claimConversations: db.prepare(
    `UPDATE conversations SET user_id = ?, anonymous_id = NULL
     WHERE user_id IS NULL AND anonymous_id = ?`,
  ),
};

export const normalizeEmail = (email: string): string => email.trim().toLowerCase();

export const toPublicUser = (user: UserRow): PublicUser => ({
  id: user.id,
  email: user.email,
  name: user.name,
  created_at: user.created_at,
  email_verified: user.email_verified === 1,
  mfa_enabled: user.totp_enabled === 1 && (user.totp_secret ?? null) !== null,
});

export function findUserByEmail(email: string): UserRow | undefined {
  return statements.findByEmailKey.get(normalizeEmail(email)) as unknown as
    | UserRow
    | undefined;
}

export function findUserById(id: string): UserRow | undefined {
  return statements.findById.get(id) as unknown as UserRow | undefined;
}

export function createUser(input: {
  email: string;
  name: string;
  passwordHash: string;
}): UserRow {
  const id = randomUUID();
  statements.insertUser.run(
    id,
    input.email.trim(),
    normalizeEmail(input.email),
    input.name.trim(),
    input.passwordHash,
  );
  const created = findUserById(id);
  if (!created) throw new Error(`User ${id} vanished immediately after insert`);
  return created;
}

const hashToken = (token: string): string =>
  createHash('sha256').update(token).digest('hex');

/** Creates a session and returns the raw token, which is stored only in the cookie. */
export function createSession(userId: string): { token: string; expiresAt: Date } {
  const token = randomBytes(32).toString('hex');
  const expiresAt = new Date(Date.now() + SESSION_TTL_DAYS * 24 * 60 * 60 * 1000);
  statements.insertSession.run(
    hashToken(token),
    userId,
    expiresAt.toISOString().replace('T', ' ').slice(0, 19),
  );
  return { token, expiresAt };
}

export function findSessionUserId(token: string): string | undefined {
  const row = statements.findSession.get(hashToken(token)) as unknown as
    | { user_id: string }
    | undefined;
  return row?.user_id;
}

export function destroySession(token: string): void {
  statements.deleteSession.run(hashToken(token));
}

/** Signs the user out everywhere: every session row for the account goes. */
export function destroyAllSessions(userId: string): number {
  return Number(statements.deleteUserSessions.run(userId).changes);
}

/**
 * Deletes the account and the data it owns.
 *
 * `conversations.user_id` carries ON DELETE CASCADE, but the explicit delete
 * keeps the intent readable and covers rows written before the foreign key
 * existed. Sessions cascade with the user row; guest conversations are keyed by
 * anonymous_id and deliberately survive, since they are not this account's data.
 */
export function deleteAccount(userId: string): void {
  statements.deleteUserConversations.run(userId);
  statements.deleteUser.run(userId);
}

export function purgeExpiredSessions(): number {
  return Number(statements.deleteExpired.run().changes);
}

/** Purges expired rows from the new user_sessions table. */
export function purgeExpiredUserSessions(): number {
  const database = db;
  const result = database
    .prepare(`DELETE FROM user_sessions WHERE expires_at <= datetime('now')`)
    .run();
  return Number(result.changes);
}

/**
 * Stores a new email-verification challenge.
 *
 * Only the SHA-256 digest is persisted, so a database leak cannot be replayed
 * to verify an address. The raw token exists solely in the emailed link.
 */
export function setEmailVerificationToken(userId: string, tokenHash: string, expiresAt: Date): void {
  db.prepare(
    `UPDATE users
     SET email_verification_token = ?, email_verification_expires_at = ?, updated_at = strftime('%Y-%m-%d %H:%M:%f', 'now')
     WHERE id = ?`,
  ).run(tokenHash, expiresAt.toISOString(), userId);
}

/** Verifies an address by its raw token; returns the updated user. */
export function confirmEmailVerification(token: string): UserRow | undefined {
  const digest = hashToken(token);
  const candidate = db
    .prepare(
      `SELECT * FROM users
       WHERE email_verification_token = ?
         AND email_verification_expires_at IS NOT NULL
         AND email_verification_expires_at > strftime('%Y-%m-%d %H:%M:%f', 'now')
       LIMIT 1`,
    )
    .get(digest) as unknown as UserRow | undefined;
  if (candidate === undefined) return undefined;

  db.prepare(
    `UPDATE users
     SET email_verified = 1, email_verification_token = NULL, email_verification_expires_at = NULL,
         updated_at = strftime('%Y-%m-%d %H:%M:%f', 'now')
     WHERE id = ?`,
  ).run(candidate.id);
  return findUserById(candidate.id);
}

/** Stores a pending TOTP secret and its hashed backup codes. */
export function setTotpSetup(
  userId: string,
  secret: string,
  backupCodes: readonly string[],
): void {
  db.prepare(
    `UPDATE users
     SET totp_secret = ?, totp_backup_codes = ?, totp_enabled = 0,
         updated_at = strftime('%Y-%m-%d %H:%M:%f', 'now')
     WHERE id = ?`,
  ).run(secret, JSON.stringify(backupCodes), userId);
}

export function enableTotp(userId: string): void {
  db.prepare(
    `UPDATE users SET totp_enabled = 1, updated_at = strftime('%Y-%m-%d %H:%M:%f', 'now') WHERE id = ?`,
  ).run(userId);
}

export function disableTotp(userId: string): void {
  db.prepare(
    `UPDATE users
     SET totp_enabled = 0, totp_secret = NULL, totp_backup_codes = NULL,
         updated_at = strftime('%Y-%m-%d %H:%M:%f', 'now')
     WHERE id = ?`,
  ).run(userId);
}

/** Removes one consumed backup code from the stored list. */
export function updateBackupCodes(userId: string, remaining: readonly string[]): void {
  db.prepare(
    `UPDATE users SET totp_backup_codes = ?, updated_at = strftime('%Y-%m-%d %H:%M:%f', 'now') WHERE id = ?`,
  ).run(JSON.stringify(remaining), userId);
}

/**
 * Moves conversations started anonymously in this browser onto the new account,
 * so signing up does not appear to discard the chat you just had.
 */
export function claimConversations(fromOwnerId: string, toUserId: string): number {
  if (fromOwnerId === toUserId) return 0;
  return Number(statements.claimConversations.run(toUserId, fromOwnerId).changes);
}

// ---------------------------------------------------------------------------
// Google Sign-In (Firebase) accounts
// ---------------------------------------------------------------------------

/** The identity a verified Firebase ID token asserts. */
export interface GoogleProfile {
  googleUid: string;
  email: string;
  name?: string;
  avatarUrl?: string;
}

/**
 * True for an account created through Google that has never set a password.
 *
 * `password_hash` is `''` rather than NULL because databases created before
 * this feature declared the column NOT NULL, and SQLite cannot relax that in
 * place. Both spellings mean the same thing: there is no password to verify.
 */
export function isGoogleOnlyAccount(user: Pick<UserRow, 'password_hash'>): boolean {
  return (user.password_hash ?? '') === '';
}

export function findUserByGoogleUid(googleUid: string): UserRow | undefined {
  return db.prepare(`SELECT * FROM users WHERE google_uid = ?`).get(googleUid) as unknown as
    | UserRow
    | undefined;
}

function adminEmails(): string[] {
  // config already trims, lowercases and drops empty entries.
  return config.adminEmails.map((entry) => normalizeEmail(entry)).filter((entry) => entry !== '');
}

/**
 * Resolves a Google identity to a local account, creating or linking as needed.
 *
 * Order matters:
 *
 *   1. The Firebase subject already exists  → refresh a missing avatar.
 *   2. An email/password account already owns that address → attach the
 *      subject and mark the address verified, keeping the existing password so
 *      both sign-in methods work for the same account.
 *   3. Otherwise a new account is created with no password.
 *
 * Matching on the subject first is what stops a second Google account with a
 * recycled email from taking over an account it does not own.
 */
export function findOrCreateGoogleUser(profile: GoogleProfile): UserRow {
  const googleUid = profile.googleUid.trim();
  const email = normalizeEmail(profile.email);
  if (googleUid === '' || email === '' || !email.includes('@')) {
    throw new Error('A Google profile needs both a subject and an email address');
  }
  const avatarUrl = (profile.avatarUrl ?? '').trim();

  const byUid = findUserByGoogleUid(googleUid);
  if (byUid !== undefined) {
    if ((byUid.avatar_url ?? '') === '' && avatarUrl !== '') {
      db.prepare(
        `UPDATE users SET avatar_url = ?, updated_at = strftime('%Y-%m-%d %H:%M:%f', 'now') WHERE id = ?`,
      ).run(avatarUrl, byUid.id);
    }
    return findUserById(byUid.id) as UserRow;
  }

  const byEmail = findUserByEmail(email);
  if (byEmail !== undefined) {
    // Link, do not overwrite: password_hash stays so the owner can still sign
    // in with the password they already chose.
    db.prepare(
      `UPDATE users
       SET google_uid = ?, email_verified = 1, email_verification_token = NULL,
           email_verification_expires_at = NULL,
           avatar_url = COALESCE(NULLIF(avatar_url, ''), ?),
           updated_at = strftime('%Y-%m-%d %H:%M:%f', 'now')
       WHERE id = ?`,
    ).run(googleUid, avatarUrl === '' ? null : avatarUrl, byEmail.id);
    db.prepare(`INSERT OR IGNORE INTO user_settings (user_id) VALUES (?)`).run(byEmail.id);
    return findUserById(byEmail.id) as UserRow;
  }

  const id = randomUUID();
  const name = (profile.name ?? '').trim() || email.split('@')[0] || 'User';
  const role = adminEmails().includes(email) ? 'admin' : 'user';
  db.prepare(
    `INSERT INTO users
       (id, email, email_key, name, password_hash, role, email_verified, google_uid, auth_provider, avatar_url)
     VALUES (?, ?, ?, ?, '', ?, 1, ?, 'google', ?)`,
  ).run(id, profile.email.trim(), email, name, role, googleUid, avatarUrl === '' ? null : avatarUrl);

  // Settings are normally created lazily on first read; a Google sign-up is the
  // one path that would otherwise leave a fresh account with no row at all.
  db.prepare(`INSERT OR IGNORE INTO user_settings (user_id) VALUES (?)`).run(id);

  const created = findUserById(id);
  if (created === undefined) throw new Error(`User ${id} vanished immediately after insert`);
  return created;
}

// ---------------------------------------------------------------------------
// Password reset tokens (single use, SHA-256 hashed at rest)
// ---------------------------------------------------------------------------

/**
 * Stores a new reset token and retires any unused predecessor.
 *
 * Retiring the old row is what makes "the link in the newest email" the only
 * working one: requesting a second reset does not leave the first alive.
 */
export function createPasswordResetToken(userId: string, tokenHash: string, expiresAt: string): void {
  const now = new Date().toISOString();
  db.prepare(`UPDATE password_reset_tokens SET used_at = ? WHERE user_id = ? AND used_at IS NULL`).run(
    now,
    userId,
  );
  db.prepare(
    `INSERT INTO password_reset_tokens (id, user_id, token_hash, expires_at, used_at, created_at)
     VALUES (?, ?, ?, ?, NULL, ?)`,
  ).run(randomUUID(), userId, tokenHash, expiresAt, now);
}

/**
 * Consumes a reset token and sets the new password in one transaction.
 *
 * Returns undefined for an unknown, expired or already-used token — the caller
 * answers the same 400 for all three, so a token cannot be probed. On success
 * every session for the account is deleted first: a reset is the one moment a
 * stolen cookie must stop working immediately. The caller then issues a fresh
 * session for the browser that performed the reset.
 */
export function consumePasswordResetToken(
  tokenHash: string,
  newPasswordHash: string,
): UserRow | undefined {
  const database = db;
  const now = new Date().toISOString();

  database.exec('BEGIN IMMEDIATE');
  try {
    const row = database
      .prepare(
        `SELECT id, user_id FROM password_reset_tokens
         WHERE token_hash = ? AND used_at IS NULL AND expires_at > ?
         LIMIT 1`,
      )
      .get(tokenHash, now) as { id: string; user_id: string } | undefined;

    if (row === undefined) {
      database.exec('ROLLBACK');
      return undefined;
    }

    database
      .prepare(`UPDATE password_reset_tokens SET used_at = ? WHERE id = ?`)
      .run(now, row.id);
    database
      .prepare(
        `UPDATE users
         SET password_hash = ?, email_verified = 1,
             updated_at = strftime('%Y-%m-%d %H:%M:%f', 'now')
         WHERE id = ?`,
      )
      .run(newPasswordHash, row.user_id);
    // A password reset revokes every existing session, then the route issues a
    // new one for whoever proved control of the mailbox.
    database.prepare(`DELETE FROM sessions WHERE user_id = ?`).run(row.user_id);
    database.prepare(`DELETE FROM user_sessions WHERE user_id = ?`).run(row.user_id);

    database.exec('COMMIT');
    return findUserById(row.user_id);
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  }
}

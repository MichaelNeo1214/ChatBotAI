/**
 * Repository layer for users, user_settings, and user_sessions.
 * Strict user_id ownership isolation on every query.
 */

import { db } from '../index.ts';
import type { SQLInputValue } from 'node:sqlite';
import { toSqlValue } from './sql.ts';
import { randomUUID, createHash, timingSafeEqual } from 'node:crypto';

export interface UserRow {
  id: string;
  email: string;
  email_key: string;
  name: string;
  password_hash: string;
  role: 'user' | 'admin' | 'superadmin';
  status: 'active' | 'suspended' | 'deleted';
  email_verified: number;
  email_verification_token?: string;
  email_verification_expires_at?: string;
  password_reset_token?: string;
  password_reset_expires_at?: string;
  totp_secret?: string;
  totp_backup_codes?: string;
  profile_avatar_url?: string;
  created_at: string;
  updated_at: string;
}

export type PublicUser = Pick<
  UserRow,
  'id' | 'email' | 'name' | 'role' | 'status' | 'email_verified' | 'created_at'
>;

export interface UserSettingsRow {
  user_id: string;
  theme: 'light' | 'dark' | 'system';
  accent_color: string;
  ui_language: string;
  response_language: string;
  timezone: string;
  font_size: 'small' | 'medium' | 'large';
  density: 'compact' | 'comfortable';
  sidebar_collapsed: number;
  keyboard_shortcuts: string;
  sound_enabled: number;
  animation_enabled: number;
  high_contrast: number;
  reduced_motion: number;
  enter_to_send: number;
  auto_scroll: number;
  default_model_id?: string;
  default_user_custom_model_id?: string;
  default_mode: 'fast' | 'reasoning' | 'high-quality' | 'coding' | 'creative' | 'low-latency';
  custom_system_instruction?: string;
  data_usage_opt_in: number;
  allow_byok_fallback_to_free: number;
  chat_history_enabled: number;
  memory_enabled: number;
  temporary_chat_memory_read: number;
  /** Personalization (Section 8). */
  preferred_language: string;
  response_length: 'short' | 'balanced' | 'detailed';
  response_style: 'balanced' | 'concise' | 'explanatory' | 'creative';
  tone: 'neutral' | 'formal' | 'casual';
  coding_language: string;
  formatting: 'markdown' | 'plain' | 'bullets';
  custom_instructions?: string;
  profile_display_name?: string;
  profile_occupation?: string;
  profile_location?: string;
  profile_about?: string;
  created_at: string;
  updated_at: string;
}

export interface UserSessionRow {
  id: string;
  user_id?: string;
  session_id: string;
  device_info?: string;
  ip_hash?: string;
  expires_at: string;
  last_active_at: string;
  revoked_at?: string;
  guest_converted_to_user_id?: string;
  created_at: string;
}

// Legacy sessions table used by existing auth code
export interface LegacySessionRow {
  token_hash: string;
  user_id: string;
  created_at: string;
  expires_at: string;
}

const NOW_MS = `strftime('%Y-%m-%d %H:%M:%f', 'now')`;

// ---------------------------------------------------------------------------
// Users
// ---------------------------------------------------------------------------

export function createUser(input: {
  email: string;
  name: string;
  passwordHash: string;
  role?: UserRow['role'];
}): UserRow {
  const id = randomUUID();
  const emailKey = input.email.trim().toLowerCase();
  const role = input.role ?? 'user';
  const stmt = db.prepare(
    `INSERT INTO users (id, email, email_key, name, password_hash, role, status, email_verified)
     VALUES (?, ?, ?, ?, ?, ?, 'active', 0)`,
  );
  stmt.run(id, input.email.trim(), emailKey, input.name.trim(), input.passwordHash, role);
  const created = findUserById(id);
  if (!created) throw new Error(`User ${id} vanished immediately after insert`);
  return created;
}

export function findUserByEmail(email: string): UserRow | undefined {
  return db
    .prepare(`SELECT * FROM users WHERE email_key = ?`)
    .get(email.trim().toLowerCase()) as unknown as UserRow | undefined;
}

export function findUserById(id: string): UserRow | undefined {
  return db.prepare(`SELECT * FROM users WHERE id = ?`).get(id) as unknown as UserRow | undefined;
}

export function findUserByVerificationToken(token: string): UserRow | undefined {
  return db
    .prepare(`SELECT * FROM users WHERE email_verification_token = ? AND email_verification_expires_at > datetime('now')`)
    .get(token) as unknown as UserRow | undefined;
}

export function findUserByResetToken(token: string): UserRow | undefined {
  return db
    .prepare(`SELECT * FROM users WHERE password_reset_token = ? AND password_reset_expires_at > datetime('now')`)
    .get(token) as unknown as UserRow | undefined;
}

export function updateUser(id: string, fields: Partial<Pick<UserRow, 'name' | 'email' | 'role' | 'status' | 'profile_avatar_url' | 'email_verified' | 'totp_secret' | 'totp_backup_codes'>>): boolean {
  const sets: string[] = [];
  const values: SQLInputValue[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    sets.push(`${key} = ?`);
    values.push(toSqlValue(value));
  }
  if (sets.length === 0) return false;
  sets.push(`updated_at = ${NOW_MS}`);
  values.push(id);
  const stmt = db.prepare(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`);
  return stmt.run(...values).changes > 0;
}

export function setEmailVerification(id: string, token: string, expiresAt: string): void {
  db.prepare(
    `UPDATE users SET email_verification_token = ?, email_verification_expires_at = ?, updated_at = ${NOW_MS} WHERE id = ?`,
  ).run(token, expiresAt, id);
}

export function clearEmailVerification(id: string): void {
  db.prepare(
    `UPDATE users SET email_verified = 1, email_verification_token = NULL, email_verification_expires_at = NULL, updated_at = ${NOW_MS} WHERE id = ?`,
  ).run(id);
}

export function setPasswordReset(id: string, token: string, expiresAt: string): void {
  db.prepare(
    `UPDATE users SET password_reset_token = ?, password_reset_expires_at = ?, updated_at = ${NOW_MS} WHERE id = ?`,
  ).run(token, expiresAt, id);
}

export function clearPasswordReset(id: string): void {
  db.prepare(
    `UPDATE users SET password_reset_token = NULL, password_reset_expires_at = NULL, updated_at = ${NOW_MS} WHERE id = ?`,
  ).run(id);
}

export function deleteUser(id: string): void {
  db.prepare(`DELETE FROM users WHERE id = ?`).run(id);
}

export function toPublicUser(user: UserRow): PublicUser {
  return {
    id: user.id,
    email: user.email,
    name: user.name,
    role: user.role,
    status: user.status,
    email_verified: user.email_verified,
    created_at: user.created_at,
  };
}

// ---------------------------------------------------------------------------
// User settings
// ---------------------------------------------------------------------------

export function upsertUserSettings(userId: string, settings: Partial<UserSettingsRow>): UserSettingsRow {
  const existing = getUserSettings(userId);
  if (existing) {
    const sets: string[] = [];
    const values: SQLInputValue[] = [];
    for (const [key, value] of Object.entries(settings)) {
      if (value === undefined) continue;
      sets.push(`${key} = ?`);
      values.push(toSqlValue(value));
    }
    if (sets.length > 0) {
      sets.push(`updated_at = ${NOW_MS}`);
      values.push(userId);
      db.prepare(`UPDATE user_settings SET ${sets.join(', ')} WHERE user_id = ?`).run(...values);
    }
    return getUserSettings(userId)!;
  }
  const id = randomUUID();
  const defaults: UserSettingsRow = {
    user_id: userId,
    theme: 'system',
    accent_color: '#3b82f6',
    ui_language: 'en',
    response_language: 'en',
    timezone: 'UTC',
    font_size: 'medium',
    density: 'comfortable',
    sidebar_collapsed: 0,
    keyboard_shortcuts: '{}',
    sound_enabled: 1,
    animation_enabled: 1,
    high_contrast: 0,
    reduced_motion: 0,
    enter_to_send: 1,
    auto_scroll: 1,
    default_mode: 'fast',
    data_usage_opt_in: 0,
    allow_byok_fallback_to_free: 0,
    chat_history_enabled: 1,
    memory_enabled: 1,
    temporary_chat_memory_read: 0,
    preferred_language: 'en',
    response_length: 'balanced',
    response_style: 'balanced',
    tone: 'neutral',
    coding_language: 'auto',
    formatting: 'markdown',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    ...settings,
  };
  const cols = Object.keys(defaults).join(', ');
  const placeholders = Object.keys(defaults).map(() => '?').join(', ');
  const vals = Object.values(defaults);
  db.prepare(`INSERT INTO user_settings (${cols}) VALUES (${placeholders})`).run(...vals);
  return getUserSettings(userId)!;
}

export function getUserSettings(userId: string): UserSettingsRow | undefined {
  return db
    .prepare(`SELECT * FROM user_settings WHERE user_id = ?`)
    .get(userId) as unknown as UserSettingsRow | undefined;
}

// ---------------------------------------------------------------------------
// User sessions (new table)
//
// NOTE: The legacy `sessions` table is still used by existing auth code
// (auth.ts, cookies.ts). Both tables coexist; new code should use
// user_sessions, legacy code keeps using sessions.
// ---------------------------------------------------------------------------

export function createUserSession(input: {
  userId?: string;
  sessionId: string;
  deviceInfo?: string;
  ipHash?: string;
  expiresAt: string;
}): UserSessionRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO user_sessions (id, user_id, session_id, device_info, ip_hash, expires_at, last_active_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.userId ?? null,
    input.sessionId,
    input.deviceInfo ?? null,
    input.ipHash ?? null,
    input.expiresAt,
    input.expiresAt,
  );
  const row = db
    .prepare(`SELECT * FROM user_sessions WHERE session_id = ?`)
    .get(input.sessionId) as unknown as UserSessionRow | undefined;
  if (!row) throw new Error(`Session ${input.sessionId} vanished immediately after insert`);
  return row;
}

export function getUserSession(sessionId: string): UserSessionRow | undefined {
  return db
    .prepare(`SELECT * FROM user_sessions WHERE session_id = ? AND revoked_at IS NULL`)
    .get(sessionId) as unknown as UserSessionRow | undefined;
}

export function getUserSessionsByUser(userId: string): UserSessionRow[] {
  return db
    .prepare(`SELECT * FROM user_sessions WHERE user_id = ? AND revoked_at IS NULL ORDER BY last_active_at DESC`)
    .all(userId) as unknown as UserSessionRow[];
}

export function updateUserSessionLastActive(sessionId: string): void {
  db.prepare(
    `UPDATE user_sessions SET last_active_at = ${NOW_MS} WHERE session_id = ?`,
  ).run(sessionId);
}

export function revokeUserSession(sessionId: string): boolean {
  const result = db.prepare(
    `UPDATE user_sessions SET revoked_at = ${NOW_MS} WHERE session_id = ? AND revoked_at IS NULL`,
  ).run(sessionId);
  return result.changes > 0;
}

export function revokeAllUserSessions(userId: string): number {
  const result = db.prepare(
    `UPDATE user_sessions SET revoked_at = ${NOW_MS} WHERE user_id = ? AND revoked_at IS NULL`,
  ).run(userId);
  return Number(result.changes);
}

export function purgeExpiredUserSessions(): number {
  const result = db.prepare(
    `DELETE FROM user_sessions WHERE expires_at <= datetime('now')`,
  ).run();
  return Number(result.changes);
}

// ---------------------------------------------------------------------------
// Legacy sessions (existing auth code)
// ---------------------------------------------------------------------------

export function createLegacySession(tokenHash: string, userId: string, expiresAt: string): void {
  db.prepare(
    `INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, ?)`,
  ).run(tokenHash, userId, expiresAt);
}

export function findLegacySession(tokenHash: string): LegacySessionRow | undefined {
  return db
    .prepare(`SELECT * FROM sessions WHERE token_hash = ? AND expires_at > datetime('now')`)
    .get(tokenHash) as unknown as LegacySessionRow | undefined;
}

export function deleteLegacySession(tokenHash: string): void {
  db.prepare(`DELETE FROM sessions WHERE token_hash = ?`).run(tokenHash);
}

export function deleteUserLegacySessions(userId: string): number {
  const result = db.prepare(`DELETE FROM sessions WHERE user_id = ?`).run(userId);
  return Number(result.changes);
}

export function purgeExpiredLegacySessions(): number {
  const result = db.prepare(`DELETE FROM sessions WHERE expires_at <= datetime('now')`).run();
  return Number(result.changes);
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

export function compareTokens(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  return timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));
}

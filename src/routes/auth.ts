import { createHash, randomBytes } from 'node:crypto';
import { Router } from 'express';
import { isProduction } from '../config.ts';
import { clearSessionCookie, readCookie, setSessionCookie, SESSION_COOKIE } from '../auth/cookies.ts';
import { DUMMY_HASH, hashPassword, verifyPassword } from '../auth/password.ts';
import {
  consumeBackupCode,
  generateBackupCodes,
  generateTotpSecret,
  totpUri,
  verifyTotp,
} from '../auth/totp.ts';
import { rateLimit } from '../middleware/rate-limit.ts';
import {
  claimConversations,
  confirmEmailVerification,
  consumePasswordResetToken,
  createPasswordResetToken,
  createSession,
  createUser,
  deleteAccount,
  destroyAllSessions,
  destroySession,
  disableTotp,
  enableTotp,
  findOrCreateGoogleUser,
  findUserByEmail,
  findUserById,
  isGoogleOnlyAccount,
  normalizeEmail,
  setEmailVerificationToken,
  setTotpSetup,
  toPublicUser,
  updateBackupCodes,
} from '../db/users.ts';
import { getPublicFirebaseConfig, verifyFirebaseIdToken } from '../services/auth/firebase.ts';
import { mailConfigured, resetLink, sendPasswordResetEmail } from '../services/auth/mailer.ts';
import {
  isDevTransport,
  publicOrigin,
  sendEmail,
  verificationEmailBody,
} from '../services/email.ts';
import { logApplication } from '../services/application-log.ts';
import { badRequest, HttpError } from '../middleware/errors.ts';
import { requireAuth } from '../middleware/owner.ts';

export const authRouter = Router();

/** Verification links live for 24 hours; a resend replaces the old token. */
const VERIFICATION_TTL_MS = 24 * 60 * 60 * 1000;

/** Password reset links live for 30 minutes and can be used exactly once. */
const PASSWORD_RESET_TTL_MS = 30 * 60 * 1000;

const MIN_PASSWORD_LENGTH = 8;
const MAX_PASSWORD_LENGTH = 200;
const MAX_NAME_LENGTH = 100;
const MAX_EMAIL_LENGTH = 254;

// Deliberately permissive: the point is to catch typos, not to adjudicate the
// RFC. Real verification is an emailed link, which this project does not send yet.
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** Scoped by IP and email so one attacker cannot lock out an entire office NAT. */
const attemptLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 10,
  key: (req) => `${req.ip ?? 'unknown'}:${normalizeEmail(String(req.body?.email ?? ''))}`,
});

function readCredentials(body: unknown): { email: string; password: string } {
  const { email, password } = (body ?? {}) as Record<string, unknown>;

  if (typeof email !== 'string' || email.trim() === '') {
    throw badRequest('Email is required');
  }
  if (email.length > MAX_EMAIL_LENGTH || !EMAIL_PATTERN.test(email.trim())) {
    throw badRequest('Enter a valid email address');
  }
  if (typeof password !== 'string' || password === '') {
    throw badRequest('Password is required');
  }
  return { email: email.trim(), password };
}

authRouter.post('/signup', attemptLimiter, async (req, res, next) => {
  try {
    const { email, password } = readCredentials(req.body);
    const { name } = (req.body ?? {}) as Record<string, unknown>;

    if (typeof name !== 'string' || name.trim() === '') {
      throw badRequest('Name is required');
    }
    if (name.trim().length > MAX_NAME_LENGTH) {
      throw badRequest(`Name must be at most ${MAX_NAME_LENGTH} characters`);
    }
    if (password.length < MIN_PASSWORD_LENGTH) {
      throw badRequest(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`);
    }
    if (password.length > MAX_PASSWORD_LENGTH) {
      throw badRequest(`Password must be at most ${MAX_PASSWORD_LENGTH} characters`);
    }
    if (findUserByEmail(email)) {
      throw new HttpError(409, 'An account with that email already exists');
    }

    const user = createUser({
      email,
      name: name.trim(),
      passwordHash: await hashPassword(password),
    });

    // Carry over whatever this browser chatted about before signing up.
    const claimed = claimConversations(req.anonymousId, user.id);

    const { token } = createSession(user.id);
    setSessionCookie(res, token);

    res.status(201).json({ user: toPublicUser(user), claimedConversations: claimed });
  } catch (error) {
    next(error);
  }
});

authRouter.post('/login', attemptLimiter, async (req, res, next) => {
  try {
    const { email, password } = readCredentials(req.body);
    const user = findUserByEmail(email);

    // A Google-created account has no password to check. Saying so is a better
    // answer than "incorrect password": the owner needs to know which button
    // (or which reset link) actually works for them.
    if (user !== undefined && isGoogleOnlyAccount(user)) {
      throw new HttpError(
        400,
        'This account uses Google Sign-In. Click "Continue with Google" or use "Forgot password?" to set a password.',
        { code: 'google_account_only' },
      );
    }

    // Verify against a dummy hash when the account is missing, so response time
    // does not reveal whether the email is registered.
    const valid = await verifyPassword(password, user?.password_hash ?? DUMMY_HASH);

    if (!user || !valid) {
      throw new HttpError(401, 'Incorrect email or password');
    }

    // An account with MFA enabled must present a valid TOTP code or one unused
    // backup code. The password alone never creates a session.
    if (user.totp_enabled === 1 && (user.totp_secret ?? '') !== '') {
      const rawCode = (req.body as Record<string, unknown> | undefined)?.['mfaCode'];
      const code = typeof rawCode === 'string' ? rawCode.trim() : '';
      if (code === '') {
        throw new HttpError(401, 'Enter your authenticator code to finish signing in', {
          code: 'mfa_required',
        });
      }

      const validTotp = verifyTotp(user.totp_secret as string, code);
      let validBackup = false;
      if (!validTotp) {
        const consumed = consumeBackupCode(user.totp_backup_codes ?? null, code);
        if (consumed.ok) {
          validBackup = true;
          updateBackupCodes(user.id, consumed.remaining);
        }
      }
      if (!validTotp && !validBackup) {
        logApplication({
          level: 'warn',
          scope: 'auth',
          message: 'Invalid MFA code rejected',
          metadata: { userId: user.id, ip: req.ip ?? null },
        });
        throw new HttpError(401, 'That authenticator code is not valid', { code: 'invalid_mfa_code' });
      }
    }

    const { token } = createSession(user.id);
    setSessionCookie(res, token);

    res.json({ user: toPublicUser(user) });
  } catch (error) {
    next(error);
  }
});

authRouter.post('/logout', (req, res) => {
  const token = readCookie(req.headers.cookie, SESSION_COOKIE);
  if (token) destroySession(token);
  clearSessionCookie(res);
  res.status(204).end();
});

/**
 * POST /api/auth/logout-all
 *
 * Drops every session for the signed-in account, so other browsers and devices
 * are signed out too. The cookie on this browser is cleared as well.
 */
authRouter.post('/logout-all', requireAuth, (req, res, next) => {
  try {
    const userId = req.userId as string;
    destroyAllSessions(userId);
    clearSessionCookie(res);
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

/**
 * DELETE /api/auth/account
 *
 * Permanently deletes the signed-in account and its conversations. The body
 * must carry `{ "confirm": true }` so a stray request cannot wipe an account.
 */
authRouter.delete('/account', requireAuth, (req, res, next) => {
  try {
    const { confirm } = (req.body ?? {}) as Record<string, unknown>;
    if (confirm !== true) {
      throw badRequest('Account deletion requires { "confirm": true }');
    }

    const userId = req.userId as string;
    deleteAccount(userId);
    clearSessionCookie(res);
    res.status(204).end();
  } catch (error) {
    next(error);
  }
});

authRouter.get('/me', (req, res) => {
  if (!req.userId) {
    res.json({ user: null });
    return;
  }
  const user = findUserById(req.userId);
  res.json({ user: user ? toPublicUser(user) : null });
});

// ---------------------------------------------------------------------------
// 23.1 Email verification
// ---------------------------------------------------------------------------

const verifyLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  key: (req) => `verify:${req.userId ?? req.ip ?? 'unknown'}`,
  code: 'rate_limited',
  message: 'Too many verification requests. Please wait a few minutes.',
});

/**
 * POST /api/auth/verify-email/request
 *
 * Issues a fresh 24-hour token and emails the link. With no SMTP relay the
 * message is stored in the dev outbox, and (outside production) the token is
 * also returned so the flow is testable without a mailbox.
 */
authRouter.post('/verify-email/request', requireAuth, verifyLimiter, async (req, res, next) => {
  try {
    const userId = req.userId as string;
    const user = findUserById(userId);
    if (!user) throw new HttpError(401, 'Sign in required', { code: 'auth_required' });
    if (user.email_verified === 1) {
      res.json({ status: 'already_verified', user: toPublicUser(user) });
      return;
    }

    const token = randomBytes(32).toString('hex');
    const expiresAt = new Date(Date.now() + VERIFICATION_TTL_MS);
    setEmailVerificationToken(userId, createHash('sha256').update(token).digest('hex'), expiresAt);

    const link = `${publicOrigin()}/?verify_email=${encodeURIComponent(token)}`;
    const delivery = await sendEmail({
      to: user.email,
      subject: 'Confirm your ChatBotAI email address',
      body: verificationEmailBody(link),
      category: 'security',
      userId,
    });

    res.json({
      status: 'sent',
      expires_at: expiresAt.toISOString(),
      transport: delivery.transport,
      // Development convenience only: production never returns the token.
      ...(isDevTransport() && process.env['NODE_ENV'] !== 'production'
        ? { dev_token: token, dev_link: link }
        : {}),
    });
  } catch (error) {
    next(error);
  }
});

/** POST /api/auth/verify-email/confirm — consumes the emailed token. */
authRouter.post('/verify-email/confirm', attemptLimiter, (req, res, next) => {
  try {
    const raw = (req.body as Record<string, unknown> | undefined)?.['token'];
    if (typeof raw !== 'string' || raw.trim() === '') throw badRequest('"token" is required');
    const user = confirmEmailVerification(raw.trim());
    if (!user) {
      throw new HttpError(400, 'That verification link is invalid or has expired', {
        code: 'invalid_verification_token',
      });
    }
    res.json({ status: 'verified', user: toPublicUser(user) });
  } catch (error) {
    next(error);
  }
});

// ---------------------------------------------------------------------------
// 23.1 Optional TOTP MFA
// ---------------------------------------------------------------------------

authRouter.post('/mfa/setup', requireAuth, (req, res, next) => {
  try {
    const userId = req.userId as string;
    const user = findUserById(userId);
    if (!user) throw new HttpError(401, 'Sign in required', { code: 'auth_required' });

    const secret = generateTotpSecret();
    const backupCodes = generateBackupCodes();
    // Stored pending: `totp_enabled` stays 0 until a code proves the app was
    // enrolled, so a half-finished setup cannot lock the account out.
    setTotpSetup(userId, secret, backupCodes.hashed);

    res.json({
      secret,
      otpauth_uri: totpUri({ secret, account: user.email }),
      backup_codes: backupCodes.plain,
      enabled: false,
    });
  } catch (error) {
    next(error);
  }
});

authRouter.post('/mfa/enable', requireAuth, attemptLimiter, (req, res, next) => {
  try {
    const userId = req.userId as string;
    const user = findUserById(userId);
    if (!user) throw new HttpError(401, 'Sign in required', { code: 'auth_required' });
    if ((user.totp_secret ?? '') === '') {
      throw badRequest('Start MFA setup before enabling it', { code: 'mfa_setup_required' });
    }

    const code = (req.body as Record<string, unknown> | undefined)?.['code'];
    if (typeof code !== 'string' || !verifyTotp(user.totp_secret as string, code)) {
      throw new HttpError(400, 'That code is not valid for the enrolled authenticator', {
        code: 'invalid_mfa_code',
      });
    }

    enableTotp(userId);
    const updated = findUserById(userId);
    res.json({ enabled: true, user: updated ? toPublicUser(updated) : null });
  } catch (error) {
    next(error);
  }
});

authRouter.post('/mfa/disable', requireAuth, attemptLimiter, async (req, res, next) => {
  try {
    const userId = req.userId as string;
    const user = findUserById(userId);
    if (!user) throw new HttpError(401, 'Sign in required', { code: 'auth_required' });

    const body = (req.body ?? {}) as Record<string, unknown>;
    if (typeof body['password'] !== 'string' || body['password'] === '') {
      throw badRequest('Your password is required to disable MFA');
    }
    const valid = await verifyPassword(body['password'], user.password_hash);
    if (!valid) throw new HttpError(401, 'Incorrect password', { code: 'invalid_password' });

    disableTotp(userId);
    const updated = findUserById(userId);
    res.json({ enabled: false, user: updated ? toPublicUser(updated) : null });
  } catch (error) {
    next(error);
  }
});

// ---------------------------------------------------------------------------
// Google Sign-In (Firebase) and emailed password reset
// ---------------------------------------------------------------------------

/** Never cached: the client SDK reads this once per page load. */
authRouter.get('/firebase-config', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.json(getPublicFirebaseConfig());
});

const googleLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  key: (req) => `google:${req.ip ?? 'unknown'}`,
  code: 'rate_limited',
  message: 'Too many Google sign-in attempts. Please wait a few minutes.',
});

/**
 * POST /api/auth/google — exchange a Firebase ID token for a session.
 *
 * The token is verified cryptographically (RS256 against Google's JWKS) before
 * anything is written, so a forged token cannot create or take over an account.
 * `email_verified` is required as well: an unverified address would let anyone
 * claim a mailbox they do not control.
 */
authRouter.post('/google', googleLimiter, async (req, res, next) => {
  try {
    if (!getPublicFirebaseConfig().enabled) {
      throw new HttpError(503, 'Google Sign-In is not configured on this deployment', {
        code: 'google_unavailable',
      });
    }

    const raw = (req.body as Record<string, unknown> | undefined)?.['idToken'];
    if (typeof raw !== 'string' || raw.trim() === '') {
      throw badRequest('"idToken" is required', { code: 'missing_id_token' });
    }

    const identity = await verifyFirebaseIdToken(raw.trim());
    if (identity === null) {
      throw new HttpError(401, 'That Google credential is not valid or has expired', {
        code: 'invalid_google_token',
      });
    }

    const user = findOrCreateGoogleUser({
      googleUid: identity.uid,
      email: identity.email,
      ...(identity.name !== undefined ? { name: identity.name } : {}),
      ...(identity.picture !== undefined ? { avatarUrl: identity.picture } : {}),
    });

    const claimed = claimConversations(req.anonymousId, user.id);
    const { token } = createSession(user.id);
    setSessionCookie(res, token);

    logApplication({
      level: 'info',
      scope: 'auth',
      message: 'Google sign-in completed',
      metadata: { userId: user.id, ip: req.ip ?? null },
    });

    res.json({ user: toPublicUser(user), claimedConversations: claimed });
  } catch (error) {
    next(error);
  }
});

const resetRequestLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 5,
  key: (req) => `reset:${req.ip ?? 'unknown'}:${normalizeEmail(String(req.body?.email ?? ''))}`,
  code: 'rate_limited',
  message: 'Too many password reset requests. Please wait a few minutes.',
});

/** Single wording for every request, so the answer cannot reveal an account. */
const RESET_REQUEST_MESSAGE =
  'If an account exists for that email, a password reset link has been sent.';

/**
 * POST /api/auth/password-reset/request
 *
 * Always 200 with the same sentence: a different status or wording for a
 * registered address turns this endpoint into an account enumeration oracle.
 * The link is only emailed when the account exists, of course.
 *
 * With no SMTP relay and outside production, `devResetUrl` is returned so the
 * flow can be completed end to end on a local or preview deployment.
 */
authRouter.post('/password-reset/request', resetRequestLimiter, async (req, res, next) => {
  try {
    const raw = (req.body as Record<string, unknown> | undefined)?.['email'];
    const email = typeof raw === 'string' ? raw.trim() : '';
    const user = EMAIL_PATTERN.test(email) ? findUserByEmail(email) : undefined;

    let devResetUrl: string | undefined;

    if (user !== undefined) {
      const token = randomBytes(32).toString('hex');
      const tokenHash = createHash('sha256').update(token).digest('hex');
      const expiresAt = new Date(Date.now() + PASSWORD_RESET_TTL_MS).toISOString();
      createPasswordResetToken(user.id, tokenHash, expiresAt);

      const link = resetLink(token);
      const delivery = await sendPasswordResetEmail({
        to: user.email,
        ...(user.name !== undefined ? { name: user.name } : {}),
        resetUrl: link,
        expiresMinutes: Math.round(PASSWORD_RESET_TTL_MS / 60_000),
      });

      if (!delivery.delivered && !isProduction && !mailConfigured()) devResetUrl = link;
    }

    res.json({
      ok: true,
      message: RESET_REQUEST_MESSAGE,
      ...(devResetUrl !== undefined ? { devResetUrl } : {}),
    });
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/auth/password-reset/confirm
 *
 * Consumes the single-use token, replaces the password, revokes every existing
 * session for the account and signs this browser in with a fresh cookie.
 */
authRouter.post('/password-reset/confirm', attemptLimiter, async (req, res, next) => {
  try {
    const body = (req.body ?? {}) as Record<string, unknown>;
    const rawToken = body['token'];
    const newPassword = body['newPassword'];

    if (typeof rawToken !== 'string' || rawToken.trim() === '') {
      throw badRequest('"token" is required', { code: 'missing_reset_token' });
    }
    if (typeof newPassword !== 'string' || newPassword === '') {
      throw badRequest('A new password is required', { code: 'missing_password' });
    }
    if (newPassword.length < MIN_PASSWORD_LENGTH) {
      throw badRequest(`Password must be at least ${MIN_PASSWORD_LENGTH} characters`, {
        code: 'weak_password',
      });
    }
    if (newPassword.length > MAX_PASSWORD_LENGTH) {
      throw badRequest(`Password must be at most ${MAX_PASSWORD_LENGTH} characters`, {
        code: 'weak_password',
      });
    }

    const tokenHash = createHash('sha256').update(rawToken.trim()).digest('hex');
    const user = consumePasswordResetToken(tokenHash, await hashPassword(newPassword));
    if (user === undefined) {
      throw new HttpError(400, 'That reset link is invalid, has expired, or has already been used', {
        code: 'invalid_reset_token',
      });
    }

    // The old sessions are already gone; this is the browser that proved it
    // controls the mailbox, so it gets the only valid session.
    const session = createSession(user.id);
    setSessionCookie(res, session.token);

    logApplication({
      level: 'info',
      scope: 'auth',
      message: 'Password reset completed',
      metadata: { userId: user.id, ip: req.ip ?? null },
    });

    res.json({ ok: true, user: toPublicUser(user) });
  } catch (error) {
    next(error);
  }
});

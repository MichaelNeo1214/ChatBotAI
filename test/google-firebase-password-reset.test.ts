import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import vm from 'node:vm';
import type { CookieJar, TestServer } from './helpers.ts';

/**
 * Google Sign-In (Firebase) and the emailed password-reset flow.
 *
 * Everything here is offline. The ID-token verifier is injected, so no request
 * ever reaches Google's JWKS, and SMTP is deliberately unconfigured, which also
 * exercises the stdout/devResetUrl fallback a preview deployment uses.
 */
process.env.DATABASE_PATH = path.join(tmpdir(), `chatbotai-auth-google-${randomUUID()}.db`);
process.env.AI_PROVIDER = 'mock';
process.env.CHAT_RATE_LIMIT_PER_OWNER = '1000';
process.env.CHAT_RATE_LIMIT_PER_IP = '1000';
process.env.NODE_ENV = 'test';
// A complete, enabled Firebase web config: all four values are public.
process.env.FIREBASE_API_KEY = 'test-api-key';
process.env.FIREBASE_AUTH_DOMAIN = 'chatbotai-test.firebaseapp.com';
process.env.FIREBASE_PROJECT_ID = 'chatbotai-test';
process.env.FIREBASE_APP_ID = '1:1234567890:web:abcdef';
for (const key of ['SMTP_HOST', 'SMTP_USER', 'SMTP_PASS']) delete process.env[key];

const { CookieJar: Jar, createTestServer } = await import('./helpers.ts');
const { setFirebaseTokenVerifier, verifyFirebaseIdToken } = await import(
  '../src/services/auth/firebase.ts'
);
const { sendPasswordResetEmail, resetLink } = await import('../src/services/auth/mailer.ts');
const { createPasswordResetToken, findUserByEmail } = await import('../src/db/users.ts');

interface Identity {
  uid: string;
  email: string;
  emailVerified: boolean;
  name?: string;
  picture?: string;
}

/** token → identity. Anything absent is an invalid token. */
const identities = new Map<string, Identity>();

let server: TestServer;
let counter = 0;

before(async () => {
  server = await createTestServer();
  setFirebaseTokenVerifier(async (token) => identities.get(token) ?? null);
});

after(async () => {
  setFirebaseTokenVerifier(undefined);
  await server.close();
});

function freshJar(label: string): CookieJar {
  counter += 1;
  return new Jar({ baseUrl: server.baseUrl, name: `${label}-${counter}` });
}

function freshEmail(label: string): string {
  return `${label}.${Date.now()}.${Math.floor(Math.random() * 1e6)}@example.com`;
}

function tokenFor(identity: Identity): string {
  const token = `test-token-${randomUUID()}`;
  identities.set(token, identity);
  return token;
}

/** Signs up an email account and returns its credentials and id. */
async function emailAccount(label: string): Promise<{
  jar: CookieJar;
  email: string;
  password: string;
  id: string;
}> {
  const jar = freshJar(label);
  const email = freshEmail(label);
  const password = 'correct horse battery';
  const res = await jar.post('/api/auth/signup', { name: label, email, password });
  assert.equal(res.status, 201, await res.clone().text());
  const body = (await res.json()) as { user: { id: string } };
  return { jar, email, password, id: body.user.id };
}

describe('GET /api/auth/firebase-config', () => {
  test('exposes the public web config and no server secret', async () => {
    const jar = freshJar('config');
    const res = await jar.get('/api/auth/firebase-config');
    assert.equal(res.status, 200);
    assert.match(res.headers.get('cache-control') ?? '', /no-store/);

    const body = (await res.json()) as {
      enabled: boolean;
      config: Record<string, string>;
    };
    assert.equal(body.enabled, true);
    assert.equal(body.config.apiKey, 'test-api-key');
    assert.equal(body.config.projectId, 'chatbotai-test');
    assert.equal(body.config.authDomain, 'chatbotai-test.firebaseapp.com');
    // The service-account credentials are never part of a browser config.
    assert.equal('privateKey' in body.config, false);
    assert.equal('clientEmail' in body.config, false);
  });
});

describe('POST /api/auth/google', () => {
  test('creates an account from a verified ID token', async () => {
    const jar = freshJar('google-new');
    const email = freshEmail('google.new');
    const idToken = tokenFor({ uid: `uid-${randomUUID()}`, email, emailVerified: true, name: 'Google Person' });

    const res = await jar.post('/api/auth/google', { idToken });
    assert.equal(res.status, 200, await res.clone().text());
    const body = (await res.json()) as { user: { id: string; email: string; name: string } };
    assert.equal(body.user.email, email);
    assert.equal(body.user.name, 'Google Person');

    // The session cookie works like any other sign-in.
    const me = await jar.get('/api/auth/me');
    const meBody = (await me.json()) as { user: { id: string } | null };
    assert.equal(meBody.user?.id, body.user.id);

    const row = findUserByEmail(email);
    assert.ok(row, 'the account exists in the database');
    assert.equal(row.auth_provider, 'google');
    assert.equal(row.google_uid !== null && row.google_uid !== undefined, true);
    assert.equal(row.email_verified, 1);
    assert.equal(row.password_hash, '', 'a Google-only account stores no password');
  });

  test('is idempotent for the same Google subject', async () => {
    const email = freshEmail('google.repeat');
    const uid = `uid-${randomUUID()}`;
    const first = freshJar('google-repeat-1');
    const second = freshJar('google-repeat-2');
    const idToken = tokenFor({ uid, email, emailVerified: true });

    const a = (await (await first.post('/api/auth/google', { idToken })).json()) as {
      user: { id: string };
    };
    const b = (await (await second.post('/api/auth/google', { idToken })).json()) as {
      user: { id: string };
    };
    assert.equal(a.user.id, b.user.id, 'the same subject resolves to one account');
  });

  test('links to an existing email account and keeps its password', async () => {
    const account = await emailAccount('link');
    await account.jar.post('/api/auth/logout', {});

    const idToken = tokenFor({ uid: `uid-${randomUUID()}`, email: account.email, emailVerified: true });
    const googleJar = freshJar('link-google');
    const res = await googleJar.post('/api/auth/google', { idToken });
    assert.equal(res.status, 200, await res.clone().text());
    const body = (await res.json()) as { user: { id: string } };
    assert.equal(body.user.id, account.id, 'the existing account is linked, not duplicated');

    // Both methods now work for this address.
    const loginJar = freshJar('link-password');
    const login = await loginJar.post('/api/auth/login', {
      email: account.email,
      password: account.password,
    });
    assert.equal(login.status, 200, await login.clone().text());
  });

  test('rejects an invalid ID token with 401', async () => {
    const jar = freshJar('google-invalid');
    const res = await jar.post('/api/auth/google', { idToken: 'not-a-real-token' });
    assert.equal(res.status, 401);
    const body = (await res.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'invalid_google_token');
  });

  test('rejects a token whose email is not verified', async () => {
    const jar = freshJar('google-unverified');
    const idToken = tokenFor({
      uid: `uid-${randomUUID()}`,
      email: freshEmail('google.unverified'),
      emailVerified: false,
    });
    const res = await jar.post('/api/auth/google', { idToken });
    assert.equal(res.status, 401);
  });

  test('answers 503 rather than 404 when Firebase is not configured', async () => {
    const saved = process.env.FIREBASE_PROJECT_ID;
    delete process.env.FIREBASE_PROJECT_ID;
    try {
      const jar = freshJar('google-unconfigured');
      const res = await jar.post('/api/auth/google', { idToken: 'anything' });
      assert.equal(res.status, 503);
      const body = (await res.json()) as { error: { code: string } };
      assert.equal(body.error.code, 'google_unavailable');
    } finally {
      process.env.FIREBASE_PROJECT_ID = saved;
    }
  });
});

describe('verifyFirebaseIdToken', () => {
  test('rejects empty input and an unverified identity', async () => {
    assert.equal(await verifyFirebaseIdToken(''), null);
    assert.equal(
      await verifyFirebaseIdToken('token', async () => ({
        uid: 'u1',
        email: 'a@example.com',
        emailVerified: false,
      })),
      null,
      'email_verified must be true',
    );
  });

  test('normalises the email and keeps the name', async () => {
    const identity = await verifyFirebaseIdToken('token', async () => ({
      uid: ' u2 ',
      email: '  Mixed.Case@Example.com ',
      emailVerified: true,
      name: 'Ada',
    }));
    assert.equal(identity?.uid, 'u2');
    assert.equal(identity?.email, 'mixed.case@example.com');
    assert.equal(identity?.name, 'Ada');
  });
});

describe('POST /api/auth/password-reset/request', () => {
  test('does not reveal whether an address exists', async () => {
    const jar = freshJar('reset-enum');
    const unknown = await jar.post('/api/auth/password-reset/request', {
      email: freshEmail('nobody'),
    });
    assert.equal(unknown.status, 200);
    const unknownBody = (await unknown.json()) as { ok: boolean; message: string; devResetUrl?: string };
    assert.equal(unknownBody.ok, true);
    assert.equal(unknownBody.devResetUrl, undefined);
    assert.equal(unknownBody.message, 'If an account exists for that email, a password reset link has been sent.');
  });

  test('returns a development reset link for a real account', async () => {
    const account = await emailAccount('reset-real');
    const jar = freshJar('reset-real-request');
    const res = await jar.post('/api/auth/password-reset/request', { email: account.email });
    assert.equal(res.status, 200);
    const body = (await res.json()) as { message: string; devResetUrl?: string };
    assert.equal(body.message, 'If an account exists for that email, a password reset link has been sent.');
    assert.ok(body.devResetUrl, 'SMTP is unconfigured, so the link is returned for development');
    assert.match(body.devResetUrl, /reset_token=/);
  });
});

describe('POST /api/auth/password-reset/confirm', () => {
  test('sets the password once, revokes old sessions and signs this browser in', async () => {
    const account = await emailAccount('reset-flow');

    // A second browser with a live session that the reset must invalidate.
    const otherBrowser = freshJar('reset-flow-other');
    assert.equal(
      (await otherBrowser.post('/api/auth/login', { email: account.email, password: account.password }))
        .status,
      200,
    );

    const requester = freshJar('reset-flow-request');
    const requested = await requester.post('/api/auth/password-reset/request', {
      email: account.email,
    });
    const { devResetUrl } = (await requested.json()) as { devResetUrl: string };
    const token = new URL(devResetUrl).searchParams.get('reset_token') ?? '';
    assert.notEqual(token, '');

    const newPassword = 'a brand new passphrase';
    const confirm = await requester.post('/api/auth/password-reset/confirm', { token, newPassword });
    assert.equal(confirm.status, 200, await confirm.clone().text());
    const confirmed = (await confirm.json()) as { ok: boolean; user: { id: string } };
    assert.equal(confirmed.ok, true);
    assert.equal(confirmed.user.id, account.id);

    // The confirming browser now holds the only valid session.
    const me = (await (await requester.get('/api/auth/me')).json()) as { user: { id: string } | null };
    assert.equal(me.user?.id, account.id);

    const revoked = (await (await otherBrowser.get('/api/auth/me')).json()) as {
      user: { id: string } | null;
    };
    assert.equal(revoked.user, null, 'a password reset revokes every existing session');

    assert.equal(
      (await freshJar('reset-flow-old').post('/api/auth/login', {
        email: account.email,
        password: account.password,
      })).status,
      401,
      'the old password no longer works',
    );
    assert.equal(
      (await freshJar('reset-flow-new').post('/api/auth/login', {
        email: account.email,
        password: newPassword,
      })).status,
      200,
      'the new password works',
    );

    // Single use: replaying the same link is refused.
    const replay = await freshJar('reset-flow-replay').post('/api/auth/password-reset/confirm', {
      token,
      newPassword: 'another password',
    });
    assert.equal(replay.status, 400);
    const replayBody = (await replay.json()) as { error: { code: string } };
    assert.equal(replayBody.error.code, 'invalid_reset_token');
  });

  test('rejects an expired token', async () => {
    const account = await emailAccount('reset-expired');
    const raw = `expired-${randomUUID()}`;
    createPasswordResetToken(
      account.id,
      createHash('sha256').update(raw).digest('hex'),
      new Date(Date.now() - 60_000).toISOString(),
    );

    const res = await freshJar('reset-expired-confirm').post('/api/auth/password-reset/confirm', {
      token: raw,
      newPassword: 'a long enough password',
    });
    assert.equal(res.status, 400);
  });

  test('rejects a password under 8 characters', async () => {
    const res = await freshJar('reset-short').post('/api/auth/password-reset/confirm', {
      token: 'irrelevant',
      newPassword: 'short',
    });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'weak_password');
  });

  test('requires a token', async () => {
    const res = await freshJar('reset-missing').post('/api/auth/password-reset/confirm', {
      newPassword: 'a long enough password',
    });
    assert.equal(res.status, 400);
  });
});

describe('Google-only accounts', () => {
  test('a password login is refused with an actionable code', async () => {
    const email = freshEmail('google.only');
    const jar = freshJar('google-only');
    const idToken = tokenFor({ uid: `uid-${randomUUID()}`, email, emailVerified: true });
    assert.equal((await jar.post('/api/auth/google', { idToken })).status, 200);

    const res = await freshJar('google-only-login').post('/api/auth/login', {
      email,
      password: 'anything at all',
    });
    assert.equal(res.status, 400);
    const body = (await res.json()) as { error: { code: string; message: string } };
    assert.equal(body.error.code, 'google_account_only');
    assert.match(body.error.message, /Forgot password/i);
  });
});

describe('password reset email delivery', () => {
  test('hands the message to the configured transport', async () => {
    const sent: Record<string, unknown>[] = [];
    const delivery = await sendPasswordResetEmail(
      {
        to: 'person@example.com',
        name: 'Person',
        resetUrl: 'https://chat.example.test/reset?token=abc',
        expiresMinutes: 30,
      },
      {
        sendMail: async (options) => {
          sent.push(options);
          return { messageId: 'test' };
        },
      },
    );

    assert.equal(delivery.delivered, true);
    assert.equal(delivery.transport, 'smtp');
    assert.equal(sent.length, 1);
    const message = sent[0]!;
    assert.equal(message.to, 'person@example.com');
    assert.match(String(message.subject), /Reset your ChatBotAI password/);
    assert.match(String(message.text), /30 minutes/);
    assert.match(String(message.html), /https:\/\/chat\.example\.test\/reset\?token=abc/);
  });

  test('falls back to a printed link when SMTP is unconfigured', async () => {
    const delivery = await sendPasswordResetEmail({
      to: 'person@example.com',
      resetUrl: 'https://chat.example.test/reset?token=abc',
      expiresMinutes: 30,
    });
    assert.equal(delivery.delivered, false);
    assert.equal(delivery.transport, 'stdout');
    assert.equal(delivery.previewUrl, 'https://chat.example.test/reset?token=abc');
  });

  test('builds the reset link on the auth page', () => {
    assert.match(resetLink('abc123'), /\/components\/auth\/signup\.html\?reset_token=abc123$/);
  });
});

describe('auth UI markup', () => {
  const authForm = readFileSync(path.join(process.cwd(), 'components/auth/js/script.js'), 'utf8');
  const authPage = readFileSync(path.join(process.cwd(), 'components/auth/signup.html'), 'utf8');
  const shell = readFileSync(path.join(process.cwd(), 'index.html'), 'utf8');

  test('offers only email and Google', () => {
    assert.doesNotMatch(authForm, /Continue with GitHub/i);
    assert.doesNotMatch(authForm, /Continue with Apple/i);
    assert.doesNotMatch(authForm, /Sign up with GitHub/i);
    assert.doesNotMatch(authForm, /Sign up with Apple/i);
    assert.doesNotMatch(authForm, /GitHubIcon|AppleIcon/);
    assert.match(authForm, /Continue with Google/);
    assert.match(authForm, /Sign up with Google/);
    assert.doesNotMatch(shell, /Continue with GitHub|Continue with Apple/);
  });

  test('has the forgot-password and reset views', () => {
    assert.match(authForm, /Forgot password\?/);
    assert.match(authForm, /password-reset\/request/);
    assert.match(authForm, /password-reset\/confirm/);
    assert.match(authForm, /Update Password/);
    assert.match(authForm, /reset_token/);
    assert.match(authForm, /history\.replaceState/);
  });

  /**
   * The page compiles this file in the browser with Babel Standalone, so a JSX
   * syntax error in it is invisible to `tsc` and to `node --check` — it surfaced
   * only as a blank auth page in production (a malformed `<ErrorBanner}`). This
   * runs the vendored Babel over the vendored file, which is exactly what the
   * browser does, so the same mistake now fails `npm test`.
   */
  test('compiles with the vendored Babel the page loads', () => {
    const babelPath = path.join(process.cwd(), 'vendor', 'babel', '7.29.12', 'babel.min.js');
    const sandbox: Record<string, unknown> = { console, setTimeout, clearTimeout, Date, JSON, Math };
    sandbox['window'] = sandbox;
    sandbox['self'] = sandbox;
    sandbox['globalThis'] = sandbox;
    vm.createContext(sandbox);
    vm.runInContext(readFileSync(babelPath, 'utf8'), sandbox, { timeout: 30_000 });

    const Babel = sandbox['Babel'] as
      | { transform: (code: string, options: Record<string, unknown>) => { code: string } }
      | undefined;
    assert.ok(Babel !== undefined, 'babel.min.js must expose a global Babel');

    const compiled = Babel.transform(authForm, { presets: ['react'], sourceType: 'script' });

    // The whole file parsed: JSX became element calls.
    assert.match(compiled.code, /React\.createElement/);
    // The exact shape that broke it: `<Component}` instead of `<Component />`.
    assert.doesNotMatch(authForm, /<[A-Z]\w*\}/);
  });

  test('wires Google through the Firebase SDK and the server exchange', () => {
    assert.match(authForm, /\/api\/auth\/firebase-config/);
    assert.match(authForm, /signInWithPopup/);
    assert.match(authForm, /signInWithRedirect/);
    assert.match(authForm, /\/api\/auth\/google/);
    assert.match(authPage, /\/vendor\/firebase\/13\.1\.0\/firebase-app-compat\.js/);
    assert.match(authPage, /\/vendor\/firebase\/13\.1\.0\/firebase-auth-compat\.js/);
  });
});

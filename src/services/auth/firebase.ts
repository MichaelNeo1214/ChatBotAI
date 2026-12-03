/**
 * Firebase Authentication (Google Sign-In) — server side.
 *
 * The browser signs in with the Firebase client SDK on the Spark (free) plan
 * and hands this server an ID token. That token is a Google-signed RS256 JWT,
 * so it can be verified against Google's public JWKS: no service-account
 * private key, no Admin SDK, and no paid service is involved.
 *
 * Two rules shape this module:
 *
 *  1. Only the *public* client config is ever returned to the browser. The
 *     API key here is the publishable Firebase web key, which is designed to
 *     be public; the project id, auth domain and app id are likewise public.
 *  2. Verification is a pure function of the token plus the JWKS, with an
 *     injectable verifier hook so the test suite can exercise every branch
 *     without a single network request.
 */
import { createRemoteJWKSet, jwtVerify } from 'jose';

export interface FirebaseClientConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
  appId: string;
}

export interface FirebasePublicConfig {
  /** True only when every value the browser SDK needs is configured. */
  enabled: boolean;
  config: FirebaseClientConfig;
}

/** The identity a verified ID token asserts. */
export interface FirebaseIdentity {
  uid: string;
  email: string;
  name?: string;
  picture?: string;
  emailVerified: boolean;
}

/**
 * A stand-in for the real verifier.
 *
 * Tests pass one of these so the suite stays offline; production never does,
 * which means the JWKS path below is the only way a token is ever trusted.
 */
export type FirebaseTokenVerifier = (idToken: string) => Promise<FirebaseIdentity | null>;

/** Google's JWKS for Firebase ID tokens. Public, cacheable, no credentials. */
const JWKS_URL =
  'https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com';

let jwks: ReturnType<typeof createRemoteJWKSet> | undefined;

/**
 * Process-wide verifier override, used only by the test suite.
 *
 * It exists so the routes can be exercised without a network round trip to
 * Google's JWKS. Production never calls the setter, and an override still has
 * to satisfy the same identity rules below, so it cannot smuggle in an
 * unverified address.
 */
let verifierOverride: FirebaseTokenVerifier | undefined;

export function setFirebaseTokenVerifier(verifier: FirebaseTokenVerifier | undefined): void {
  verifierOverride = verifier;
}

function env(name: string): string {
  return (process.env[name] ?? '').trim();
}

/**
 * The public client configuration.
 *
 * `enabled` is deliberately all-or-nothing: the client SDK cannot initialize
 * with a partial config, and half-configured is the failure mode that produces
 * a button that does nothing.
 */
export function getPublicFirebaseConfig(): FirebasePublicConfig {
  const apiKey = env('FIREBASE_API_KEY');
  const authDomain = env('FIREBASE_AUTH_DOMAIN');
  const projectId = env('FIREBASE_PROJECT_ID');
  const appId = env('FIREBASE_APP_ID');
  const enabled = apiKey !== '' && authDomain !== '' && projectId !== '';
  return {
    enabled,
    config: { apiKey, authDomain, projectId, appId },
  };
}

/** True when Google Sign-In can be offered. */
export function firebaseConfigured(): boolean {
  return getPublicFirebaseConfig().enabled;
}

interface FirebaseIdTokenClaims {
  sub?: unknown;
  email?: unknown;
  email_verified?: unknown;
  name?: unknown;
  picture?: unknown;
}

/**
 * The single gate every identity passes through, verified or injected.
 *
 * An unverified address must never mint an account: it would let anyone claim
 * a mailbox they do not control.
 */
function acceptIdentity(identity: FirebaseIdentity | null): FirebaseIdentity | null {
  if (identity === null) return null;
  const uid = typeof identity.uid === 'string' ? identity.uid.trim() : '';
  const email = typeof identity.email === 'string' ? identity.email.trim().toLowerCase() : '';
  if (uid === '' || email === '' || !email.includes('@')) return null;
  if (identity.emailVerified !== true) return null;

  return {
    uid,
    email,
    emailVerified: true,
    ...(typeof identity.name === 'string' && identity.name.trim() !== ''
      ? { name: identity.name.trim() }
      : {}),
    ...(typeof identity.picture === 'string' && identity.picture.trim() !== ''
      ? { picture: identity.picture.trim() }
      : {}),
  };
}

function identityFromClaims(claims: FirebaseIdTokenClaims): FirebaseIdentity | null {
  return acceptIdentity({
    uid: typeof claims.sub === 'string' ? claims.sub : '',
    email: typeof claims.email === 'string' ? claims.email : '',
    emailVerified: claims.email_verified === true,
    ...(typeof claims.name === 'string' ? { name: claims.name } : {}),
    ...(typeof claims.picture === 'string' ? { picture: claims.picture } : {}),
  });
}

/**
 * Verifies a Firebase ID token and returns the identity it asserts.
 *
 * Returns null (never throws) for anything that does not verify: a bad
 * signature, the wrong audience or issuer, an expired token, a missing subject,
 * a malformed email, or an unverified address. Callers answer 401 on null.
 *
 * `verifier` is the test seam. When absent, `jose` checks the RS256 signature
 * against Google's JWKS, plus `aud`, `iss`, `exp` and `sub`.
 */
export async function verifyFirebaseIdToken(
  idToken: string,
  verifier?: FirebaseTokenVerifier,
): Promise<FirebaseIdentity | null> {
  if (typeof idToken !== 'string' || idToken.trim() === '') return null;

  const injected = verifier ?? verifierOverride;
  if (injected !== undefined) {
    try {
      return acceptIdentity(await injected(idToken.trim()));
    } catch {
      return null;
    }
  }

  const publicConfig = getPublicFirebaseConfig();
  const projectId = publicConfig.config.projectId;
  if (!publicConfig.enabled) return null;

  try {
    jwks ??= createRemoteJWKSet(new URL(JWKS_URL));
    const { payload } = await jwtVerify(idToken.trim(), jwks, {
      algorithms: ['RS256'],
      audience: projectId,
      issuer: `https://securetoken.google.com/${projectId}`,
    });
    return identityFromClaims(payload as FirebaseIdTokenClaims);
  } catch {
    return null;
  }
}

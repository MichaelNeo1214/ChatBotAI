import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

const root = process.cwd();
const read = (rel: string): string => fs.readFileSync(path.join(root, rel), 'utf8');

const vercel = JSON.parse(read('vercel.json')) as {
  headers: Array<{ source: string; headers: Array<{ key: string; value: string }> }>;
};
const app = read('src/app.ts');
const authPage = read('components/auth/signup.html');

function cspFor(source: string): string {
  const rule = vercel.headers.find((h) => h.source === source);
  assert.ok(rule, `no vercel.json header rule for ${source}`);
  const header = rule.headers.find((h) => h.key === 'Content-Security-Policy');
  assert.ok(header, `no CSP on ${source}`);
  return header.value;
}

function directive(csp: string, name: string): string {
  const match = new RegExp(`(?:^|;\\s*)${name} ([^;]*)`).exec(csp);
  return match?.[1] ?? '';
}

describe('CSP does not break the auth page', () => {
  // Regression: the main app's strict policy was applied to every path. Babel
  // Standalone injects the transformed component source as a brand new inline
  // <script>, which script-src blocks without 'unsafe-inline'. The browser
  // console showed a CSP violation, React never mounted, and #root stayed
  // empty: a blank white page at /components/auth/signup.html.
  it('the auth page is allowed to inject a compiled script', () => {
    const scriptSrc = directive(cspFor('/components/auth/(.*)'), 'script-src');
    assert.match(scriptSrc, /'unsafe-inline'/);
    // Babel compiles JSX with eval.
    assert.match(scriptSrc, /'unsafe-eval'/);
  });

  // Live production bug: signInWithPopup failed with `auth/internal-error`
  // because firebase-auth-compat injects apis.google.com/js/api.js and the
  // Google Sign-In helpers at popup time, and script-src blocked both.
  it('the auth page allows the Firebase/Google popup scripts', () => {
    const csp = cspFor('/components/auth/(.*)');
    for (const host of [
      'https://apis.google.com',
      'https://www.gstatic.com',
      'https://accounts.google.com',
    ]) {
      assert.ok(directive(csp, 'script-src').includes(host), `script-src must allow ${host}`);
      // A browser that enforces script-src-elem ignores script-src for
      // <script src>, so the element policy must carry the same hosts.
      assert.ok(directive(csp, 'script-src-elem').includes(host), `script-src-elem must allow ${host}`);
    }
  });

  it('the auth page can reach the Firebase auth, token and Firestore hosts', () => {
    const connect = directive(cspFor('/components/auth/(.*)'), 'connect-src');
    for (const host of [
      'https://identitytoolkit.googleapis.com',
      'https://securetoken.googleapis.com',
      'https://www.googleapis.com',
      'https://firestore.googleapis.com',
      'https://*.firebaseapp.com',
    ]) {
      assert.ok(connect.includes(host), `connect-src must allow ${host}`);
    }
  });

  it('the auth page can frame the Google account chooser and show an avatar', () => {
    const csp = cspFor('/components/auth/(.*)');
    assert.ok(directive(csp, 'frame-src').includes('https://accounts.google.com'));
    assert.ok(directive(csp, 'frame-src').includes('https://*.firebaseapp.com'));
    assert.ok(directive(csp, 'img-src').includes('https://*.googleusercontent.com'));
    assert.ok(directive(csp, 'img-src').includes('https://lh3.googleusercontent.com'));
    // Still no unpinned CDN for the app itself.
    assert.doesNotMatch(csp, /unpkg\.com|cdnjs\.cloudflare\.com|cdn\.jsdelivr\.net/);
  });

  it('keeps the same Google hosts in the Express header', () => {
    // The local Express server sets the CSP itself; a fix applied only to
    // vercel.json would leave `npm start` broken.
    assert.match(app, /https:\/\/apis\.google\.com/);
    assert.match(app, /https:\/\/www\.gstatic\.com/);
    assert.match(app, /script-src-elem/);
    assert.match(app, /https:\/\/firestore\.googleapis\.com/);
  });

  it('the main app keeps the strict policy', () => {
    // Firebase Auth's signInWithPopup loads apis.google.com, gstatic.com and
    // accounts.google.com in the popup, so the main app's script-src must
    // allow those hosts. Everything else remains same-origin only.
    const main = directive(cspFor('/(.*)'), 'script-src');
    assert.ok(main.includes("'self'"), 'main app script-src includes self');
    assert.ok(main.includes('https://apis.google.com'), 'main app script-src allows apis.google.com');
    assert.ok(main.includes('https://www.gstatic.com'), 'main app script-src allows gstatic.com');
    assert.ok(main.includes('https://accounts.google.com'), 'main app script-src allows accounts.google.com');
  });

  it('the main policy has no wildcard or scheme-wide source', () => {
    const csp = cspFor('/(.*)');
    assert.doesNotMatch(csp, /(?:^|[\s;])\*(?:[\s;]|$)/, 'bare wildcard');
    assert.doesNotMatch(csp, /(?:^|[\s;])https:(?:[\s;]|$)/, 'https: scheme source');
    assert.doesNotMatch(csp, /'unsafe-eval'/, 'eval');
    // style-src-attr is the only directive allowed to carry 'unsafe-inline',
    // because KaTeX emits style attributes. A style-src or script-src
    // relaxation would be a real hole.
    assert.doesNotMatch(directive(csp, 'script-src'), /'unsafe-inline'/, 'inline script');
    assert.doesNotMatch(directive(csp, 'style-src'), /'unsafe-inline'/, 'inline style');
  });

  it('limits network access to the exact hosts the app uses', () => {
    const connect = directive(cspFor('/(.*)'), 'connect-src');
    assert.match(connect, /'self'/);
    assert.match(connect, /https:\/\/ydumwqgwoqwfhnyaskfe\.supabase\.co/);
    assert.match(connect, /wss:\/\/ydumwqgwoqwfhnyaskfe\.supabase\.co/);
    assert.match(connect, /https:\/\/api\.mymemory\.translated\.net/);
    assert.doesNotMatch(connect, /https:(?:\s|$)/, 'no scheme-wide connect-src');
  });

  it('keeps images local, data URLs and the Google avatar hosts', () => {
    const img = directive(cspFor('/(.*)'), 'img-src');
    assert.ok(img.includes("'self'"), 'img-src includes self');
    assert.ok(img.includes('data:'), 'img-src allows data:');
    assert.ok(img.includes('blob:'), 'img-src allows blob:');
    assert.ok(img.includes('https://*.googleusercontent.com'), 'img-src allows googleusercontent');
    assert.ok(img.includes('https://lh3.googleusercontent.com'), 'img-src allows lh3.googleusercontent');
  });

  it('allows only inline style attributes, which KaTeX needs', () => {
    const csp = cspFor('/(.*)');
    assert.doesNotMatch(directive(csp, 'style-src'), /'unsafe-inline'/);
    assert.match(directive(csp, 'style-src-attr'), /'unsafe-inline'/);
  });

  it('the auth rule is listed AFTER the catch-all so it actually applies', () => {
    // Regression: Vercel applies every matching rule and the LAST one wins for
    // a repeated header key. Listing the auth exception first meant the
    // /(.*) catch-all overrode it, the strict policy was served on the auth
    // page, and Babel's injected inline script was blocked: a blank page with
    // "Either 'unsafe-inline' ... is required to enable inline execution".
    const catchAll = vercel.headers.findIndex((h) => h.source === '/(.*)');
    const auth = vercel.headers.findIndex((h) => h.source === '/components/auth/(.*)');
    assert.ok(catchAll >= 0, 'catch-all rule missing');
    assert.ok(auth >= 0, 'auth rule missing');
    assert.ok(auth > catchAll, 'the auth rule must come after the catch-all to override it');
  });

  it('Express applies the same split', () => {
    assert.match(app, /const isAuthPage = req\.path\.indexOf\('\/components\/auth\/'\) === 0;/, 'src/app.ts');
    assert.match(app, /'unsafe-inline'/, 'src/app.ts');
    // The auth branch keeps Babel's inline/eval needs and adds the Google
    // popup hosts; the main branch is still exactly 'self'.
    assert.match(app, /'unsafe-eval' 'unsafe-inline' https:\/\/apis\.google\.com/, 'auth script-src');
    assert.match(app, /: "'self'";/, 'main script-src');
  });

  it('the auth page itself only loads external scripts', () => {
    // If this ever becomes false, the relaxed policy could be tightened again.
    const inline = authPage.match(/<script(?![^>]*\bsrc=)[^>]*>/g) ?? [];
    assert.deepEqual(inline, [], 'auth page must not add inline script blocks');
    assert.match(authPage, /type="text\/babel"/, 'auth page compiles via Babel');
  });

  it('keeps the non-negotiable protections on both paths', () => {
    for (const source of ['/components/auth/(.*)', '/(.*)']) {
      const csp = cspFor(source);
      assert.match(csp, /object-src 'none'/, `${source} object-src`);
      assert.match(csp, /base-uri 'self'/, `${source} base-uri`);
      assert.match(csp, /frame-ancestors 'none'/, `${source} frame-ancestors`);
      assert.match(csp, /form-action 'self'/, `${source} form-action`);
      assert.match(csp, /worker-src 'self' blob:/, `${source} worker-src`);
      assert.match(csp, /manifest-src 'self'/, `${source} manifest-src`);
    }
  });
});

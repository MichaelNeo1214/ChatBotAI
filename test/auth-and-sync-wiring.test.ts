import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

const root = process.cwd();
const read = (rel: string): string => fs.readFileSync(path.join(root, rel), 'utf8');

const scriptJs = read('js/script.js');
const healthApi = read('api/health.ts');
const authForm = read('components/auth/js/script.js');
const html = read('index.html');

function has(source: string, pattern: RegExp, label: string): void {
  assert.ok(pattern.test(source), `${label} does not match ${pattern}`);
}

function lacks(source: string, pattern: RegExp, label: string): void {
  assert.ok(!pattern.test(source), `${label} must not match ${pattern}`);
}

function block(source: string, name: string, endName: string): string {
  const start = source.indexOf(name);
  assert.ok(start >= 0, `${name} not found`);
  const end = source.indexOf(endName, start);
  return source.slice(start, end > start ? end : start + 3000);
}

describe('cloud sync can actually start', () => {
  it('has no hardcoded Supabase placeholders left in the app', () => {
    // Regression: SUPA_URL was 'https://YOUR-PROJECT-REF.supabase.co', and
    // cloudConfigured() rejected that literal, so every sync call returned
    // early and the whole feature was dead on every deployment.
    // Comments are stripped: this file's own note quotes the old placeholder.
    const code = scriptJs.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    lacks(code, /YOUR-PROJECT-REF/, 'js/script.js');
    lacks(code, /YOUR-PUBLIC-ANON-KEY/, 'js/script.js');
    lacks(html, /YOUR-PROJECT-REF/, 'index.html');
  });

  it('no longer depends on a third-party sync SDK', () => {
    // The Supabase client was preloaded for a sync path that never ran. The
    // account backend is this app's own API, so the SDK is gone.
    lacks(scriptJs, /createClient|SUPA_URL|SUPA_KEY|chat_sessions/, 'js/script.js');
    lacks(html, /vendor\/supabase/, 'index.html');
  });

  it('uploads and restores through the account API', () => {
    has(scriptJs, /API_BASE \+ '\/conversations\/sync'/, 'js/script.js');
    has(scriptJs, /method: 'POST'/, 'postSync');
    has(scriptJs, /credentials: 'same-origin'/, 'sync transport');
  });

  it('shows a real state instead of "Cloud not configured yet."', () => {
    // That string was the reported symptom: a feature advertised in Settings
    // that could never turn on.
    lacks(scriptJs, /Cloud not configured yet/, 'js/script.js');
    has(scriptJs, /chats sync to your account/, 'updateCloudUI');
    has(scriptJs, /Not connected - chats stay on this device/, 'updateCloudUI');
  });

  it('reads the signed-in user from the one auth source', () => {
    const user = block(scriptJs, 'function cloudUser', 'function peekCloudSessionId');
    has(user, /currentUser/, 'cloudUser');
    has(user, /ChatBotAuth\.getUser/, 'cloudUser');
  });

  it('hydrates the moment auth resolves, not on a poll', () => {
    // refreshAuth() is what learns whether the session cookie is valid; without
    // this call the cloud pull only ran on a later manual Sync.
    const refresh = block(scriptJs, 'async function refreshAuth', 'async function doSignOut');
    has(refresh, /ChatBotSync\.onAuthChanged/, 'refreshAuth');
    const listener = block(scriptJs, 'window.ChatBotSync = {', 'initCloudSync();');
    has(listener, /onAuthChanged:/, 'ChatBotSync bridge');
  });

  it('binds every Cloud Sync control', () => {
    const init = block(scriptJs, 'function initCloudSync', 'window.ChatBotSync = {');
    for (const id of ['btnGoogleLogin', 'btnCloudSyncNow', 'btnGoogleLogout']) {
      has(init, new RegExp(`getElementById\\('${id}'\\)`), `initCloudSync -> ${id}`);
    }
  });
});

describe('the account backend keeps publishing only a public key', () => {
  it('exposes only the publishable key, never the service role', () => {
    // getPublicSupabaseConfig() reads only the public variable names and
    // rejects a service-role JWT/sb_secret_ key even when it was pasted into
    // SUPABASE_ANON_KEY by mistake.
    lacks(healthApi, /anonKey:\s*cleanSupabaseKey/, 'health payload');
    lacks(healthApi, /SERVICE_ROLE_KEY/, 'health payload');
    has(healthApi, /getPublicSupabaseConfig/, 'api/health');
  });
});

describe('logout empties the view but keeps the account history', () => {
  it('tells sync the session ended', () => {
    const out = block(scriptJs, 'async function doSignOut', 'async function deleteAccount');
    has(out, /ChatBotSync\.onAuthChanged/, 'doSignOut');
    has(out, /resetChatView\(\)/, 'doSignOut');
    has(out, /refreshConversations\(\)/, 'doSignOut');
  });

  it('clears the in-memory session list without deleting local records', () => {
    const reset = block(scriptJs, 'function resetChatView', 'function renderHistory');
    lacks(reset, /idbDelete|deleteSession|\.clear\(\)/, 'resetChatView');
  });

  it('never deletes anything from the account on sign-out', () => {
    const out = block(scriptJs, 'async function logoutCloud', 'async function handleSignedIn');
    lacks(out, /\.delete\(\)|\.remove\(\)|from\('chat_/, 'logoutCloud');
    has(out, /ChatBotAuth\.signOut/, 'logoutCloud');
  });
});

describe('password visibility toggle actually toggles', () => {
  it('binds the input type to the toggle state', () => {
    // Regression: the type was hardcoded to "password", so the button changed
    // state but the field never changed. Sign in/sign up share one field and
    // the reset view has two, all bound to the same visibility state.
    const bound = authForm.match(/type=\{showPassword \? "text" : "password"\}/g) ?? [];
    assert.equal(bound.length, 3, 'every password field must bind its type');
    lacks(authForm, /type="password"/, 'auth form must not hardcode the input type');
  });

  it('keeps the button wired to the state it flips', () => {
    const buttons = authForm.match(/onClick=\{\(\) => setShowPassword\(v => !v\)\}/g) ?? [];
    assert.equal(buttons.length, 3, 'every password field needs a working toggle');
    has(authForm, /aria-pressed=\{showPassword\}/, 'auth form');
  });

  it('starts hidden, as a password field must', () => {
    has(authForm, /useState\(false\)/, 'showPassword initial state');
  });
});

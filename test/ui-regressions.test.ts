import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

const root = process.cwd();
const read = (rel: string): string => fs.readFileSync(path.join(root, rel), 'utf8');

const scriptJs = read('js/script.js');
const authForm = read('components/auth/js/script.js');
const indexHtml = read('index.html');
// Auth has one implementation now: the Express router the Vercel catch-all
// also runs. The old api/auth/index.ts (Supabase) no longer exists.
const authApi = read('src/routes/auth.ts');

/**
 * Windows-1252 mojibake: UTF-8 bytes were decoded once as cp1252 and written
 * back, which is how "-" (E2 80 94) becomes "-".
 */
const CP1252_HIGH = { 0x80: 0x20ac, 0x82: 0x201a, 0x83: 0x192, 0x84: 0x201e, 0x85: 0x2026, 0x86: 0x2020, 0x87: 0x2021, 0x88: 0x2c6, 0x89: 0x2030, 0x8a: 0x160, 0x8b: 0x2039, 0x8c: 0x152, 0x8e: 0x17d, 0x91: 0x2018, 0x92: 0x2019, 0x93: 0x201c, 0x94: 0x201d, 0x95: 0x2022, 0x96: 0x2013, 0x97: 0x2014, 0x98: 0x2dc, 0x99: 0x2122, 0x9a: 0x161, 0x9b: 0x203a, 0x9c: 0x153, 0x9e: 0x17e, 0x9f: 0x178 };
const CP1252_REVERSE: Record<number, number> = {};
for (const [code, byte] of Object.entries(CP1252_HIGH)) CP1252_REVERSE[byte] = Number(code);

/** Every run of three chars that round-trips as valid UTF-8. */
function findMojibake(source: string): string[] {
  const hits: string[] = [];
  for (let i = 0; i < source.length - 2; i++) {
    const lead = source.charCodeAt(i);
    if (lead < 0xc2 || lead > 0xe3) continue;
    const second = CP1252_REVERSE[source.charCodeAt(i + 1)];
    const third = CP1252_REVERSE[source.charCodeAt(i + 2)];
    if (second === undefined || third === undefined) continue;
    const bytes: number[] = [lead, second, third];
    const decoded = Buffer.from(bytes).toString('utf8');
    if (!decoded.includes('\uFFFD')) hits.push(source.substr(i, 3));
  }
  return hits;
}

/** assert.ok keeps node from dumping the entire 230 KB script on failure. */
function has(source: string, pattern: RegExp, label: string): void {
  assert.ok(pattern.test(source), `${label} does not match ${pattern}`);
}

function lacks(source: string, pattern: RegExp, label: string): void {
  assert.ok(!pattern.test(source), `${label} must not match ${pattern}`);
}

describe('encoding', () => {
  for (const [name, source] of [
    ['js/script.js', scriptJs],
    ['index.html', indexHtml],
    ['components/auth/js/script.js', authForm],
  ] as const) {
    it(`${name} contains no cp1252 mojibake`, () => {
      const hits = findMojibake(source);
      assert.ok(hits.length === 0, `${name} still has mis-decoded UTF-8: ${JSON.stringify(hits.slice(0, 5))}`);
    });
  }

  it('declares UTF-8 as the first tag in <head>', () => {
    const head = indexHtml.slice(indexHtml.indexOf('<head>'));
    const first = head.slice(head.indexOf('>') + 1).trimStart();
    assert.ok(
      first.toLowerCase().startsWith('<meta charset="utf-8"') ||
        first.toLowerCase().startsWith("<meta charset='utf-8'"),
      `first tag in <head> is ${JSON.stringify(first.slice(0, 40))}`,
    );
  });

  it('shows the reported cloud-status message with readable punctuation', () => {
    // Regression: this line previously rendered with mojibake (U+00E2 lead byte).
    has(scriptJs, /Not connected - chats stay on this device\./, 'cloud status message');
    lacks(scriptJs, /Not connected \u00e2/, 'cloud status message');
  });

  it('escapes the sidebar remove control instead of a mangled sign', () => {
    // Regression: the multiplication sign was stored as "ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢-", so the button
    // rendered as three garbage characters.
    lacks(scriptJs, /ÃƒÆ’Ã†â€™Ãƒâ€ Ã¢â‚¬â„¢/, 'js/script.js');
    has(scriptJs, /remove\.textContent = '\\u00d7'/, 'remove control');
  });
});

describe('settings usage statistics', () => {
  it('refreshes stats from the settings MENU, not the panel container', () => {
    // Regression: the listener sat on #settingsPanels while the menu items live
    // in #settingsMenuList, a sibling. Clicks never reached it, so both panels
    // sat on "Calculating." forever.
    const block = scriptJs.slice(scriptJs.indexOf('const statsTrigger'));
    has(block, /getElementById\('settingsMenuList'\)/, 'stats listener host');
    has(block, /refreshUsageStats\(\)/, 'stats listener body');
    has(block, /panel === 'usage' \|\| panel === 'analytics'/, 'stats panel filter');
    lacks(scriptJs, /settingsPanelsHost/, 'js/script.js');
  });

  it('keeps the real element ids the panels actually use', () => {
    // A rewrite using statConvs/statMsgs would silently update nothing.
    for (const id of ['statConversations', 'statMessages', 'statStorage', 'statImages', 'statBusiest']) {
      assert.ok(indexHtml.includes(`id="${id}"`), `index.html is missing #${id}`);
      assert.ok(scriptJs.includes(`'${id}'`), `script.js never updates #${id}`);
    }
    lacks(scriptJs, /statConvs\b|statMsgs\b/, 'js/script.js');
  });

  it('computes stats asynchronously and cannot leave a placeholder behind', () => {
    has(scriptJs, /async function refreshUsageStats\(\)/, 'refreshUsageStats');
    has(scriptJs, /await loadSessions\(\)/, 'refreshUsageStats body');
    has(scriptJs, /stored\.length === 0\s*\?\s*'No conversations stored yet\.'/, 'empty-state branch');
  });

  it('initialises each settings panel exactly once', () => {
    // Regression: an orphaned top-level call threw a ReferenceError at load.
    assert.equal(
      (scriptJs.match(/^\s*initDataPrivacyPanel\(\);/gm) ?? []).length,
      1,
      'initDataPrivacyPanel() must be called once',
    );
    assert.equal((scriptJs.match(/^\s*initBehaviourPanel\(\);/gm) ?? []).length, 1);
    lacks(
      scriptJs,
      /DOMContentLoaded', enhanceAllSelects\);[\s\S]{0,80}init[A-Z]\w+\(\);/,
      'top level',
    );
  });
});

describe('auth rate limiting', () => {
  it('throttles a credential attempt by IP and email', () => {
    has(authApi, /const attemptLimiter = rateLimit\(/, 'src/routes/auth.ts');
    has(authApi, /key: \(req\) =>/, 'attemptLimiter');
    // Scoped by email as well as address, so one attacker cannot lock out an
    // entire office that shares a NAT.
    has(authApi, /normalizeEmail/, 'attemptLimiter');
    has(authApi, /authRouter\.post\('\/login', attemptLimiter/, 'login route');
    has(authApi, /authRouter\.post\('\/signup', attemptLimiter/, 'signup route');
  });

  it('never reports a throttled attempt as invalid credentials', () => {
    // The limiter answers 429 with its own code before the handler runs, so a
    // correct password is never described as wrong.
    has(authApi, /code: 'rate_limited'/, 'auth router');
    has(read('src/middleware/rate-limit.ts'), /retryAfter/, 'rate-limit middleware');
  });

  it('uses one message for throttling, distinct from the credential message', () => {
    const limiter = read('src/middleware/rate-limit.ts');
    has(limiter, /Too many/, 'rate-limit middleware');
    lacks(authApi, /Incorrect email or password\.[\s\S]{0,40}rate limit/i, 'src/routes/auth.ts');
  });

  it('shows a friendly rate-limit alert in the form', () => {
    has(authForm, /Too many sign-in attempts\. Please wait 60 seconds/, 'auth form');
    has(authForm, /res\.status === 429/, 'auth form');
  });
});

describe('auth form', () => {
  it('normalises the email client-side before sending', () => {
    has(authForm, /email\.trim\(\)\.toLowerCase\(\)/, 'auth form');
  });

  it('inlines the password inputs so no component boundary can remount them', () => {
    // Regression: the field was first a component defined inside the parent
    // (new component type per keystroke -> React remounted it -> focus lost),
    // then a child component that still sat on the render path. Inlining the
    // elements removes the boundary entirely, so nothing can tear them down.
    lacks(authForm, /PasswordField/, 'auth form must not define or use a password component');

    // Sign in and sign up share one field; the reset view has two.
    const inputs = authForm.match(/type=\{showPassword \? "text" : "password"\}/g) ?? [];
    assert.equal(inputs.length, 3, 'expected a password input for every field');

    has(authForm, /value=\{password\}/, 'password input');
    has(authForm, /onChange=\{e => setPassword\(e\.target\.value\)\}/, 'password input');
    has(authForm, /autoComplete=\{isLogin \? "current-password" : "new-password"\}/, 'password autocomplete');
    has(authForm, /value=\{newPassword\}/, 'new password input');
    has(authForm, /value=\{confirmPassword\}/, 'confirmation input');
  });

  it('keeps the show/hide toggle reachable', () => {
    const toggles = authForm.match(/aria-pressed=\{showPassword\}/g) ?? [];
    assert.equal(toggles.length, 3, 'every password field needs a visibility toggle');
    has(authForm, /onClick=\{\(\) => setShowPassword\(v => !v\)\}/, 'toggle');
    has(authForm, /aria-label=\{showPassword \? "Hide password" : "Show password"\}/, 'toggle');
  });

  it('positions the toggle inside a relative wrapper', () => {
    // Without a positioned ancestor the absolutely-placed button escapes the
    // card and the caret sits under it.
    const wrappers = authForm.match(/position: "relative", width: "100%"/g) ?? [];
    assert.ok(wrappers.length >= 3, 'each password field needs a relative wrapper');
    has(authForm, /paddingRight: "3\.25rem"/, 'input reserves room for the button');
  });
});

describe('guest persistence', () => {
  it('uses the real active-conversation key, not an invented one', () => {
    has(scriptJs, /const ACTIVE_CONV_LS_KEY = 'chatbotai_active_conversation_id';/, 'js/script.js');
    has(scriptJs, /localStorage\.setItem\(ACTIVE_CONV_LS_KEY/, 'setActiveConversationId');
    has(scriptJs, /localStorage\.getItem\(ACTIVE_CONV_LS_KEY\)/, 'storedActiveConversationId');
    // Writing a second key would fork the source of truth and break restore.
    lacks(scriptJs, /active_chat_id/, 'js/script.js');
  });

  it('restores the sidebar from IndexedDB on startup', () => {
    has(scriptJs, /await refreshConversations\(\)/, 'js/script.js');
    has(scriptJs, /function renderHistory\(/, 'js/script.js');
    has(scriptJs, /function upsertActiveSession\(/, 'js/script.js');
  });
});

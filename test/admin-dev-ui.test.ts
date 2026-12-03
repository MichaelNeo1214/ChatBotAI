import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

function read(pathname: string): string {
  return readFileSync(pathname, 'utf8');
}

const html = read('index.html');
const adminJs = read('js/admin.js');
const developerJs = read('js/developer-api.js');
const sw = read('sw.js');
const css = read('css/style.css');

function has(source: string, pattern: RegExp, label: string): void {
  assert.match(source, pattern, label);
}

describe('admin dashboard markup', () => {
  test('the drawer exists with all five sections', () => {
    has(html, /id="adminDrawer"/, 'admin drawer');
    has(html, /id="adminClose"/, 'close control');
    for (const tab of ['users', 'providers', 'monitoring', 'cms', 'flags']) {
      has(html, new RegExp(`data-admin-tab="${tab}"`), `admin tab ${tab}`);
      has(html, new RegExp(`data-admin-panel="${tab}"`), `admin panel ${tab}`);
    }
  });

  test('user, provider, model, monitoring, CMS and flag controls are present', () => {
    for (const id of [
      'adminUsersList',
      'adminUserSearch',
      'adminUserRole',
      'adminProvidersList',
      'adminProviderForm',
      'adminProviderKey',
      'adminModelsList',
      'adminModelForm',
      'adminMonitorStats',
      'adminAlertsList',
      'adminLogsList',
      'adminCmsList',
      'adminCmsForm',
      'adminFeaturedList',
      'adminFlagsList',
      'adminOverrideForm',
    ]) {
      has(html, new RegExp(`id="${id}"`), `admin control ${id}`);
    }
  });

  test('the admin menu entry starts hidden and is revealed by an authenticated probe', () => {
    has(html, /id="menuAdmin"[^>]*hidden/, 'hidden admin entry');
    has(adminJs, /ChatBotAdmin/, 'admin API');
    has(adminJs, /\/admin\/users/, 'user endpoint');
    has(adminJs, /\/admin\/feature-flags/, 'feature flag endpoint');
    has(adminJs, /function refreshMenu/, 'menu probe');
  });
});

describe('developer portal markup', () => {
  test('the drawer exists with all seven sections', () => {
    has(html, /id="developerDrawer"/, 'developer drawer');
    has(html, /id="devClose"/, 'close control');
    for (const tab of ['overview', 'keys', 'logs', 'tools', 'webhooks', 'playground', 'docs']) {
      has(html, new RegExp(`data-dev-tab="${tab}"`), `developer tab ${tab}`);
      has(html, new RegExp(`data-dev-panel="${tab}"`), `developer panel ${tab}`);
    }
  });

  test('key, log, tool, webhook, playground and docs controls are present', () => {
    for (const id of [
      'devStats',
      'devKeysList',
      'devKeyForm',
      'devNewKey',
      'devLogsList',
      'devLogsErrors',
      'devToolsList',
      'devToolForm',
      'devWebhooksList',
      'devWebhookForm',
      'devWebhookSecret',
      'devPlaygroundModel',
      'devPlaygroundRun',
      'devPlaygroundOutput',
      'devDocs',
    ]) {
      has(html, new RegExp(`id="${id}"`), `developer control ${id}`);
    }
  });

  test('the developer menu entry and client are wired', () => {
    has(html, /id="menuDeveloper"[^>]*hidden/, 'hidden developer entry');
    has(developerJs, /ChatBotDeveloper/, 'developer API');
    has(developerJs, /\/developer\/keys/, 'key endpoint');
    has(developerJs, /\/developer\/webhooks/, 'webhook endpoint');
    has(developerJs, /plaintext_key/, 'one-time key reveal');
    has(developerJs, /signing_secret/, 'one-time webhook secret');
    has(developerJs, /sha256=HMAC-SHA256/, 'signature explanation');
  });
});

describe('CMS-driven Home content', () => {
  test('the announcement and suggestion slots exist inside the welcome screen', () => {
    const welcome = html.slice(html.indexOf('id="welcomeScreen"'));
    has(welcome.slice(0, 2000), /id="homeAnnouncement"/, 'announcement slot');
    has(welcome.slice(0, 2000), /id="homeSuggestions"/, 'suggestion slot');
    has(adminJs, /\/cms\/public/, 'public CMS read');
    has(adminJs, /cms-suggestion/, 'suggestion buttons');
  });
});

describe('static asset wiring', () => {
  test('both scripts load before script.js', () => {
    const adminAt = html.indexOf('<script defer src="js/admin.js"></script>');
    const developerAt = html.indexOf('<script defer src="js/developer-api.js"></script>');
    const scriptAt = html.indexOf('<script defer src="js/script.js"></script>');
    assert.ok(adminAt !== -1 && developerAt !== -1 && scriptAt !== -1);
    assert.ok(adminAt < scriptAt, 'admin.js loads before script.js');
    assert.ok(developerAt < scriptAt, 'developer-api.js loads before script.js');
  });

  test('the service worker precaches both scripts under a new cache version', () => {
    has(sw, /const CACHE_NAME = 'chatbotai-static-v19'/, 'cache version');
    has(sw, /'\/js\/admin\.js'/, 'admin.js precache');
    has(sw, /'\/js\/developer-api\.js'/, 'developer-api.js precache');
  });

  test('the drawers have styles', () => {
    has(css, /\.admin-drawer/, 'drawer layout');
    has(css, /\.admin-tab\.active/, 'active tab');
    has(css, /\.admin-row/, 'list rows');
    has(css, /\.dev-output/, 'playground output');
    has(css, /\.cms-announcement/, 'Home announcement');
  });

  test('every id the two scripts look up exists in the markup', () => {
    const ids = new Set(
      [...html.matchAll(/id="([A-Za-z0-9_]+)"/g)].map((match) => match[1] ?? ''),
    );
    const referenced = new Set<string>();
    for (const source of [adminJs, developerJs]) {
      for (const match of source.matchAll(/getElementById\('([A-Za-z0-9_]+)'\)/g)) {
        referenced.add(match[1] ?? '');
      }
    }
    const missing = [...referenced].filter((id) => !ids.has(id));
    assert.deepEqual(missing, [], `scripts reference missing ids: ${missing.join(', ')}`);
  });
});

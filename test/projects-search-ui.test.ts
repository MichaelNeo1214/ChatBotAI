/**
 * Static wiring for the Projects drawer, the command palette and the upgraded
 * share/export controls (Sections 10, 15, 16 and 26.1).
 *
 * These are source-level checks: no server, no browser. They guard the things
 * that break silently in production — a script loaded after the main bundle, a
 * control with no id, an id nothing references, a route missing from the Vercel
 * adapter, and a service worker that still serves the previous cache.
 */

import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const sw = readFileSync(new URL('../sw.js', import.meta.url), 'utf8');
const css = readFileSync(new URL('../css/style.css', import.meta.url), 'utf8');
const projects = readFileSync(new URL('../js/projects.js', import.meta.url), 'utf8');
const palette = readFileSync(new URL('../js/global-search.js', import.meta.url), 'utf8');
const chats = readFileSync(new URL('../js/chats.js', import.meta.url), 'utf8');
const adapter = readFileSync(new URL('../api/[...path].ts', import.meta.url), 'utf8');

function has(haystack: string, needle: RegExp | string, where: string): void {
  const found = typeof needle === 'string' ? haystack.includes(needle) : needle.test(haystack);
  assert.ok(found, `${where} is missing ${String(needle)}`);
}

describe('script loading', () => {
  test('projects and palette load before the main bundle', () => {
    const projectsAt = html.indexOf('src="js/projects.js"');
    const paletteAt = html.indexOf('src="js/global-search.js"');
    const mainAt = html.indexOf('src="js/script.js"');
    assert.ok(projectsAt > 0, 'projects.js is loaded');
    assert.ok(paletteAt > 0, 'global-search.js is loaded');
    assert.ok(mainAt > 0, 'script.js is loaded');
    assert.ok(projectsAt < mainAt, 'projects.js loads before script.js');
    assert.ok(paletteAt < mainAt, 'global-search.js loads before script.js');
  });

  test('the service worker precaches both modules with a new cache version', () => {
    has(sw, "'/js/projects.js'", 'sw.js precache');
    has(sw, "'/js/global-search.js'", 'sw.js precache');
    has(sw, /CACHE_NAME = 'chatbotai-static-v15'/, 'sw.js');
  });
});

describe('projects drawer', () => {
  test('carries the workspace switcher, list, tabs and form', () => {
    for (const id of [
      'projectsDrawer',
      'projectsDrawerTitle',
      'projectsClose',
      'workspaceSelect',
      'projectNewWorkspace',
      'projectNew',
      'projectSearch',
      'projectFavoritesOnly',
      'projectArchiveToggle',
      'projectsList',
      'projectsEmpty',
      'projectDetail',
      'projectDetailName',
      'projectDetailRole',
      'projectDetailBody',
      'projectFavorite',
      'projectMoveCurrent',
      'projectEdit',
      'projectDelete',
      'projectForm',
      'projectName',
      'projectDescription',
      'projectColor',
      'projectInstructions',
      'projectSave',
      'projectCancel',
      'projectNote',
    ]) {
      has(html, `id="${id}"`, 'index.html');
    }

    for (const tab of ['chats', 'files', 'memory', 'members', 'activity']) {
      has(html, `data-project-tab="${tab}"`, 'index.html');
    }

    has(html, 'aria-labelledby="projectsDrawerTitle"', 'index.html');
    has(html, 'id="wsProjects"', 'index.html sidebar entry');
  });

  test('the module drives the API and guards role-only controls', () => {
    has(projects, '/projects?', 'projects.js list call');
    has(projects, 'workspaceId', 'projects.js workspace scoping');
    has(projects, "role === 'owner' || state.role === 'editor'", 'projects.js write gate');
    has(projects, '/members', 'projects.js member management');
    has(projects, '/memory', 'projects.js project memory');
    has(projects, 'activity.length', 'projects.js activity tab');
  });
});

describe('command palette', () => {
  test('is keyboard driven and searches the global endpoint', () => {
    has(html, 'id="commandPalette"', 'index.html');
    has(html, 'aria-labelledby="paletteTabs"', 'index.html');

    for (const id of [
      'paletteInput',
      'paletteTabs',
      'paletteResults',
      'paletteRecent',
      'paletteEmpty',
      'paletteStatus',
      'paletteDateFrom',
      'paletteModel',
      'paletteFileType',
      'paletteTag',
      'paletteClearRecent',
    ]) {
      has(html, `id="${id}"`, 'index.html');
    }

    has(palette, '/api/search/global', 'global-search.js endpoint');
    has(palette, 'metaKey', 'global-search.js Cmd shortcut');
    has(palette, "'ArrowDown'", 'global-search.js keyboard navigation');
    has(palette, "'Enter'", 'global-search.js keyboard activation');
    has(palette, "'Escape'", 'global-search.js dismissal');
    has(palette, "'dateFrom'", 'global-search.js date filter');
    has(palette, "'tags'", 'global-search.js tag filter');
    has(palette, 'stopImmediatePropagation', 'global-search.js supersedes the old popup');

    // The sidebar entry the palette hangs off still exists.
    has(html, 'id="btnSearchPopup"', 'index.html sidebar search');
  });

  test('styles exist for the palette and drawer', () => {
    has(css, '.palette-overlay', 'style.css');
    has(css, '.project-item', 'style.css');
    has(css, '.share-message-picker', 'style.css');
  });
});

describe('share and export controls', () => {
  test('the dialog exposes selection, redaction, expiry and active links', () => {
    for (const id of [
      'shareSelectedOnly',
      'shareRedactPii',
      'shareExpiry',
      'shareMessagePicker',
      'sharePassword',
      'shareVisibility',
      'shareLinks',
      'shareLinksEmpty',
    ]) {
      has(html, `id="${id}"`, 'index.html');
    }

    has(chats, "'/shares'", 'chats.js unified share endpoint');
    has(chats, 'redactPii', 'chats.js redaction flag');
    has(chats, 'messageIds', 'chats.js selected messages');
    has(chats, 'data-revoke-token', 'chats.js revoke buttons');
    has(chats, 'expiresInHours', 'chats.js expiry');
  });

  test('the export menu offers DOCX, CSV and the attachment bundle', () => {
    for (const format of ['json', 'markdown', 'txt', 'html', 'pdf', 'docx', 'csv', 'attachments']) {
      has(html, `data-export="${format}"`, 'index.html export menu');
    }
    has(chats, 'attachments', 'chats.js attachment download');
    has(chats, 'export', 'chats.js export actions');
  });
});

describe('Vercel parity', () => {
  test('every new prefix is routed through the adapter', () => {
    for (const prefix of ['api/projects', 'api/workspaces', 'api/search/global', 'api/shares']) {
      has(adapter, prefix, 'api/[...path].ts ENGINE_PREFIXES');
    }
  });
});

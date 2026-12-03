import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

/**
 * Static checks for the search and research UI. There is no DOM in this suite,
 * so these assert the contract between the markup, the module and the server:
 * every control exists and is labelled, the module only calls routes that are
 * mounted, and the Vercel catch-all owns the same prefixes.
 */

const root = process.cwd();
const read = (rel: string): string => fs.readFileSync(path.join(root, rel), 'utf8');

const html = read('index.html');
const ui = read('js/search.js');
const app = read('js/script.js');
const css = read('css/style.css');
const catchAll = read(path.join('api', '[...path].ts'));
const expressApp = read('src/app.ts');

const CONTROL_IDS = [
  'btnWebSearch',
  'btnDeepResearch',
  'btnSearchFilters',
  'searchFilters',
  'searchMode',
  'searchDateRange',
  'searchCustomRange',
  'searchFrom',
  'searchTo',
  'searchDomains',
  'searchExcludeDomains',
  'searchFiltersApply',
  'searchFiltersReset',
  'searchResultsPanel',
  'searchResults',
  'searchResultsMeta',
  'searchResultsClose',
  'researchProgressPanel',
  'researchProgressBar',
  'researchPhase',
  'researchMeta',
  'researchStep',
  'researchPlan',
  'researchCancel',
  'researchHistory',
  'researchPanelClose',
  'researchReport',
  'researchExport',
  'researchExportPdf',
  'researchExportDocx',
  'researchHistoryDrawer',
  'researchHistoryList',
  'researchHistoryClose',
  'citationPopover',
  'citationBody',
  'citationClose',
  'urlPreview',
  'urlPreviewBody',
  'urlPreviewClose',
];

describe('search UI markup', () => {
  it('defines every control the module binds', () => {
    for (const id of CONTROL_IDS) {
      assert.ok(html.includes(`id="${id}"`), `index.html must define #${id}`);
      assert.ok(ui.includes(`'${id}'`), `js/search.js must bind #${id}`);
    }
  });

  it('labels the toggles and announces their state', () => {
    assert.match(html, /id="btnWebSearch"[^>]*aria-pressed="false"[^>]*aria-label="Web search"/);
    assert.match(html, /id="btnDeepResearch"[^>]*aria-pressed="false"[^>]*aria-label="Deep research"/);
    assert.match(html, /id="btnSearchFilters"[^>]*aria-expanded="false"[^>]*aria-controls="searchFilters"/);
    assert.match(ui, /setAttribute\('aria-pressed'/);
    assert.match(ui, /setAttribute\('aria-expanded'/);
  });

  it('exposes progress as a real progressbar with live step text', () => {
    assert.match(html, /role="progressbar"[^>]*aria-valuemin="0"[^>]*aria-valuemax="100"/);
    assert.match(html, /id="researchStep"[^>]*role="status"[^>]*aria-live="polite"/);
    assert.match(ui, /setAttribute\('aria-valuenow'/);
  });

  it('offers every search filter the backend accepts', () => {
    for (const value of ['web', 'news', 'images']) {
      assert.ok(html.includes(`<option value="${value}">`), `mode ${value} must be offered`);
    }
    for (const value of ['any', 'day', 'week', 'month', 'year', 'custom']) {
      assert.ok(html.includes(`<option value="${value}">`), `date range ${value} must be offered`);
    }
    assert.match(ui, /payload\.domains/);
    assert.match(ui, /payload\.excludeDomains/);
  });

  it('marks the dialogs as modal and gives each a close control', () => {
    assert.match(html, /id="citationPopover"[\s\S]*?role="dialog"[^>]*aria-modal="true"/);
    assert.match(html, /id="urlPreview"[\s\S]*?role="dialog"[^>]*aria-modal="true"/);
    assert.match(html, /id="researchHistoryDrawer"[\s\S]*?role="dialog"[^>]*aria-modal="true"/);
  });
});

describe('search UI module', () => {
  it('is valid JavaScript', () => {
    execFileSync(process.execPath, ['--check', path.join(root, 'js', 'search.js')], {
      cwd: root,
      encoding: 'utf8',
    });
  });

  it('loads after the knowledge module and before script.js', () => {
    const knowledgeAt = html.lastIndexOf('src="js/knowledge.js"');
    const searchAt = html.lastIndexOf('src="js/search.js"');
    const appAt = html.lastIndexOf('src="js/script.js"');

    assert.ok(searchAt >= 0, 'index.html must load js/search.js');
    assert.ok(knowledgeAt < searchAt, 'search.js loads after knowledge.js');
    assert.ok(searchAt < appAt, 'search.js must load before script.js hooks into it');
  });

  it('publishes the API script.js uses', () => {
    assert.match(ui, /window\.ChatBotWebSearch = \{/);
    assert.match(ui, /wantsSearch:/);
    assert.match(ui, /wantsResearch:/);
    assert.match(ui, /contextFor:/);
    assert.match(ui, /enhanceCitations:/);
    assert.match(app, /window\.ChatBotWebSearch/);
    assert.match(app, /wantsResearch\(\)/);
    assert.match(ui, /shouldAutoSearch/);
    assert.match(app, /shouldAutoSearch/);
  });

  it('only calls routes the backend serves', () => {
    assert.match(ui, /\/search\/web/);
    assert.match(ui, /\/search\/url-reader/);
    assert.match(ui, /'\/research'/);
    assert.match(ui, /\/resume/);
    assert.match(ui, /\/cancel/);
    assert.match(ui, /\/export\?format=/);
    assert.match(ui, /\/favicon\?domain=/);
  });

  it('inserts untrusted strings as text, never as HTML', () => {
    assert.equal(ui.includes('innerHTML'), false, 'search.js must not build HTML from results');
    assert.ok(ui.includes('textContent'));
  });

  it('renders result cards with favicon, domain, title and an external link', () => {
    for (const token of ['ws-card', 'ws-favicon', 'ws-domain', 'ws-title', 'ws-snippet', 'noopener noreferrer']) {
      assert.ok(ui.includes(token), `result card must include ${token}`);
    }
  });

  it('turns citation markers into buttons', () => {
    assert.match(ui, /\\\[\(\\d\{1,3\}\)\\\]/);
    assert.match(ui, /className = 'ws-cite'/);
    assert.match(ui, /createTreeWalker/);
  });

  it('streams research progress frame by frame', () => {
    assert.match(ui, /text\/event-stream/);
    assert.match(ui, /eventName === 'progress'/);
    assert.match(ui, /eventName === 'done'/);
    assert.match(ui, /AbortController/);
    assert.match(ui, /reader\.read\(\)/);
  });
});

describe('search UI styles', () => {
  it('styles the strip, cards, progress and citation chips', () => {
    for (const selector of ['.ws-card', '.ws-favicon', '.ws-cite', '.ws-bar-fill', '.ws-panel', '.ws-plan-item.active']) {
      assert.ok(css.includes(selector), `css/style.css must style ${selector}`);
    }
  });

  it('keeps the content security policy strict for images', () => {
    // The main app keeps images local/data/blob. The auth page adds the Google
    // avatar hosts, which is why the non-auth branch is asserted explicitly.
    assert.match(expressApp, /: "'self' data: blob:"/);
    assert.equal(/img-src [^;]*https:/.test(expressApp), false);
  });
});

describe('route parity', () => {
  it('mounts both routers', () => {
    assert.match(expressApp, /app\.use\('\/api\/search', searchRouter\)/);
    assert.match(expressApp, /app\.use\('\/api\/research', researchRouter\)/);
  });

  it('registers both prefix families for Vercel', () => {
    assert.ok(catchAll.includes("'/api/search'"));
    assert.ok(catchAll.includes("'/api/research'"));
    assert.ok(catchAll.includes('isEnginePath'));
  });

  it('serves every documented endpoint from the routers', () => {
    const searchRoutes = read('src/routes/search.ts');
    const researchRoutes = read('src/routes/research.ts');

    for (const route of ["'/web'", "'/url-reader'", "'/favicon'"]) {
      assert.ok(searchRoutes.includes(route), `search router must declare ${route}`);
    }
    for (const route of ["'/'", "'/:id'", "'/:id/resume'", "'/:id/cancel'", "'/:id/export'"]) {
      assert.ok(researchRoutes.includes(route), `research router must declare ${route}`);
    }
    assert.match(researchRoutes, /isReportFormat/);
  });
});

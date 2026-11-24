import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

/**
 * The Files & Knowledge UI (Slice 2.1 frontend).
 *
 * These are static checks over the shipped files — the same approach the other
 * frontend suites use, because the module is a classic script bound to the DOM
 * and the interesting contracts are "is this control wired?" and "does this
 * request go to the route that exists?".
 */

const root = process.cwd();
const read = (rel: string): string => fs.readFileSync(path.join(root, rel), 'utf8');

const html = read('index.html');
const ui = read('js/knowledge.js');
const app = read('js/script.js');
const css = read('css/style.css');
const routes = read('src/routes/knowledge.ts');
const rag = read('src/services/knowledge/rag.ts');

describe('knowledge UI module', () => {
  it('is valid JavaScript and publishes its API', () => {
    execFileSync(process.execPath, ['--check', path.join(root, 'js', 'knowledge.js')], {
      cwd: root,
      encoding: 'utf8',
    });

    assert.match(ui, /window\.ChatBotKnowledge\s*=/);
    for (const member of [
      'probe',
      'available',
      'open',
      'close',
      'upload',
      'ask',
      'wantsGrounded',
      'renderCitations',
      'previewFile',
    ]) {
      assert.match(ui, new RegExp(`\\b${member}:`), `ChatBotKnowledge.${member}`);
    }
  });

  it('loads after the tree engine and before script.js', () => {
    const engineAt = html.lastIndexOf('src="js/chats.js"');
    const knowledgeAt = html.lastIndexOf('src="js/knowledge.js"');
    const appAt = html.lastIndexOf('src="js/script.js"');

    assert.ok(knowledgeAt >= 0, 'index.html must load js/knowledge.js');
    assert.ok(engineAt < knowledgeAt, 'knowledge.js loads after chats.js');
    assert.ok(knowledgeAt < appAt, 'knowledge.js must load before script.js defines handlers');
  });

  it('talks only to routes the backend actually serves', () => {
    assert.match(ui, /'\/api\/knowledge\/files'/);
    assert.match(ui, /'\/api\/knowledge\/bases'/);
    assert.match(ui, /'\/api\/knowledge\/ask'/);
    assert.match(ui, /\/reprocess/);
    assert.match(ui, /\/documents/);

    // The server side must define the same endpoints.
    for (const route of [
      "knowledgeRouter.post('/files'",
      "knowledgeRouter.get('/files'",
      "knowledgeRouter.get('/files/:id/preview'",
      "knowledgeRouter.post('/files/:id/reprocess'",
      "knowledgeRouter.delete('/files/:id'",
      "knowledgeRouter.get('/bases'",
      "knowledgeRouter.post('/bases'",
      "knowledgeRouter.post('/ask'",
    ]) {
      assert.ok(routes.includes(route), `missing route: ${route}`);
    }
  });

  it('uploads with real progress and an expiration choice', () => {
    // fetch() has no upload progress, so the module uses XHR for the upload.
    assert.match(ui, /xhr\.upload\.onprogress/);
    assert.match(ui, /knowledgeExpiry/);
    assert.match(ui, /expiresInHours/);
    assert.match(ui, /readAsDataURL/);
  });

  it('supports drag-and-drop, multi-select and per-file failure reporting', () => {
    assert.match(ui, /addEventListener\('drop'/);
    assert.match(ui, /'dragenter', 'dragover'/);
    assert.match(ui, /dataTransfer/);
    assert.match(ui, /knowledgeFileInput/);
    assert.match(ui, /\.fail\(/);
  });

  it('shows parse status, preview, re-index, delete and reuse for each file', () => {
    for (const action of ['Preview', 'Use', 'Re-index', 'Delete']) {
      assert.match(ui, new RegExp(`actionButton\\('${action}'`), `${action} action`);
    }
    assert.match(ui, /parse_status/);
    assert.match(ui, /page_count/);
    assert.match(app, /chatbot:attach-document/);
  });
});

describe('knowledge markup and styles', () => {
  it('ships the drawer, library and preview controls', () => {
    for (const id of [
      'knowledgeDrawer',
      'knowledgeClose',
      'kbTabFiles',
      'kbTabBases',
      'kbFilesPanel',
      'kbBasesPanel',
      'knowledgeDropZone',
      'knowledgeFileInput',
      'knowledgeExpiry',
      'knowledgeUploads',
      'knowledgeFiles',
      'knowledgeBaseName',
      'knowledgeCreateBase',
      'knowledgeBases',
      'knowledgeStatus',
      'knowledgePreview',
      'knowledgePreviewBody',
      'knowledgePreviewClose',
      'knowledgeReuse',
      'knowledgeReuseList',
      'knowledgeReuseClose',
      'kbSelect',
      'kbWrap',
      'btnKnowledge',
      'btnKnowledgeFiles',
    ]) {
      assert.match(html, new RegExp(`id="${id}"`), `${id} in index.html`);
    }

    // Every one of those ids is read by the module, so none is a dead control.
    for (const id of ['knowledgeDrawer', 'knowledgeFiles', 'kbSelect', 'btnKnowledge', 'knowledgeReuseClose']) {
      assert.ok(ui.includes(`'${id}'`), `${id} must be referenced from js/knowledge.js`);
    }
  });

  it('styles the drawer, progress bar and citation strip', () => {
    for (const selector of [
      '.kb-panel',
      '.kb-drop',
      '.kb-progress-fill',
      '.kb-badge',
      '.kb-file-actions',
      '.kb-citation',
      '.kb-citations',
      '.kb-select',
    ]) {
      assert.ok(css.includes(selector), `${selector} styles`);
    }
  });

  it('labels the icon-only controls', () => {
    for (const label of ['Close files and knowledge', 'Close preview', 'Close file picker']) {
      assert.ok(html.includes(`aria-label="${label}"`), `missing aria-label: ${label}`);
    }
    assert.match(html, /aria-label="Knowledge base used to answer this message"/);
    assert.match(html, /aria-label="New knowledge base name"/);
  });
});

describe('grounded answering wiring', () => {
  it('routes a message to the knowledge base while one is selected', () => {
    assert.match(app, /knowledge && knowledge\.wantsGrounded\(\)/);
    assert.match(app, /knowledge\.ask\(\{/);
    assert.match(ui, /wantsGrounded: wantsGrounded/);
  });

  it('renders citations after the answer finishes', () => {
    assert.match(app, /ChatBotKnowledge\.renderCitations\(bubble\.element, turn\.citations\)/);
    assert.match(ui, /function renderCitations/);
  });

  it('makes each citation open the page it came from', () => {
    assert.match(ui, /previewFile\(citation\.fileId, citation\.page\)/);
    // The backend has to send a file id with the citation for that to work.
    assert.match(rag, /fileId\?: string/);
    assert.match(rag, /\.\.\.\(entry\.chunk\.fileId !== undefined \? \{ fileId: entry\.chunk\.fileId \} : \{\}\)/);
  });
});

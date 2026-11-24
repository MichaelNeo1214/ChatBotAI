import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

/**
 * Slice 1.4 wiring.
 *
 * These are static checks plus a stubbed load of js/chats.js: the module is a
 * classic script that publishes itself on `window`, so it can be evaluated
 * against a fake document the same way js/share.js is tested.
 */

const root = process.cwd();
const read = (rel: string): string => fs.readFileSync(path.join(root, rel), 'utf8');

const html = read('index.html');
const engine = read('js/chats.js');
const app = read('js/script.js');
const css = read('css/style.css');

interface ChatsApi {
  probe(): Promise<boolean>;
  isAvailable(): boolean;
  canStream(): boolean;
  loadModels(): Promise<unknown[]>;
  models(): unknown[];
  streamTurn(options: unknown): Promise<unknown>;
  regenerate(options?: unknown): Promise<unknown>;
  continueAnswer(options?: unknown): Promise<unknown>;
  decorate(bubble: unknown, turn: unknown): Promise<void>;
  branchInfo(thread: string, messageId: string): Promise<unknown>;
  switchBranch(thread: string, messageId: string): Promise<unknown>;
  setTemporary(on: boolean): void;
  isTemporary(): boolean;
  openShareDialog(): void;
  closeShareDialog(): void;
  exportUrl(format: string, conversationId?: string): string;
  setThread(id: string | null): void;
  threadId(): string | null;
  init(): void;
}

function loadEngine(): ChatsApi {
  const host = globalThis as Record<string, unknown>;
  const hadWindow = 'window' in host;
  const previousWindow = host.window;

  const stub: Record<string, unknown> = {
    location: { origin: 'https://chat.example' },
    addEventListener: () => undefined,
    dispatchEvent: () => true,
    // Parameter properties are not erasable syntax, so the event stub is plain.
    CustomEvent: class {
      type: string;
      init: unknown;
      constructor(type: string, init?: unknown) {
        this.type = type;
        this.init = init;
      }
    }
  };

  const documentStub = {
    readyState: 'complete',
    body: { classList: { toggle: () => false, add: () => undefined, remove: () => undefined } },
    getElementById: () => null,
    querySelector: () => null,
    addEventListener: () => undefined,
    dispatchEvent: () => true,
    createElement: () => ({
      className: '',
      hidden: false,
      setAttribute: () => undefined,
      addEventListener: () => undefined,
      insertAdjacentHTML: () => undefined
    })
  };

  host.window = stub;
  const hadDocument = 'document' in host;
  const previousDocument = host.document;
  host.document = documentStub;
  delete stub['ChatBotChats'];

  try {
    // A classic script, so evaluating the source runs the IIFE exactly as a
    // <script> tag would.
    new Function(engine)();
    const api = stub['ChatBotChats'];
    assert.ok(api, 'js/chats.js must publish window.ChatBotChats');
    return api as ChatsApi;
  } finally {
    if (hadWindow) host.window = previousWindow;
    else delete host.window;
    if (hadDocument) host.document = previousDocument;
    else delete host.document;
  }
}

describe('frontend engine module', () => {
  it('is valid JavaScript and publishes its API', () => {
    execFileSync(process.execPath, ['--check', path.join(root, 'js', 'chats.js')], {
      cwd: root,
      encoding: 'utf8',
    });

    const api = loadEngine();
    for (const name of [
      'probe',
      'canStream',
      'loadModels',
      'streamTurn',
      'regenerate',
      'continueAnswer',
      'decorate',
      'branchInfo',
      'switchBranch',
      'setTemporary',
      'openShareDialog',
      'exportUrl',
    ]) {
      assert.equal(typeof (api as unknown as Record<string, unknown>)[name], 'function', name);
    }
  });

  it('is not streaming until a catalog model is selected', () => {
    const api = loadEngine();
    // No probe has succeeded in this stub, so the legacy transport stays in use.
    assert.equal(api.canStream(), false);
    assert.equal(api.isTemporary(), false);
  });

  it('loads before script.js so the engine is defined when it is consulted', () => {
    // lastIndexOf: earlier comments mention js/script.js by name.
    const engineAt = html.lastIndexOf('src="js/chats.js"');
    const appAt = html.lastIndexOf('src="js/script.js"');
    assert.ok(engineAt >= 0, 'index.html must load js/chats.js');
    assert.ok(appAt >= 0, 'index.html must load js/script.js');
    assert.ok(engineAt < appAt, 'js/chats.js must load before js/script.js');
  });

  it('builds export URLs against the tree endpoint', () => {
    const api = loadEngine();
    api.setThread('abc-123');
    assert.equal(api.exportUrl('pdf'), '/api/chats/abc-123/export?format=pdf');
    assert.equal(api.exportUrl('md', 'x/y'), '/api/chats/x%2Fy/export?format=md');
  });
});

describe('script.js integration', () => {
  it('routes turns through the engine when a catalog model is selected', () => {
    assert.match(app, /window\.ChatBotChats/);
    assert.match(app, /engine\.canStream\(\)/);
    assert.match(app, /engine\.streamTurn\(/);
    assert.match(app, /intent: intent \|\| 'send'/);
  });

  it('keeps the legacy transport as the fallback', () => {
    // Production may not serve /api/chats; the old endpoint must still exist.
    assert.match(app, /fetch\(API_BASE \+ '\/chat'/);
    assert.match(app, /headers: headers,/);
  });

  it('regenerates through the dedicated endpoint instead of a second prompt', () => {
    assert.match(app, /'regenerate'/);
    assert.match(app, /runAssistant\(lastTurn\.raw, lastTurn\.files, lastTurn\.rag, undefined, 'regenerate'\)/);
  });

  it('decorates the finished bubble with branch information', () => {
    assert.match(app, /ChatBotChats\.decorate\(bubble\.element, turn\)/);
  });

  it('skips the browser key gate for server-keyed catalog models', () => {
    assert.match(app, /const catalogTurn = !!\(window\.ChatBotChats && window\.ChatBotChats\.canStream\(\)\)/);
    // The Image picker also resolves its credential server-side (stored key,
    // deployment key, or the offline renderer), so it skips the gate too.
    assert.match(app, /if \(!catalogTurn && currentModelKey !== 'image' && !modelHasKey\(currentModelKey\)\)/);
  });

  it('resets the catalog selection when a legacy option is picked', () => {
    assert.match(app, /chatbot:catalog-model/);
    assert.match(engine, /chatbot:catalog-model/);
  });
});

describe('workspace UI markup', () => {
  it('has the model selector host the catalog appends to', () => {
    assert.match(html, /id="modelDropdown"/);
    assert.match(engine, /renderModelMenu/);
    assert.match(engine, /model-badge free/);
    assert.match(engine, /model-badge byok/);
  });

  it('ships the collapsible sidebar, Temporary Chat banner, share dialog and export menu', () => {
    for (const id of [
      'btnCollapseSidebar',
      'btnTempChat',
      'tempBanner',
      'btnExitTemp',
      'btnShareChat',
      'shareDialog',
      'shareVisibility',
      'shareCreate',
      'shareLink',
      'shareCopy',
      'btnExportMenu',
      'exportMenu',
      'btnForkChat',
    ]) {
      assert.match(html, new RegExp(`id="${id}"`), `${id} in index.html`);
    }

    for (const format of ['json', 'markdown', 'txt', 'html', 'pdf']) {
      assert.match(html, new RegExp(`data-export="${format}"`), `export format ${format}`);
    }
  });

  it('styles every new component', () => {
    for (const selector of [
      '.temp-banner',
      '.share-dialog',
      '.export-menu',
      '.branch-switcher',
      '.model-badge',
      '.model-group-label',
    ]) {
      assert.match(css, new RegExp(selector.replace('.', '\\.')), `${selector} styles`);
    }
  });

  it('collapses the sidebar through the existing collapsed state', () => {
    assert.match(engine, /sidebar\.classList\.toggle\('collapsed'\)/);
    assert.match(css, /\.sidebar\.collapsed/);
  });

  it('renders the branch switcher as an accessible group', () => {
    assert.match(engine, /setAttribute\('aria-label', 'Response branch'\)/);
    assert.match(engine, /data-branch="prev"/);
    assert.match(engine, /data-branch="next"/);
    assert.match(engine, /branch-count/);
  });
});

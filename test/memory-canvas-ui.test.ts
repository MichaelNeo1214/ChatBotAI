/**
 * Memory & Canvas UI contract tests (Sections 8, 12, 26).
 *
 * The client modules are loaded in a stubbed browser so their public API and
 * every DOM id they depend on are checked against index.html. Nothing here
 * clicks through the UI: it verifies the wiring contract (ids, ARIA labels,
 * script order, precache, and route parity with the Express app).
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

const root = process.cwd();
const read = (rel: string): string => fs.readFileSync(path.join(root, rel), 'utf8');
const html = read('index.html');

interface StubWindow extends Record<string, unknown> {
    document: Record<string, unknown>;
}

/**
 * Evaluates one front-end module with `window`, `document` and `localStorage`
 * stubbed, then returns the global it publishes.
 */
function loadModule(name: string): Record<string, unknown> {
    const host = globalThis as unknown as Record<string, unknown>;
    // Node defines some of these (navigator) as getter-only globals, so the
    // values are swapped through property descriptors and restored verbatim.
    const saved = new Map<string, PropertyDescriptor | undefined>();
    for (const key of ['window', 'document', 'localStorage', 'confirm', 'navigator']) {
        saved.set(key, Object.getOwnPropertyDescriptor(host, key));
    }

    const store = new Map<string, string>();
    const documentStub = {
        getElementById: () => null,
        querySelector: () => null,
        querySelectorAll: () => [],
        addEventListener: () => {},
        removeEventListener: () => {},
        createElement: () => ({ style: {}, classList: { add() {}, remove() {}, toggle() {} }, appendChild() {}, remove() {}, setAttribute() {} }),
        body: { addEventListener: () => {}, appendChild() {}, classList: { add() {}, remove() {}, toggle() {} } },
        execCommand: () => true,
    };

    const stub: StubWindow = {
        location: { hash: '', origin: 'https://chat.example', pathname: '/', search: '' },
        history: { replaceState: () => {} },
        btoa: (s: string) => Buffer.from(s, 'binary').toString('base64'),
        atob: (s: string) => Buffer.from(s, 'base64').toString('binary'),
        TextEncoder,
        TextDecoder,
        URL,
        Blob,
        setTimeout,
        clearTimeout,
        fetch: async () => new Response('{}', { status: 200 }),
        getSelection: () => null,
        localStorage: {
            getItem: (key: string) => (store.has(key) ? store.get(key)! : null),
            setItem: (key: string, value: string) => { store.set(key, String(value)); },
            removeItem: (key: string) => { store.delete(key); },
        },
        document: documentStub,
        addEventListener: () => {},
        removeEventListener: () => {},
    };

    const define = (key: string, value: unknown): void => {
        Object.defineProperty(host, key, {
            value,
            configurable: true,
            writable: true,
            enumerable: true,
        });
    };

    define('window', stub);
    define('document', documentStub);
    define('localStorage', stub.localStorage);
    define('confirm', () => true);
    define('navigator', { clipboard: { writeText: async () => {} } });

    try {
        const source = read(`js/${name}.js`);
        new Function(source)();
        const apiName = `ChatBot${name.charAt(0).toUpperCase() + name.slice(1)}`;
        return stub[apiName] as Record<string, unknown>;
    } finally {
        for (const [key, descriptor] of saved) {
            if (descriptor === undefined) delete host[key];
            else Object.defineProperty(host, key, descriptor);
        }
    }
}

function idsIn(source: string): string[] {
    return [...source.matchAll(/id="([A-Za-z][\w-]*)"/g)].map((match) => match[1]!);
}

function hasMarkup(id: string): boolean {
    return new RegExp(`id="${id}"`).test(html);
}

describe('Memory module (Section 8)', () => {
    it('loads and publishes the full API', () => {
        const api = loadModule('memory');
        assert.ok(api, 'ChatBotMemory should exist');
        const functions = [
            'probe', 'isAvailable', 'list', 'create', 'update', 'delete',
            'approve', 'reject', 'resolve', 'conflicts', 'extract',
            'clearAll', 'purgeExpired', 'getSettings', 'getPersonalization',
            'updatePersonalization', 'savePersonalization', 'loadPersonalization',
            'openDrawer', 'closeDrawer', 'refresh', 'badgeHtml', 'attachBadge', 'attach',
        ];
        for (const name of functions) {
            assert.strictEqual(typeof api[name], 'function', `${name} should be a function`);
        }
        assert.deepStrictEqual(api['CATEGORIES'], [
            'preferences', 'projects', 'learning', 'work', 'instructions', 'general',
        ]);
    });

    it('escapes memory text in the "Used memory" badge and returns nothing for an empty list', () => {
        const api = loadModule('memory');
        const badge = api['badgeHtml'] as (memories: unknown[]) => string;
        assert.strictEqual(badge([]), '');
        const markup = badge([
            { id: '1', category: 'preferences', content: '<img src=x onerror=alert(1)>' },
        ]);
        assert.match(markup, /Used memory \(1\)/);
        assert.doesNotMatch(markup, /<img src=x/);
        assert.match(markup, /&lt;img/);
        assert.match(markup, /data-memory-badge-pop/);
    });

    it('calls only memory and personalization routes', () => {
        const source = read('js/memory.js');
        const apiPaths = [...source.matchAll(/\/api\/[A-Za-z0-9_/-]+/g)].map((match) => match[0]);
        for (const apiPath of new Set(apiPaths)) {
            assert.ok(
                apiPath === '/api/memories' || apiPath.startsWith('/api/memories/') ||
                apiPath === '/api/settings' || apiPath.startsWith('/api/settings/'),
                `memory.js calls an undeclared route ${apiPath}`,
            );
        }
    });

    it('serves every route the memory module calls', () => {
        const routes = read('src/routes/memories.ts') + read('src/routes/settings.ts');
        for (const suffix of ['/approve', '/reject', '/resolve', '/conflicts', '/extract', '/purge-expired']) {
            assert.ok(routes.includes(suffix), `${suffix} route should exist`);
        }
    });
});

describe('Canvas module (Section 12)', () => {
    it('loads and publishes the full API', () => {
        const api = loadModule('canvas');
        assert.ok(api, 'ChatBotCanvas should exist');
        const functions = [
            'probe', 'isAvailable', 'list', 'create', 'get', 'update', 'delete',
            'versions', 'diff', 'restore', 'aiAction', 'export',
            'open', 'openFromText', 'close', 'newDocument', 'save',
            'undo', 'redo', 'compare', 'attach',
        ];
        for (const name of functions) {
            assert.strictEqual(typeof api[name], 'function', `${name} should be a function`);
        }
        assert.deepStrictEqual(api['MODES'], ['richtext', 'markdown', 'code']);
        assert.deepStrictEqual(api['ACTIONS'], [
            'rewrite', 'expand', 'shorten', 'fix_grammar', 'improve_clarity',
            'change_tone', 'outline', 'title', 'summary',
        ]);
    });

    it('calls only canvas routes the Express app serves', () => {
        const source = read('js/canvas.js');
        const apiPaths = [...source.matchAll(/\/api\/[A-Za-z0-9_/-]+/g)].map((match) => match[0]);
        for (const apiPath of new Set(apiPaths)) {
            assert.ok(
                apiPath === '/api/canvas' || apiPath.startsWith('/api/canvas/'),
                `canvas.js calls an undeclared route ${apiPath}`,
            );
        }
        const routes = read('src/routes/canvas.ts');
        for (const suffix of ['/versions', '/diff', '/restore/', '/ai-action', '/export']) {
            assert.ok(routes.includes(suffix), `canvas route ${suffix} should exist`);
        }
    });

    it('supports autosave, crash recovery, undo/redo and both diff views', () => {
        const source = read('js/canvas.js');
        assert.match(source, /localStorage\.setItem\(DRAFT_KEY/);
        assert.match(source, /Recovered an unsaved draft/);
        assert.match(source, /function undo\(\)/);
        assert.match(source, /function redo\(\)/);
        assert.match(source, /function renderDiff\(before, after, mode/);
        assert.match(source, /'side'/);
        assert.match(source, /'inline'/);
        assert.match(source, /data-version-restore/);
        assert.match(source, /export\?format=/);
    });
});

describe('Memory & Canvas markup', () => {
    const requiredIds = [
        'memoryDrawer', 'memoryClose', 'memoryEnabled', 'memoryClearAll',
        'memoryTabApproved', 'memoryTabPending', 'memoryTabConflicts',
        'memoryPendingCount', 'memoryConflictCount', 'memorySearch',
        'memoryCategoryFilters', 'memoryList', 'memoryEmpty',
        'memoryForm', 'memoryInput', 'memoryCategory', 'memoryExpiresAt',
        'memoryNote',
        'canvasWorkspace', 'canvasClose', 'canvasTitle', 'canvasDocPicker', 'canvasMode',
        'canvasLanguage', 'canvasUndo', 'canvasRedo', 'canvasCopy', 'canvasSave',
        'canvasVersionsToggle', 'canvasVersions', 'canvasVersionsClose',
        'canvasVersionList', 'canvasDiffCompare', 'canvasDiffMode', 'canvasDiffRun',
        'canvasDiff', 'canvasDocActions', 'canvasSelectionToolbar', 'canvasTone',
        'canvasEditor', 'canvasRichEditor', 'canvasPreview', 'canvasStatus',
        'canvasExportMd', 'canvasExportDocx', 'canvasExportPdf', 'canvasNewDoc',
        'btnNewCanvas', 'convMemoryToggle', 'tempMemoryToggle', 'wsCanvas',
        'prefMemoryEnabled', 'prefTemporaryMemory', 'prefOpenMemory', 'prefSave',
        'prefStatus', 'prefLanguage', 'prefResponseLength', 'prefResponseStyle',
        'prefTone', 'prefCodingLanguage', 'prefFormatting', 'prefCustomInstructions',
        'prefDefaultModel', 'prefDefaultMode', 'prefDisplayName', 'prefOccupation',
        'prefLocation', 'prefAbout',
    ];

    it('declares every id the modules bind, exactly once', () => {
        const ids = idsIn(html);
        for (const id of requiredIds) {
            const count = ids.filter((value) => value === id).length;
            assert.strictEqual(count, 1, `index.html should contain ${id} exactly once (found ${count})`);
        }
    });

    it('uses the split-pane editor controls inside the canvas workspace', () => {
        const canvasStart = html.indexOf('id="canvasWorkspace"');
        assert.ok(canvasStart > 0, 'canvas workspace exists');
        const canvasBlock = html.slice(canvasStart, canvasStart + 9000);
        assert.match(canvasBlock, /class="cw-editor-pane"/);
        assert.match(canvasBlock, /class="cw-versions"/);
        assert.match(canvasBlock, /id="canvasEditor"/);
        assert.match(canvasBlock, /id="canvasPreview"/);
        for (const mode of ['richtext', 'markdown', 'code']) {
            assert.match(canvasBlock, new RegExp(`value="${mode}"`), `${mode} mode option`);
        }
        for (const action of ['rewrite', 'expand', 'shorten', 'fix_grammar', 'improve_clarity', 'change_tone']) {
            assert.match(
                canvasBlock,
                new RegExp(`data-canvas-action="${action}"`),
                `selection action ${action}`,
            );
        }
        for (const action of ['outline', 'title', 'summary']) {
            assert.match(
                canvasBlock,
                new RegExp(`data-canvas-doc-action="${action}"`),
                `document action ${action}`,
            );
        }
    });

    it('labels the memory drawer and canvas controls for assistive technology', () => {
        const ariaChecks: Array<[string, RegExp]> = [
            ['memoryDrawer', /role="dialog"[^>]*aria-modal="true"/],
            ['canvasWorkspace', /role="region"[^>]*aria-label="Canvas document editor"/],
            ['canvasSelectionToolbar', /role="toolbar"[^>]*aria-label="AI actions for the selection"/],
            ['canvasDocActions', /role="toolbar"[^>]*aria-label="AI document actions"/],
            ['convMemoryToggle', /aria-pressed="true"/],
            ['tempMemoryToggle', /aria-pressed="false"/],
        ];
        for (const [id, pattern] of ariaChecks) {
            const tag = html.match(new RegExp(`<[^>]*id="${id}"[^>]*>`))?.[0] ?? '';
            assert.match(tag, pattern, `${id} should carry the expected ARIA attributes`);
        }
    });

    it('has the sidebar entries for Memory, Image Library and Canvas (Section 26)', () => {
        for (const id of ['wsMemory', 'wsImageLibrary', 'wsCanvas']) {
            const tag = html.match(new RegExp(`<[^>]*id="${id}"[^>]*>`))?.[0] ?? '';
            assert.ok(tag !== '', `${id} should exist`);
            assert.match(tag, /aria-label=/, `${id} should have an aria-label`);
        }
        assert.match(html, /id="workspaceNav"/);
    });

    it('loads the modules before script.js and precaches them', () => {
        const memoryAt = html.indexOf('src="js/memory.js"');
        const canvasAt = html.indexOf('src="js/canvas.js"');
        const scriptAt = html.indexOf('src="js/script.js"');
        assert.ok(memoryAt > 0 && canvasAt > 0, 'both modules are loaded');
        assert.ok(memoryAt < scriptAt, 'memory.js loads before script.js');
        assert.ok(canvasAt < scriptAt, 'canvas.js loads before script.js');

        const sw = read('sw.js');
        assert.match(sw, /\/js\/memory\.js/);
        assert.match(sw, /\/js\/canvas\.js/);
    });

    it('registers both route families for the serverless engine', () => {
        const engine = read('api/[...path].ts');
        assert.match(engine, /'\/api\/memories'/);
        assert.match(engine, /'\/api\/canvas'/);
        const app = read('src/app.ts');
        assert.match(app, /app\.use\('\/api\/memories', memoriesRouter\)/);
        assert.match(app, /app\.use\('\/api\/canvas', canvasRouter\)/);
    });

    it('scans the new modules in the existing static test suites', () => {
        const markupTest = read('test/markup-integrity.test.ts');
        const featuresTest = read('test/features-and-controls.test.ts');
        assert.match(markupTest, /'memory\.js'/);
        assert.match(markupTest, /'canvas\.js'/);
        assert.match(featuresTest, /'memory\.js'/);
        assert.match(featuresTest, /'canvas\.js'/);
    });

    it('keeps the "Open in Canvas" entry points on replies and code blocks', () => {
        const script = read('js/script.js');
        assert.match(script, /data-action="canvas"/);
        assert.match(script, /data-code-canvas/);
        assert.match(script, /ChatBotCanvas\.openFromText/);
        assert.match(script, /ChatBotMemory\.badgeHtml/);
    });
});

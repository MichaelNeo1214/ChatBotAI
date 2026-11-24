import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

/**
 * The image studio's client contract.
 *
 * A control that is in the DOM but wired to nothing, a script that loads after
 * the module that needs it, or a fetch to a route the server does not serve are
 * all silent failures in the browser. These assertions catch each of those
 * without a browser: the markup, the module wiring and the API parity are all
 * checked against the same source files the app ships.
 */
const root = process.cwd();
const read = (rel: string): string => fs.readFileSync(path.join(root, rel), 'utf8');

const html = read('index.html');
const imagesJs = read('js/images.js');
const scriptJs = read('js/script.js');
const css = read('css/style.css');
const sw = read('sw.js');
const routes = read('src/routes/images.ts');
const appTs = read('src/app.ts');
const vercelCatchAll = read('api/[...path].ts');
const types = read('src/services/images/types.ts');

function has(source: string, pattern: RegExp, label: string): void {
  assert.ok(pattern.test(source), `${label} does not match ${pattern}`);
}

describe('studio markup', () => {
  it('has the generation controls the API accepts', () => {
    for (const id of [
      'imageStudio',
      'imagePrompt',
      'imageAspect',
      'imageResolution',
      'imageCount',
      'imageStyle',
      'imageProvider',
      'imageEnhance',
      'imageGenerate',
      'imageResults',
      'imageStatus',
      'imageReferenceInput',
      'imageReferenceName',
    ]) {
      assert.ok(html.includes(`id="${id}"`), `missing control: ${id}`);
    }

    // The ratios offered in the UI must be the ones the server validates.
    const ratios = [...(types.match(/ASPECT_RATIOS = \[([^\]]+)\]/)?.[1] ?? '').matchAll(/'([^']+)'/g)].map(
      (match) => match[1],
    );
    assert.deepEqual(ratios, ['1:1', '16:9', '9:16', '4:3', '3:4']);

    const optionValues = [...(html.match(/id="imageAspect"[\s\S]*?<\/select>/)?.[0] ?? '').matchAll(
      /<option value="([^"]+)"/g,
    )].map((match) => match[1]);
    assert.deepEqual(optionValues, ratios);
  });

  it('has the mask editor and transform controls', () => {
    for (const id of [
      'imageMaskCanvas',
      'imageBrushMode',
      'imageBrushSize',
      'imageMaskClear',
      'imageOperation',
      'imageEditPrompt',
      'imagePickFile',
      'imageEditFile',
      'imageCropWidth',
      'imageCropHeight',
      'imageFormat',
      'imageApplyTransform',
      'imageEditSubmit',
      'imageEditStatus',
      'imageVersions',
    ]) {
      assert.ok(html.includes(`id="${id}"`), `missing control: ${id}`);
    }

    has(html, /<canvas[^>]*id="imageMaskCanvas"[^>]*aria-label="[^"]+"/, 'mask canvas needs an accessible name');
    has(html, /id="imageFormat"[\s\S]{0,200}<option value="png"/, 'PNG must be offered');
    has(html, /id="imageFormat"[\s\S]{0,400}<option value="webp"/, 'WEBP must be offered');
  });

  it('offers every vision mode the server knows', () => {
    const serverModes = [...(types.match(/VISION_MODES = \[([\s\S]*?)\] as const/)?.[1] ?? '').matchAll(/'([^']+)'/g)].map(
      (match) => match[1],
    );
    assert.ok(serverModes.length >= 9);

    const submenu = html.match(/id="visionSubmenu"[\s\S]*?<\/div>/)?.[0] ?? '';
    const uiModes = [...submenu.matchAll(/data-vision="([^"]+)"/g)].map((match) => match[1]);
    assert.deepEqual([...uiModes].sort(), [...serverModes].sort());
  });

  it('opens the studio from the composer and the library drawer', () => {
    for (const id of ['btnGenerateImage', 'btnEditImage', 'imageLibraryDrawer', 'imageLibraryList', 'imageLibrarySearch', 'imageLibraryClose', 'imageLibraryOpen']) {
      assert.ok(html.includes(`id="${id}"`), `missing control: ${id}`);
    }
    has(imagesJs, /bind\('btnGenerateImage', 'click'/, 'generate entry point');
    has(imagesJs, /bind\('btnEditImage', 'click'/, 'edit entry point');
    has(imagesJs, /bind\('imageLibraryOpen', 'click'/, 'library entry point');
  });

  it('loads the module before the chat engine and precaches it', () => {
    const imagesAt = html.indexOf('src="js/images.js"');
    const scriptAt = html.indexOf('src="js/script.js"');
    assert.ok(imagesAt > 0, 'index.html must load js/images.js');
    assert.ok(scriptAt > imagesAt, 'js/images.js must load before js/script.js');
    assert.ok(sw.includes("'/js/images.js'"), 'sw.js must precache the module');
  });
});

describe('mask canvas wiring', () => {
  it('paints with pointer events and supports erasing', () => {
    has(imagesJs, /pointerdown/, 'pointerdown');
    has(imagesJs, /pointermove/, 'pointermove');
    has(imagesJs, /globalCompositeOperation = erase \? 'destination-out' : 'source-over'/, 'eraser');
    has(imagesJs, /getBoundingClientRect\(\)/, 'coordinate mapping');
  });

  it('exports a black-and-white PNG mask', () => {
    has(imagesJs, /context\.fillStyle = '#000000'/, 'mask background');
    has(imagesJs, /toDataURL\('image\/png'\)/, 'mask encoding');
    has(imagesJs, /function maskHasPaint\(\)/, 'empty-mask detection');
  });

  it('requires a mask for exactly the operations that need one', () => {
    has(imagesJs, /MASK_OPERATIONS = \{ inpaint: true, outpaint: true, object_removal: true \}/, 'mask ops');
    has(imagesJs, /if \(MASK_OPERATIONS\[op\]\)/, 'mask requirement');
    has(scriptJs, /runVisionAnalysis\(raw, visionImages, imagesApi\)/, 'vision routing');
  });
});

describe('client and server agree on the API', () => {
  it('every image endpoint the client calls is mounted', () => {
    const paths = new Set([...imagesJs.matchAll(/'\/images\/([a-z-]+)/g)].map((match) => match[1]));
    assert.ok(paths.size >= 6, `expected several endpoints, found ${[...paths].join(', ')}`);

    for (const name of paths) {
      // The library routes are served under /images/library/:id...
      const routePath = name === 'library' ? '/library' : `/${name}`;
      assert.ok(
        routes.includes(`'${routePath}`),
        `src/routes/images.ts has no route for ${routePath}`,
      );
    }
  });

  it('is mounted on the Express app and on the Vercel catch-all', () => {
    has(appTs, /app\.use\('\/api\/images', imagesRouter\)/, 'Express mount');
    has(appTs, /app\.use\('\/api\/images', express\.json\(\{ limit: '12mb' \}\)\)/, 'body ceiling');
    has(vercelCatchAll, /'\/api\/images'/, 'ENGINE_PREFIXES');
  });

  it('sends the fields the routes validate', () => {
    has(imagesJs, /aspectRatio: optionValue\('imageAspect'/, 'aspectRatio');
    has(imagesJs, /resolution: optionValue\('imageResolution'/, 'resolution');
    has(imagesJs, /style: optionValue\('imageStyle'/, 'style');
    has(imagesJs, /enhance: !!/, 'enhance flag');
    has(imagesJs, /body\.mask_data_url = mask/, 'mask field');
    has(imagesJs, /operation: 'store'/, 'client-transformed bytes are stored');
  });

  it('only displays inline image data or a same-origin library file', () => {
    has(imagesJs, /function safeImageSource\(/, 'safe source helper');
    has(imagesJs, /indexOf\('data:image\/'\) === 0/, 'data URLs only');
    has(imagesJs, /\^\\\/api\\\/images\\\/library/, 'library URLs only');

    // Nothing user-supplied is written as markup.
    assert.doesNotMatch(imagesJs, /innerHTML\s*=/, 'the module must not assign innerHTML');
    has(imagesJs, /textContent = image\.prompt/, 'prompts are inserted as text');
  });
});

describe('accessibility and styling', () => {
  it('gives the new inputs an accessible name', () => {
    for (const id of ['imagePrompt', 'imageAspect', 'imageResolution', 'imageCount', 'imageStyle', 'imageProvider', 'imageEditPrompt']) {
      const tag = new RegExp(`<[^>]*id="${id}"[^>]*>`).exec(html)?.[0] ?? '';
      assert.ok(tag !== '', `missing ${id}`);
      const labelled = new RegExp(`for="${id}"`).test(html) || /aria-label=/.test(tag) || /placeholder=/.test(tag);
      assert.ok(labelled, `${id} needs a label, placeholder or aria-label`);
    }

    has(html, /class="im-modal" role="dialog" aria-modal="true" aria-labelledby="imageStudioTitle"/, 'studio is a dialog');
    has(html, /id="imageTabGenerate"[^>]*role="tab"/, 'tabs are announced');
  });

  it('styles the cards, mask editor and region overlays', () => {
    has(css, /\.im-card-result/, 'result cards');
    has(css, /\.im-inline-controls/, 'inline card');
    has(css, /#imageMaskCanvas\s*\{[\s\S]{0,200}touch-action: none/, 'canvas pointer handling');
    has(css, /\.im-vision-box/, 'region overlay');
    has(css, /\.im-library-row/, 'library row');
  });

  it('escapes nothing itself but never builds HTML from data', () => {
    // The chat engine owns the message markup; images.js builds nodes.
    has(scriptJs, /className = 'im-inline'/, 'inline card host');
    has(scriptJs, /imagesApi\.renderCard\(results, payload/, 'inline results');
    has(scriptJs, /imagesApi\.renderVision\(/, 'vision answer');
  });
});

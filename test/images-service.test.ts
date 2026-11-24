import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { uniqueDbPath } from './helpers.ts';

/**
 * Slice 2.3 at the service layer.
 *
 * Covers the parts that must be true regardless of HTTP: the capability split
 * between generation and vision, the PNG codec and deterministic transforms, the
 * blob-key and data-URL validation, version lineage, and cross-account
 * ownership. Network access is never used — the demo renderer produces real PNG
 * bytes, so storage, cropping and versioning all run for real.
 */
process.env.DATABASE_PATH = uniqueDbPath();
process.env.AI_PROVIDER = 'mock';

type ImagesModule = typeof import('../src/services/images/library.ts');
type StoreModule = typeof import('../src/services/images/store.ts');
type TransformModule = typeof import('../src/services/images/transform.ts');
type PngModule = typeof import('../src/services/images/png.ts');
type TypesModule = typeof import('../src/services/images/types.ts');
type CapabilitiesModule = typeof import('../src/services/images/capabilities.ts');
type VisionModule = typeof import('../src/services/images/vision.ts');
type PromptModule = typeof import('../src/services/images/prompt.ts');
type CatalogModule = typeof import('../src/providers/catalog.ts');
type UsersModule = typeof import('../src/db/users.ts');
type RepoModule = typeof import('../src/db/repositories/images.ts');

let images: ImagesModule;
let store: StoreModule;
let transform: TransformModule;
let png: PngModule;
let types: TypesModule;
let capabilities: CapabilitiesModule;
let vision: VisionModule;
let prompt: PromptModule;
let catalog: CatalogModule;
let users: UsersModule;
let repo: RepoModule;

let aliceId: string;
let bobId: string;

before(async () => {
  images = await import('../src/services/images/library.ts');
  store = await import('../src/services/images/store.ts');
  transform = await import('../src/services/images/transform.ts');
  png = await import('../src/services/images/png.ts');
  types = await import('../src/services/images/types.ts');
  capabilities = await import('../src/services/images/capabilities.ts');
  vision = await import('../src/services/images/vision.ts');
  prompt = await import('../src/services/images/prompt.ts');
  catalog = await import('../src/providers/catalog.ts');
  users = await import('../src/db/users.ts');
  repo = await import('../src/db/repositories/images.ts');

  aliceId = users.createUser({ email: 'alice@images.test', name: 'Alice', passwordHash: 'x' }).id;
  bobId = users.createUser({ email: 'bob@images.test', name: 'Bob', passwordHash: 'x' }).id;
});

after(() => {
  // Nothing to tear down: the database and image blobs live in a temp directory.
});

/** A small opaque image with four distinct quadrants. */
function sampleImage(size = 8): { width: number; height: number; data: Uint8Array } {
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const index = (y * size + x) * 4;
      const left = x < size / 2;
      const top = y < size / 2;
      data[index] = left ? 255 : 0;
      data[index + 1] = top ? 255 : 0;
      data[index + 2] = left === top ? 0 : 255;
      data[index + 3] = 255;
    }
  }
  return { width: size, height: size, data };
}

function samplePng(size = 8): Uint8Array {
  return png.encodePng(sampleImage(size));
}

describe('PNG codec', () => {
  it('round-trips RGBA pixels exactly', () => {
    const source = sampleImage(8);
    const decoded = png.decodePng(png.encodePng(source));

    assert.equal(decoded.width, 8);
    assert.equal(decoded.height, 8);
    assert.deepEqual(Array.from(decoded.data), Array.from(source.data));
  });

  it('refuses bytes that are not a PNG', () => {
    assert.throws(() => png.decodePng(new Uint8Array([1, 2, 3, 4])), /not a PNG/);
  });

  it('refuses a truncated PNG instead of returning garbage', () => {
    const bytes = samplePng(8).slice(0, 40);
    assert.throws(() => png.decodePng(bytes), /PNG/);
  });
});

describe('deterministic transforms', () => {
  it('crops without resampling', () => {
    const bytes = samplePng(8);
    const cropped = transform.transformImage(bytes, {
      crop: { x: 4, y: 0, width: 4, height: 8 },
    });

    assert.equal(cropped.width, 4);
    assert.equal(cropped.height, 8);
    assert.equal(cropped.format, 'png');

    const pixels = png.decodePng(cropped.bytes);
    // The right half of the sample is red/blue, never green.
    for (let i = 0; i < pixels.data.length; i += 4) {
      assert.equal(pixels.data[i], 0, 'cropped right half must not contain the left half’s red');
    }
  });

  it('clamps an out-of-range crop onto the source', () => {
    const cropped = transform.transformImage(samplePng(8), {
      crop: { x: 6, y: 6, width: 100, height: 100 },
    });
    assert.equal(cropped.width, 2);
    assert.equal(cropped.height, 2);
  });

  it('resizes to the requested dimensions', () => {
    const resized = transform.transformImage(samplePng(8), { resize: { width: 16, height: 4 } });
    assert.equal(resized.width, 16);
    assert.equal(resized.height, 4);
    assert.equal(png.decodePng(resized.bytes).height, 4);
  });

  it('refuses a resize with no dimensions', () => {
    assert.throws(
      () => transform.transformImage(samplePng(8), { resize: { width: 0, height: 0 } }),
      /positive integer/,
    );
  });

  it('names the browser path when asked to encode JPEG or WebP', () => {
    for (const format of ['jpeg', 'webp'] as const) {
      try {
        transform.transformImage(samplePng(8), { format });
        assert.fail('expected a codec error');
      } catch (error) {
        assert.ok(error instanceof types.ImageError);
        assert.equal(error.code, 'codec_unavailable');
        assert.equal(error.status, 415);
        assert.deepEqual(error.details?.['server_formats'], ['png']);
      }
    }
  });

  it('reads dimensions of PNG, JPEG and WebP by magic bytes', () => {
    const jpeg = Uint8Array.from([
      0xff, 0xd8, // SOI
      0xff, 0xc0, 0x00, 0x11, 0x08, 0x00, 0x10, 0x00, 0x20, 0x03, // SOF0: 32x16
      0x01, 0x22, 0x00, 0x02, 0x11, 0x01, 0x03, 0x11, 0x01,
    ]);
    const jpegInfo = transform.sniffImage(jpeg);
    assert.equal(jpegInfo?.format, 'jpeg');
    assert.equal(jpegInfo?.width, 32);
    assert.equal(jpegInfo?.height, 16);

    const webp = new Uint8Array(30);
    webp.set(Buffer.from('RIFF'), 0);
    webp.set(Buffer.from('WEBP'), 8);
    webp.set(Buffer.from('VP8X'), 12);
    // canvas width-1 = 99, height-1 = 49, little endian 24-bit
    webp.set([99, 0, 0], 24);
    webp.set([49, 0, 0], 27);

    const webpInfo = transform.sniffImage(webp);
    assert.equal(webpInfo?.format, 'webp');
    assert.equal(webpInfo?.width, 100);
    assert.equal(webpInfo?.height, 50);

    assert.equal(transform.sniffImage(samplePng(4))?.format, 'png');
    assert.equal(transform.sniffImage(new Uint8Array([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12])), null);
  });
});

describe('data URLs and blob keys', () => {
  it('accepts a well-formed PNG data URL and reports its size', () => {
    const dataUrl = store.toDataUrl(samplePng(4), 'image/png');
    const parsed = store.parseImageDataUrl(dataUrl);

    assert.equal(parsed.mimeType, 'image/png');
    assert.equal(parsed.format, 'png');
    assert.equal(parsed.width, 4);
    assert.equal(parsed.height, 4);
  });

  it('refuses a non-image, mislabelled or oversized payload', () => {
    const html = `data:text/html;base64,${Buffer.from('<script>alert(1)</script>').toString('base64')}`;
    assert.throws(() => store.parseImageDataUrl(html), /Only PNG, JPG, JPEG and WEBP/);

    // PNG bytes declared as image/jpeg must not be accepted with the wrong label.
    const mislabelled = `data:image/jpeg;base64,${Buffer.from(samplePng(4)).toString('base64')}`;
    assert.throws(() => store.parseImageDataUrl(mislabelled), /claims to be/);

    assert.throws(() => store.parseImageDataUrl('not a data url'), /base64 data URL/);
    assert.throws(() => store.parseImageDataUrl(`data:image/png;base64,@@@`), /valid base64/);
  });

  it('enforces the decoded byte ceiling', () => {
    const dataUrl = store.toDataUrl(samplePng(8), 'image/png');
    assert.throws(() => store.parseImageDataUrl(dataUrl, { maxBytes: 16 }), /at most/);
  });

  it('refuses keys it did not mint, including traversal attempts', () => {
    for (const key of ['../secrets.png', '/etc/passwd', 'abc.png', '1'.repeat(36) + '.exe', '']) {
      assert.equal(store.isSafeImageKey(key), false, `${key} must be refused`);
      assert.throws(() => store.resolveImageKey(key), /Refusing/);
    }

    const key = store.keyFor('11111111-2222-3333-4444-555555555555', 'png');
    assert.equal(key, '11111111-2222-3333-4444-555555555555.png');
    assert.match(store.resolveImageKey(key), /images[\\/]11111111/);
  });

  it('writes, reads and deletes a blob', () => {
    const key = store.keyFor('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', 'png');
    store.saveImageBlob('aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee', samplePng(4), 'png');

    const read = store.readImageBlob(key);
    assert.ok(read);
    assert.equal(transform.sniffImage(read)?.width, 4);

    store.deleteImageBlob(key);
    assert.equal(store.readImageBlob(key), null);
  });
});

describe('capability registry', () => {
  const model = (overrides: Partial<Record<string, unknown>>) => ({
    id: 'model-1',
    credential_source: 'user_byok',
    provider_slug: 'openai',
    model_identifier: 'gpt-image-2',
    display_name: 'Image model',
    description: null,
    context_window: 1000,
    max_output_tokens: 100,
    is_platform_free: false,
    is_default: false,
    modes: [],
    supports_streaming: true,
    supports_vision: false,
    supports_image_gen: false,
    supports_web_search: false,
    supports_audio: false,
    supports_files: false,
    supports_tools: false,
    supports_json_mode: false,
    supported_params: [],
    min_plan_tier: 'free',
    key_hint: null,
    user_provider_key_id: null,
    key_enabled: true,
    ...overrides,
  });

  it('keeps generation and vision strictly separate', () => {
    const report = capabilities.imageCapabilityReport([
      model({ id: 'gen', display_name: 'Painter', supports_image_gen: true, supports_vision: false }),
      model({ id: 'see', display_name: 'Reader', supports_image_gen: false, supports_vision: true }),
    ] as never);

    assert.deepEqual(report.image_generation.models.map((entry) => entry.id), ['gen']);
    assert.deepEqual(report.vision.models.map((entry) => entry.id), ['see']);
    assert.equal(report.image_generation.available, true);
    assert.equal(report.vision.available, true);
  });

  it('reports nothing available when no model advertises either skill', () => {
    const report = capabilities.imageCapabilityReport([
      model({ id: 'text-only' }),
    ] as never);

    assert.equal(report.image_generation.available, false);
    assert.equal(report.vision.available, false);
    assert.match(report.image_generation.reason ?? '', /image generation/i);
    assert.match(report.vision.reason ?? '', /vision/i);
    // Local transforms never need a key, so they stay available.
    assert.equal(report.local_editing.available, true);
  });

  it('never offers a model whose key was disabled', () => {
    const report = capabilities.imageCapabilityReport([
      model({ id: 'disabled', supports_image_gen: true, key_enabled: false }),
    ] as never);

    assert.equal(report.image_generation.available, false);
  });

  it('refuses a catalogue model that does not advertise image generation', () => {
    const platform = catalog.listCatalogModels(undefined)[0];
    assert.ok(platform, 'the platform catalogue is seeded');

    try {
      capabilities.assertImageGenerationModel(platform.id, aliceId);
      assert.fail('expected generation to be refused');
    } catch (error) {
      assert.ok(error instanceof types.ImageError);
      assert.equal(error.code, 'image_generation_unsupported');
      assert.equal(error.status, 400);
    }
  });

  it('ignores a plain model string it cannot check', () => {
    assert.doesNotThrow(() => capabilities.assertImageGenerationModel('gpt-image-2', aliceId));
    assert.doesNotThrow(() => capabilities.assertImageGenerationModel(undefined, aliceId));
  });
});

describe('prompt handling', () => {
  it('adds the style, framing and quality vocabulary', () => {
    const enhanced = prompt.heuristicEnhance('a lighthouse', 'cinematic', '16:9');
    assert.match(enhanced, /lighthouse/);
    assert.match(enhanced, /cinematic still/);
    assert.match(enhanced, /wide cinematic composition/);
  });

  it('composes the prompt the provider actually receives', () => {
    const composed = prompt.composePrompt('a lighthouse', 'watercolor', '9:16');
    assert.match(composed, /watercolour/);
    assert.match(composed, /tall vertical composition/);
  });

  it('gives each edit operation its own instruction', () => {
    assert.match(prompt.operationInstruction('inpaint', 'a red door'), /only the masked region/i);
    assert.match(prompt.operationInstruction('background_removal', ''), /transparent background/i);
    assert.match(prompt.operationInstruction('object_replace', 'a chair'), /chair/);
    assert.match(prompt.operationInstruction('upscale', ''), /Upscale/);
    assert.match(prompt.operationInstruction('style', 'oil painting'), /oil painting/);
  });
});

describe('vision helpers', () => {
  it('builds a mode-specific instruction', () => {
    const ocr = vision.visionPrompt('ocr', 'what does it say?', 1);
    assert.match(ocr, /Transcribe every piece of visible text/);
    assert.match(ocr, /what does it say\?/);

    const compare = vision.visionPrompt('compare', '', 2);
    assert.match(compare, /Compare the attached images/);
    assert.match(compare, /2 images/);

    const chart = vision.visionPrompt('chart', '', 1);
    assert.match(chart, /chart type/);
  });

  it('parses region markers into percentages and clamps them', () => {
    const regions = vision.parseRegions(
      'The cup is here.\n[region x=10% y=20% w=30% h=40% title="cup"]\n' +
        'And the edge.\n[region x=90% y=90% w=50% h=50%]',
    );

    assert.equal(regions.length, 2);
    assert.deepEqual(regions[0], { x: 10, y: 20, width: 30, height: 40, title: 'cup' });
    assert.equal(regions[1]?.width, 10);
    assert.equal(regions[1]?.height, 10);
    assert.equal(regions[1]?.title, 'Region');
  });

  it('removes markers from the prose answer', () => {
    const answer = 'The cup is here.\n[region x=1% y=2% w=3% h=4% title="cup"]\nIt is white.';
    const cleaned = vision.withoutRegionMarkers(answer);
    assert.doesNotMatch(cleaned, /\[region/);
    assert.match(cleaned, /It is white\./);
  });

  it('refuses a catalogue model without vision', () => {
    const platform = catalog.listCatalogModels(undefined)[0];
    assert.ok(platform);
    try {
      vision.assertVisionModel(platform.id, aliceId);
      assert.fail('expected vision to be refused');
    } catch (error) {
      assert.ok(error instanceof types.ImageError);
      assert.equal(error.code, 'vision_unsupported');
    }
  });
});

describe('generation, versions and ownership', () => {
  let rootId = '';

  it('generates and stores an image for a signed-in account', async () => {
    const outcome = await images.generateImages({
      ownerId: aliceId,
      userId: aliceId,
      body: { prompt: 'a lighthouse at dusk', aspectRatio: '1:1', resolution: 'standard', count: 1 },
    });

    assert.equal(outcome.images.length, 1);
    assert.equal(outcome.demo, true, 'the mock provider renders a placeholder');
    assert.equal(outcome.saved, true);

    const image = outcome.images[0];
    assert.ok(image);
    assert.equal(image.format, 'png');
    assert.equal(image.saved, true);
    assert.equal(image.url, `/api/images/library/${image.id}/file`);
    assert.equal(image.width, 768);
    assert.equal(image.height, 768);
    rootId = image.id;
  });

  it('returns a data URL but does not store anything for a guest', async () => {
    const outcome = await images.generateImages({
      ownerId: 'guest-owner',
      body: { prompt: 'a guest image', resolution: 'standard', count: 1 },
    });

    const image = outcome.images[0];
    assert.ok(image);
    assert.equal(outcome.saved, false);
    assert.equal(image.saved, false);
    assert.equal(image.url, null);
    assert.match(image.data_url ?? '', /^data:image\/png;base64,/);
    assert.equal(repo.getOwnedImage(image.id, aliceId), undefined);
  });

  it('records a crop as a new version linked to its parent', async () => {
    const outcome = await images.editImage({
      userId: aliceId,
      body: {
        image_id: rootId,
        operation: 'crop',
        crop: { x: 100, y: 100, width: 200, height: 200 },
      },
    });

    assert.equal(outcome.operation, 'crop');
    assert.equal(outcome.parent_image_id, rootId);
    assert.equal(outcome.image.width, 200);
    assert.equal(outcome.image.height, 200);
    assert.equal(outcome.image.parent_image_id, rootId);
    assert.equal(outcome.image.aspect_ratio, '1:1');

    const versions = images.imageVersions({ userId: aliceId, id: rootId });
    assert.deepEqual(versions.map((entry) => entry.id), [rootId, outcome.image.id]);
  });

  it('makes variations from an existing image and keeps the lineage', async () => {
    const outcome = await images.createVariations({
      userId: aliceId,
      imageId: rootId,
      body: { count: 1, resolution: 'standard' },
    });

    const image = outcome.images[0];
    assert.ok(image);
    assert.equal(image.parent_image_id, rootId);

    // Lineage is the chain, not the whole library: the variation hangs off the
    // root, and its sibling (the crop) is deliberately not part of its history.
    const versions = images.imageVersions({ userId: aliceId, id: image.id });
    assert.deepEqual(versions.map((entry) => entry.id), [rootId, image.id]);
  });

  it('rejects a maskless inpainting request', async () => {
    await assert.rejects(
      images.editImage({
        userId: aliceId,
        body: { image_id: rootId, operation: 'inpaint', prompt: 'a door' },
      }),
      /needs a mask/,
    );
  });

  it('stores client-transformed bytes verbatim (the WebP path)', async () => {
    // A client that converted to WebP in its canvas posts the bytes back; the
    // server keeps exactly those bytes and records the real format.
    const webp = Uint8Array.from([
      ...Buffer.from('RIFF'), 0x24, 0, 0, 0, ...Buffer.from('WEBP'),
      ...Buffer.from('VP8X'), 0x0a, 0, 0, 0, 0, 0, 0, 0,
      99, 0, 0, 49, 0, 0,
    ]);
    const dataUrl = `data:image/webp;base64,${Buffer.from(webp).toString('base64')}`;

    const outcome = await images.editImage({
      userId: aliceId,
      body: { image_data_url: dataUrl, operation: 'store' },
    });

    assert.equal(outcome.image.format, 'webp');
    assert.equal(outcome.image.width, 100);
    assert.equal(outcome.image.height, 50);
  });

  it('hides another account’s image everywhere', () => {
    assert.equal(repo.getOwnedImage(rootId, bobId), undefined);
    assert.throws(() => images.readLibraryImage({ userId: bobId, id: rootId }), /Image not found/);
    assert.throws(() => images.imageVersions({ userId: bobId, id: rootId }), /Image not found/);
    assert.throws(() => images.deleteLibraryImage({ userId: bobId, id: rootId }), /Image not found/);
    assert.throws(() => images.imageDetail({ userId: undefined, id: rootId }), /Sign in/);
  });

  it('searches the library by prompt', () => {
    const found = images.listLibrary({ userId: aliceId, query: 'lighthouse' });
    assert.ok(found.images.length >= 1);
    assert.ok(found.images.every((image) => /lighthouse/i.test(image.prompt)));

    assert.equal(images.listLibrary({ userId: aliceId, query: 'no-such-prompt-anywhere' }).images.length, 0);
  });

  it('deletes an image and its blob, for its owner only', async () => {
    const created = await images.generateImages({
      ownerId: aliceId,
      userId: aliceId,
      body: { prompt: 'delete me', resolution: 'standard' },
    });
    const image = created.images[0];
    assert.ok(image);

    const row = repo.getOwnedImage(image.id, aliceId);
    assert.ok(row);
    assert.ok(store.readImageBlob(row.storage_key));

    images.deleteLibraryImage({ userId: aliceId, id: image.id });

    assert.equal(repo.getOwnedImage(image.id, aliceId), undefined);
    assert.equal(store.readImageBlob(row.storage_key), null);
  });

  it('reports a missing key rather than spending another credential', async () => {
    // A signed-in user with no stored key on a real (non-mock) provider has no
    // credential, and the resolver says so instead of borrowing a chat key.
    assert.throws(
      () =>
        images.resolveImageCredential({
          userId: bobId,
          provider: 'anthropic',
        }),
      (error: unknown) =>
        error instanceof types.ImageError && error.code === 'provider_unsupported',
    );
  });
});

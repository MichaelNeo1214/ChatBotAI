import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { jar, uniqueDbPath, type CookieJar, type TestServer } from './helpers.ts';

/**
 * Slice 2.3 over HTTP: generation, variations, edits with a mask, local
 * transforms, vision, the library, and the ownership boundary.
 *
 * The suite runs on the mock provider, so generation goes through the
 * deterministic demo renderer and produces real PNG bytes. That exercises the
 * whole production path — storage, the file endpoint, version history — without
 * a network call or a vendor key.
 */
process.env.DATABASE_PATH = uniqueDbPath();
process.env.AI_PROVIDER = 'mock';

let server: TestServer;
let alice: CookieJar;
let bob: CookieJar;
let samplePng = '';
let aliceImageId = '';

async function signUp(target: CookieJar, email: string): Promise<void> {
  const response = await target.post('/api/auth/signup', {
    email,
    password: 'correct horse battery',
    name: 'Tester',
  });
  assert.ok(response.status === 201 || response.status === 200, `signup failed: ${response.status}`);
}

interface ImageBody {
  id: string;
  prompt: string;
  format: string;
  width: number;
  height: number;
  aspect_ratio: string;
  style: string | null;
  parent_image_id: string | null;
  url: string | null;
  data_url?: string;
  saved: boolean;
}

before(async () => {
  const { createTestServer } = await import('./helpers.ts');
  server = await createTestServer();

  const { encodePng } = await import('../src/services/images/png.ts');
  const size = 8;
  const data = new Uint8Array(size * size * 4);
  for (let i = 0; i < data.length; i += 4) {
    data[i] = 40;
    data[i + 1] = 120;
    data[i + 2] = 220;
    data[i + 3] = 255;
  }
  samplePng = `data:image/png;base64,${Buffer.from(encodePng({ width: size, height: size, data })).toString('base64')}`;

  alice = jar({ baseUrl: server.baseUrl, name: 'alice' });
  bob = jar({ baseUrl: server.baseUrl, name: 'bob' });
  await signUp(alice, 'alice@images-routes.test');
  await signUp(bob, 'bob@images-routes.test');
});

after(async () => {
  await server?.close();
});

describe('capabilities endpoint', () => {
  it('reports generation and vision as separate capabilities', async () => {
    const response = await alice.get('/api/images/capabilities');
    assert.equal(response.status, 200);

    const body = (await response.json()) as {
      capabilities: {
        image_generation: { available: boolean; models: unknown[] };
        vision: { available: boolean; models: unknown[] };
        local_editing: { available: boolean; formats: string[] };
      };
      providers: { slug: string; supports_generation: boolean; supports_inpainting: boolean }[];
      options: { max_batch: number; aspect_ratios: string[] };
    };

    // The seeded platform model advertises neither image capability, so both
    // are honestly unavailable — but local transforms always work.
    assert.equal(typeof body.capabilities.image_generation.available, 'boolean');
    assert.equal(typeof body.capabilities.vision.available, 'boolean');
    assert.equal(body.capabilities.local_editing.available, true);
    assert.deepEqual(body.capabilities.local_editing.formats, ['png', 'jpg', 'webp']);

    const openai = body.providers.find((provider) => provider.slug === 'openai');
    assert.ok(openai);
    assert.equal(openai.supports_generation, true);
    assert.equal(openai.supports_inpainting, true);

    const anthropic = body.providers.find((provider) => provider.slug === 'anthropic');
    assert.ok(anthropic);
    assert.equal(anthropic.supports_generation, false, 'a vision provider is not an image provider');

    assert.deepEqual(body.options.aspect_ratios, ['1:1', '16:9', '9:16', '4:3', '3:4']);
    assert.equal(body.options.max_batch, 4);
  });
});

describe('generation', () => {
  it('generates, stores and serves the image', async () => {
    const response = await alice.post('/api/images/generate', {
      prompt: 'a lighthouse in fog',
      aspectRatio: '1:1',
      resolution: 'standard',
      count: 1,
      style: 'cinematic',
    });

    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      images: ImageBody[];
      provider: string;
      demo: boolean;
      saved: boolean;
      warnings: string[];
    };

    assert.equal(body.images.length, 1);
    assert.equal(body.saved, true);
    assert.equal(body.demo, true);
    assert.equal(body.provider, 'demo');
    assert.deepEqual(body.warnings, []);

    const image = body.images[0];
    assert.ok(image);
    assert.equal(image.saved, true);
    assert.match(image.url ?? '', /^\/api\/images\/library\/.+\/file$/);
    assert.equal(image.format, 'png');
    assert.equal(image.aspect_ratio, '1:1');
    assert.ok(image.width > 0 && image.height > 0);
    aliceImageId = image.id;

    const file = await alice.get(`/api/images/library/${image.id}/file`);
    assert.equal(file.status, 200);
    assert.equal(file.headers.get('content-type'), 'image/png');
    assert.match(file.headers.get('cache-control') ?? '', /private/);
    const bytes = new Uint8Array(await file.arrayBuffer());
    assert.ok(bytes.length > 100, 'the stored image should have real bytes');
    // PNG signature.
    assert.deepEqual(Array.from(bytes.subarray(0, 4)), [0x89, 0x50, 0x4e, 0x47]);
  });

  it('applies the requested batch count and style', async () => {
    const response = await alice.post('/api/images/generate', {
      prompt: 'three paper cranes',
      count: 2,
      resolution: 'standard',
      style: 'watercolor',
    });
    assert.equal(response.status, 200);

    const body = (await response.json()) as { images: ImageBody[]; prompt: string };
    assert.equal(body.images.length, 2);
    assert.match(body.prompt, /watercolour/);
    assert.equal(body.images[0]?.style, 'watercolor');
  });

  it('rejects an out-of-range batch, a bad ratio and an empty prompt', async () => {
    const tooMany = await alice.post('/api/images/generate', { prompt: 'x', count: 9 });
    assert.equal(tooMany.status, 400);
    assert.equal(((await tooMany.json()) as { error: { code: string } }).error.code, 'invalid_request');

    const ratio = await alice.post('/api/images/generate', { prompt: 'x', aspectRatio: '7:3' });
    assert.equal(ratio.status, 400);

    const empty = await alice.post('/api/images/generate', { prompt: '   ' });
    assert.equal(empty.status, 400);
    assert.equal(((await empty.json()) as { error: { code: string } }).error.code, 'prompt_required');
  });

  it('returns an unsaved data URL to a guest', async () => {
    const guest = jar({ baseUrl: server.baseUrl, name: 'guest' });
    const response = await guest.post('/api/images/generate', {
      prompt: 'a guest picture',
      resolution: 'standard',
    });

    assert.equal(response.status, 200);
    const body = (await response.json()) as { images: ImageBody[]; saved: boolean };
    assert.equal(body.saved, false);
    assert.equal(body.images[0]?.saved, false);
    assert.equal(body.images[0]?.url, null);
    assert.match(body.images[0]?.data_url ?? '', /^data:image\/png;base64,/);

    // Nothing was stored for anyone.
    assert.equal((await guest.get('/api/images/library')).status, 401);
  });

  it('enhances a prompt without generating', async () => {
    const response = await alice.post('/api/images/enhance-prompt', {
      prompt: 'a fox',
      style: 'illustration',
      aspectRatio: '16:9',
    });
    assert.equal(response.status, 200);

    const body = (await response.json()) as { prompt: string; enhanced: boolean; source: string };
    assert.match(body.prompt, /fox/);
    assert.match(body.prompt, /editorial illustration/);
    assert.equal(body.enhanced, true);
    assert.ok(body.source === 'heuristic' || body.source === 'model');
  });
});

describe('variations and edits', () => {
  it('creates a variation linked to its parent', async () => {
    const response = await alice.post('/api/images/variations', {
      image_id: aliceImageId,
      count: 1,
      resolution: 'standard',
    });
    assert.equal(response.status, 200);

    const body = (await response.json()) as { images: ImageBody[] };
    assert.equal(body.images[0]?.parent_image_id, aliceImageId);
  });

  it('crops through the edit endpoint and links the version', async () => {
    const response = await alice.post('/api/images/edit', {
      image_id: aliceImageId,
      operation: 'crop',
      crop: { x: 10, y: 10, width: 100, height: 120 },
    });
    assert.equal(response.status, 200);

    const body = (await response.json()) as {
      image: ImageBody;
      operation: string;
      parent_image_id: string | null;
    };
    assert.equal(body.operation, 'crop');
    assert.equal(body.image.width, 100);
    assert.equal(body.image.height, 120);
    assert.equal(body.parent_image_id, aliceImageId);

    const versions = await alice.get(`/api/images/library/${aliceImageId}/versions`);
    assert.equal(versions.status, 200);
    const versionBody = (await versions.json()) as { versions: ImageBody[] };
    assert.equal(versionBody.versions[0]?.id, aliceImageId);
    assert.ok(versionBody.versions.length >= 2);
  });

  it('requires a mask for inpainting', async () => {
    const response = await alice.post('/api/images/edit', {
      image_id: aliceImageId,
      operation: 'inpaint',
      prompt: 'a window',
    });

    assert.equal(response.status, 400);
    assert.equal(((await response.json()) as { error: { code: string } }).error.code, 'mask_required');
  });

  it('accepts a mask and honours the requested operation', async () => {
    const response = await alice.post('/api/images/edit', {
      image_id: aliceImageId,
      operation: 'inpaint',
      prompt: 'a round window',
      mask_data_url: samplePng,
    });

    assert.equal(response.status, 200);
    const body = (await response.json()) as { operation: string; image: ImageBody; warnings: string[] };
    assert.equal(body.operation, 'inpaint');
    assert.equal(body.image.format, 'png');
    assert.ok(body.warnings.length >= 1, 'offline mode says the edit was rendered locally');
  });

  it('stores client-transformed bytes as a new version', async () => {
    const response = await alice.post('/api/images/edit', {
      image_data_url: samplePng,
      operation: 'store',
      prompt: 'canvas conversion',
    });
    assert.equal(response.status, 200);

    const body = (await response.json()) as { image: ImageBody };
    assert.equal(body.image.width, 8);
    assert.equal(body.image.height, 8);
    assert.equal(body.image.format, 'png');
  });

  it('rejects an unknown operation and a missing source', async () => {
    const unknown = await alice.post('/api/images/edit', {
      image_data_url: samplePng,
      operation: 'teleport',
    });
    assert.equal(unknown.status, 400);

    const missing = await alice.post('/api/images/edit', { operation: 'crop' });
    assert.equal(missing.status, 400);
    assert.equal(((await missing.json()) as { error: { code: string } }).error.code, 'image_required');
  });
});

describe('local transform endpoint', () => {
  it('crops and resizes without a key', async () => {
    const response = await alice.post('/api/images/transform', {
      image_data_url: samplePng,
      crop: { x: 2, y: 2, width: 4, height: 4 },
      resize: { width: 16, height: 16 },
    });

    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      image: { data_url: string; format: string; width: number; height: number };
      source: { format: string; width: number; height: number };
    };

    assert.equal(body.image.format, 'png');
    assert.equal(body.image.width, 16);
    assert.equal(body.image.height, 16);
    assert.match(body.image.data_url, /^data:image\/png;base64,/);
    assert.equal(body.source.width, 8);
  });

  it('names the browser path when asked for WebP', async () => {
    const response = await alice.post('/api/images/transform', {
      image_data_url: samplePng,
      format: 'webp',
    });

    assert.equal(response.status, 415);
    const body = (await response.json()) as { error: { code: string; message: string } };
    assert.equal(body.error.code, 'codec_unavailable');
    assert.match(body.error.message, /browser canvas/);
  });

  it('rejects a non-image payload', async () => {
    const response = await alice.post('/api/images/transform', {
      image_data_url: `data:text/plain;base64,${Buffer.from('hello').toString('base64')}`,
    });
    assert.equal(response.status, 400);
  });
});

describe('vision', () => {
  it('answers about the attached images with a mode', async () => {
    const response = await alice.post('/api/images/vision', {
      images: [samplePng],
      mode: 'ocr',
      question: 'What does the sign say?',
    });

    assert.equal(response.status, 200);
    const body = (await response.json()) as {
      answer: string;
      regions: unknown[];
      mode: string;
      image_count: number;
    };

    assert.equal(body.mode, 'ocr');
    assert.equal(body.image_count, 1);
    assert.ok(body.answer.length > 0);
    assert.deepEqual(body.regions, []);
    assert.equal(response.headers.get('cache-control'), 'private, no-store');
  });

  it('accepts several images for comparison', async () => {
    const response = await bob.post('/api/images/vision', {
      images: [samplePng, samplePng],
      mode: 'compare',
    });

    assert.equal(response.status, 200);
    assert.equal(((await response.json()) as { image_count: number }).image_count, 2);
  });

  it('rejects a missing image and an unknown mode', async () => {
    const empty = await alice.post('/api/images/vision', { mode: 'ocr' });
    assert.equal(empty.status, 400);

    const badMode = await alice.post('/api/images/vision', {
      images: [samplePng],
      mode: 'vibes',
    });
    assert.equal(badMode.status, 400);
  });
});

describe('library', () => {
  it('lists, searches and describes stored images', async () => {
    const list = await alice.get('/api/images/library');
    assert.equal(list.status, 200);
    const body = (await list.json()) as { images: ImageBody[]; total: number };
    assert.ok(body.images.length >= 3);
    assert.ok(body.images.some((image) => image.id === aliceImageId));
    assert.doesNotMatch(JSON.stringify(body), /storage_key/);

    const search = await alice.get('/api/images/library?q=lighthouse');
    const found = (await search.json()) as { images: ImageBody[] };
    assert.ok(found.images.length >= 1);
    assert.ok(found.images.every((image) => /lighthouse/i.test(image.prompt)));

    const detail = await alice.get(`/api/images/library/${aliceImageId}`);
    assert.equal(detail.status, 200);
    const detailBody = (await detail.json()) as {
      image: ImageBody;
      data_url: string;
      versions: ImageBody[];
    };
    assert.match(detailBody.data_url, /^data:image\/png;base64,/);
    assert.ok(detailBody.versions.length >= 1);
  });

  it('serves history newest first', async () => {
    const response = await alice.get('/api/images/history');
    assert.equal(response.status, 200);
    assert.ok(((await response.json()) as { history: ImageBody[] }).history.length >= 1);
  });

  it('requires a session for every library route', async () => {
    const anonymous = jar({ baseUrl: server.baseUrl, name: 'anonymous' });
    for (const path of [
      '/api/images/library',
      '/api/images/history',
      `/api/images/library/${aliceImageId}`,
      `/api/images/library/${aliceImageId}/file`,
      `/api/images/library/${aliceImageId}/versions`,
    ]) {
      assert.equal((await anonymous.get(path)).status, 401, `${path} must require a session`);
    }

    assert.equal(
      (await anonymous.post('/api/images/variations', { image_id: aliceImageId })).status,
      401,
    );
  });

  it('hides another account’s images', async () => {
    const list = (await (await bob.get('/api/images/library')).json()) as { images: unknown[] };
    assert.deepEqual(list.images, []);

    assert.equal((await bob.get(`/api/images/library/${aliceImageId}/file`)).status, 404);
    assert.equal((await bob.get(`/api/images/library/${aliceImageId}`)).status, 404);
    assert.equal((await bob.delete(`/api/images/library/${aliceImageId}`)).status, 404);
    assert.equal(
      (await bob.post('/api/images/variations', { image_id: aliceImageId })).status,
      404,
    );
    assert.equal(
      (await bob.post('/api/images/edit', { image_id: aliceImageId, operation: 'enhance' })).status,
      404,
    );

    // Still there for its owner.
    assert.equal((await alice.get(`/api/images/library/${aliceImageId}/file`)).status, 200);
  });

  it('deletes an image and its file', async () => {
    const created = await alice.post('/api/images/generate', {
      prompt: 'temporary sketch',
      resolution: 'standard',
    });
    const createdBody = (await created.json()) as { images: ImageBody[] };
    const image = createdBody.images[0];
    assert.ok(image);

    assert.equal((await alice.delete(`/api/images/library/${image.id}`)).status, 204);
    assert.equal((await alice.get(`/api/images/library/${image.id}/file`)).status, 404);
    assert.equal((await alice.delete(`/api/images/library/${image.id}`)).status, 404);
  });
});

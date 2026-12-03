import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, it } from 'node:test';

/**
 * Routing the way Vercel resolves it.
 *
 * Vercel picks a function by FILE PATH. In a plain `@vercel/node` project a
 * `[...path].ts` catch-all matches only one segment, so nested paths need an
 * explicit rewrite whose destination is that file.
 *
 * This file used to assert that `api/auth/me.ts`, `login.ts`, `signup.ts` and
 * friends existed. They were a second, Supabase-backed auth implementation
 * that never shared the Express session store, which is why login state broke
 * on Vercel. Those files are gone now and every auth path belongs to the one
 * engine, so what matters is that the routing still reaches it.
 */
const root = process.cwd();
const read = (rel: string): string => readFileSync(path.join(root, rel), 'utf8');

interface VercelConfig {
  rewrites?: Array<{ source: string; destination: string }>;
  functions?: Record<string, unknown>;
}

const vercel = JSON.parse(read('vercel.json')) as VercelConfig;
const apiSource = read('api/[...path].ts');

describe('api/auth — one implementation on every host', () => {
  it('keeps no standalone auth function files', () => {
    const entries = readdirSync(path.join(root, 'api'));
    assert.equal(entries.includes('auth'), false, 'api/auth must not exist');
    // The four dedicated, non-engine functions stay.
    for (const file of ['chat.ts', 'image.ts', 'health.ts', 'title.ts', '[...path].ts']) {
      assert.ok(entries.includes(file), `api/${file} must still exist`);
    }
  });

  it('rewrites every nested auth path to the engine', () => {
    const rewrite = (vercel.rewrites ?? []).find(
      (entry) => entry.source === '/api/auth/:path*',
    );
    assert.ok(rewrite, 'missing the /api/auth/:path* rewrite');
    assert.equal(rewrite?.destination, '/api/[...path]');
  });

  it('no longer registers a separate auth function', () => {
    for (const name of Object.keys(vercel.functions ?? {})) {
      assert.doesNotMatch(name, /^api\/auth\//, `${name} must not be a function entry`);
    }
  });

  it('treats every auth subpath as an engine path', async () => {
    const { isEnginePath } = await import('../api/[...path].ts');
    for (const pathname of [
      '/api/auth',
      '/api/auth/me',
      '/api/auth/login',
      '/api/auth/signup',
      '/api/auth/logout',
      '/api/auth/logout-all',
      '/api/auth/account',
      '/api/auth/google',
      '/api/auth/firebase-config',
      '/api/auth/password-reset/request',
      '/api/auth/password-reset/confirm',
      '/api/auth/mfa/setup',
    ]) {
      assert.equal(isEnginePath(pathname), true, `${pathname} must reach the engine`);
    }
    assert.match(apiSource, /'\/api\/auth'/);
  });

  it('does not shadow the dedicated function files', () => {
    const rewrites = vercel.rewrites ?? [];
    for (const pathname of ['/api/chat', '/api/image', '/api/health', '/api/title']) {
      const matched = rewrites.filter((entry) => {
        const pattern = new RegExp(
          `^${entry.source
            .replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
            .replace(/\\:path\\*/g, '.*')
            .replace(/\\:id/g, '[^/]+')}$`,
        );
        return pattern.test(pathname);
      });
      assert.deepEqual(matched, [], `${pathname} must keep its own function file`);
    }
  });
});

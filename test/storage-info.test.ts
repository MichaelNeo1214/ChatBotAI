import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { classifyStoragePath, requireDurable } from '../src/services/storage-info.ts';
import { resolveDatabasePath, ROOT_DIR } from '../src/config.ts';

/**
 * The engine's durability classification.
 *
 * This is the guard between "the tree engine works" and "the tree engine works
 * until the instance is recycled and every conversation is gone".
 */

describe('storage classification', () => {
  it('marks a database inside the temp directory as not durable', () => {
    const info = classifyStoragePath(path.join(os.tmpdir(), 'chatbotai.db'));

    assert.equal(info.durable, false);
    assert.match(info.reason, /temporary/i);
    assert.match(info.remedy ?? '', /DATABASE_PATH/);
  });

  it('marks a path anywhere else as durable', () => {
    // Built from the volume root, so the assertion holds wherever the project
    // itself happens to live (a repository checked out under /tmp would
    // otherwise make a relative path look temporary).
    const volumeRoot = path.parse(process.cwd()).root;
    const info = classifyStoragePath(path.join(volumeRoot, 'srv', 'chatbotai', 'data', 'chatbot.db'));

    assert.equal(info.durable, true);
    assert.equal(info.remedy, null);
    assert.equal(info.strict, false);
  });

  it('treats the temp directory itself as not durable', () => {
    assert.equal(classifyStoragePath(os.tmpdir()).durable, false);
  });

  // The Vercel deployment answered 503 on every engine route: the default
  // ./data/chatbot.db sits in a read-only project directory, and the fallback
  // was applied at request time, after config had already frozen the path.
  it('moves the database out of a read-only project on a serverless host', () => {
    assert.equal(resolveDatabasePath('', true), '/tmp/chatbotai.db');
    assert.equal(resolveDatabasePath('./data/chatbot.db', true), '/tmp/chatbotai.db');
    // An operator-chosen path outside the project (a mounted volume) is kept.
    assert.equal(resolveDatabasePath('/var/lib/chatbotai/chatbot.db', true), '/var/lib/chatbotai/chatbot.db');
  });

  it('keeps the project-relative database for a local server', () => {
    assert.equal(resolveDatabasePath('./data/chatbot.db', false), path.join(ROOT_DIR, 'data', 'chatbot.db'));
    assert.equal(resolveDatabasePath('/tmp/explicit.db', false), '/tmp/explicit.db');
  });

  it('accepts the documented `true` for ENGINE_REQUIRE_DURABLE_STORAGE', () => {
    const previous = process.env['ENGINE_REQUIRE_DURABLE_STORAGE'];
    try {
      process.env['ENGINE_REQUIRE_DURABLE_STORAGE'] = 'true';
      assert.equal(requireDurable(), true);
      process.env['ENGINE_REQUIRE_DURABLE_STORAGE'] = 'off';
      assert.equal(requireDurable(), false);
    } finally {
      if (previous === undefined) delete process.env['ENGINE_REQUIRE_DURABLE_STORAGE'];
      else process.env['ENGINE_REQUIRE_DURABLE_STORAGE'] = previous;
    }
  });

  it('honours ENGINE_REQUIRE_DURABLE_STORAGE', () => {
    const previous = process.env['ENGINE_REQUIRE_DURABLE_STORAGE'];
    try {
      process.env['ENGINE_REQUIRE_DURABLE_STORAGE'] = '1';
      assert.equal(requireDurable(), true);
      assert.equal(classifyStoragePath(path.join(os.tmpdir(), 'x.db')).strict, true);

      delete process.env['ENGINE_REQUIRE_DURABLE_STORAGE'];
      assert.equal(requireDurable(), false);
    } finally {
      if (previous === undefined) delete process.env['ENGINE_REQUIRE_DURABLE_STORAGE'];
      else process.env['ENGINE_REQUIRE_DURABLE_STORAGE'] = previous;
    }
  });
});

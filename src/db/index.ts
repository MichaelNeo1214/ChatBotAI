import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../config.ts';

const HERE = path.dirname(fileURLToPath(import.meta.url));

/**
 * The SQLite handle, opened on first use rather than at import time.
 *
 * This used to run `mkdirSync` + `new DatabaseSync()` as a module side effect,
 * which made merely *importing* this file touch the filesystem. That matters
 * because the Vercel functions in api/ import from src/ for the provider layer,
 * and their filesystem is read-only: one stray import reaching this module
 * would fail the whole function with a SQLite open error at import time, with
 * nothing in the stack trace pointing at the real cause.
 *
 * Deferring the open means the module is safe to import anywhere, and only
 * genuinely local (Express) usage ever touches disk. test/no-serverless-db.test.ts
 * asserts the api/ import graph still does not reach this file.
 */
let handle: DatabaseSync | undefined;

/**
 * Column that only exists on the post-30-entity shape of a table.
 *
 * A database file written before that rewrite keeps its old definition, and
 * `CREATE TABLE IF NOT EXISTS` will not touch it — so every query naming a new
 * column would fail at runtime. These are the columns used to notice that.
 */
const SHAPE_MARKERS = {
  users: 'role',
  conversations: 'model_id',
  messages: 'status',
} as const;

type MigratableTable = keyof typeof SHAPE_MARKERS;

function tableExists(database: DatabaseSync, table: string): boolean {
  return (
    database
      .prepare(`SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ?`)
      .get(table) !== undefined
  );
}

function columnNames(database: DatabaseSync, table: MigratableTable): Set<string> {
  // Table names come from SHAPE_MARKERS only, never from request data, so
  // interpolating one here is not an injection surface.
  const rows = database.prepare(`PRAGMA table_info(${table})`).all();
  return new Set(rows.map((row) => String(row['name'])));
}

/** Tables in `database` that still have their pre-rewrite definition. */
function detectLegacyTables(database: DatabaseSync): MigratableTable[] {
  return (Object.keys(SHAPE_MARKERS) as MigratableTable[]).filter(
    (table) => tableExists(database, table) && !columnNames(database, table).has(SHAPE_MARKERS[table]),
  );
}

/**
 * Rebuilds legacy tables into the current shape, preserving every row.
 *
 * The old tables are renamed aside *before* schema.sql runs (with
 * `legacy_alter_table` on, so SQLite does not rewrite other tables' foreign
 * keys to point at the staging names), then schema.sql creates the current
 * definition under the original name, and the rows are copied across. Copy
 * order matters: users before conversations before messages, because each
 * references the one before it.
 */
function finishLegacyMigration(database: DatabaseSync, legacy: MigratableTable[]): void {
  if (legacy.length === 0) return;
  const rebuilt = new Set(legacy);

  try {
    database.exec('BEGIN');

    if (rebuilt.has('users')) {
      database.exec(`
        INSERT INTO users (id, email, email_key, name, password_hash, created_at, updated_at)
        SELECT id, email, email_key, name, password_hash, created_at, created_at
        FROM users_legacy
      `);
    }

    if (rebuilt.has('conversations')) {
      // A pre-rewrite owner is either an account id or a browser's anonymous
      // id; the query classifies it rather than guessing.
      database.exec(`
        INSERT INTO conversations
          (id, user_id, anonymous_id, title, model_id, created_at, updated_at)
        SELECT c.id,
               (SELECT u.id FROM users u WHERE u.id = c.owner_id),
               CASE WHEN EXISTS (SELECT 1 FROM users u WHERE u.id = c.owner_id)
                    THEN NULL ELSE c.owner_id END,
               c.title,
               c.model,
               c.created_at,
               c.updated_at
        FROM conversations_legacy c
      `);
    }

    if (rebuilt.has('messages')) {
      // Orphan rows cannot satisfy the new foreign key, and a conversation that
      // was already gone is not recoverable anyway.
      database.exec(`
        INSERT INTO messages (id, conversation_id, role, content, status, created_at)
        SELECT m.id, m.conversation_id, m.role, m.content, 'completed', m.created_at
        FROM messages_legacy m
        WHERE EXISTS (SELECT 1 FROM conversations c WHERE c.id = m.conversation_id)
      `);
    }

    for (const table of legacy) database.exec(`DROP TABLE ${table}_legacy`);
    database.exec('COMMIT');
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  } finally {
    database.exec('PRAGMA legacy_alter_table = OFF');
    database.exec('PRAGMA foreign_keys = ON');
  }
}

function open(): DatabaseSync {
  if (handle !== undefined) return handle;

  mkdirSync(path.dirname(config.databasePath), { recursive: true });
  const database = new DatabaseSync(config.databasePath);

  const legacy = detectLegacyTables(database);
  if (legacy.length > 0) {
    database.exec('PRAGMA foreign_keys = OFF');
    database.exec('PRAGMA legacy_alter_table = ON');
    for (const table of legacy) database.exec(`ALTER TABLE ${table} RENAME TO ${table}_legacy`);
  }

  // Schema is idempotent, so running it on every open is the migration story
  // until the project needs versioned migrations.
  database.exec(readFileSync(path.join(HERE, 'schema.sql'), 'utf8'));

  finishLegacyMigration(database, legacy);

  handle = database;
  return handle;
}

/** The live database handle. Throws if the path cannot be opened. */
export function getDb(): DatabaseSync {
  return open();
}

/** Closes the handle if it was ever opened. Safe to call when it was not. */
export function closeDb(): void {
  if (handle === undefined) return;
  try {
    handle.close();
  } finally {
    handle = undefined;
  }
}

/**
 * Drop-in lazy stand-in for the handle itself.
 *
 * Kept so the existing `db.prepare(...)` call sites in conversations.ts and
 * users.ts keep working unchanged; methods are bound to the real handle so
 * `this` is correct inside node:sqlite.
 */
export const db: DatabaseSync = new Proxy({} as DatabaseSync, {
  get(_target, property) {
    const real = open() as unknown as Record<string | symbol, unknown>;
    const value = real[property];
    return typeof value === 'function' ? value.bind(real) : value;
  },
  has(_target, property) {
    return property in (open() as unknown as object);
  },
});

export interface ConversationRow {
  id: string;
  /**
   * Resolved owner: the account id when signed in, the browser's anonymous id
   * otherwise. Selected with COALESCE(user_id, anonymous_id) so callers do not
   * need to know which column carries it.
   */
  owner_id: string;
  title: string;
  /** The `model_id` column, surfaced as `model` for the existing client contract. */
  model: string;
  created_at: string;
  updated_at: string;
}

export interface MessageRow {
  id: string;
  conversation_id: string;
  role: 'user' | 'assistant' | 'system';
  content: string;
  created_at: string;
}

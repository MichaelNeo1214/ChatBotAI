import { DatabaseSync } from 'node:sqlite';
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from '../config.ts';
import { registerSnapshotSource, schedulePersist } from './durable.ts';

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

/**
 * Columns added after the first release of a table.
 *
 * `CREATE TABLE IF NOT EXISTS` leaves an existing table alone, so a database
 * written by an earlier build never gains these. SQLite's ADD COLUMN is cheap
 * and only fills the default on read, so adding each missing one on open is
 * the migration — and it keeps the file readable by older code, which simply
 * ignores columns it does not select.
 */
const ADDED_COLUMNS: ReadonlyArray<{ table: string; column: string; ddl: string }> = [
  { table: 'conversations', column: 'memory_enabled', ddl: 'INTEGER NOT NULL DEFAULT 1' },
  { table: 'user_settings', column: 'preferred_language', ddl: "TEXT NOT NULL DEFAULT 'en'" },
  { table: 'user_settings', column: 'response_length', ddl: "TEXT NOT NULL DEFAULT 'balanced'" },
  { table: 'user_settings', column: 'response_style', ddl: "TEXT NOT NULL DEFAULT 'balanced'" },
  { table: 'user_settings', column: 'tone', ddl: "TEXT NOT NULL DEFAULT 'neutral'" },
  { table: 'user_settings', column: 'coding_language', ddl: "TEXT NOT NULL DEFAULT 'auto'" },
  { table: 'user_settings', column: 'formatting', ddl: "TEXT NOT NULL DEFAULT 'markdown'" },
  { table: 'user_settings', column: 'custom_instructions', ddl: 'TEXT' },
  { table: 'user_settings', column: 'profile_display_name', ddl: 'TEXT' },
  { table: 'user_settings', column: 'profile_occupation', ddl: 'TEXT' },
  { table: 'user_settings', column: 'profile_location', ddl: 'TEXT' },
  { table: 'user_settings', column: 'profile_about', ddl: 'TEXT' },
  // Section 7 scheduled tasks: archetype, monitoring source and execution state.
  { table: 'scheduled_tasks', column: 'task_kind', ddl: "TEXT NOT NULL DEFAULT 'reminder'" },
  { table: 'scheduled_tasks', column: 'source_url', ddl: 'TEXT' },
  { table: 'scheduled_tasks', column: 'custom_interval_minutes', ddl: 'INTEGER' },
  { table: 'scheduled_tasks', column: 'last_output', ddl: 'TEXT' },
  { table: 'scheduled_tasks', column: 'last_error', ddl: 'TEXT' },
  { table: 'task_executions', column: 'scheduled_for', ddl: 'TEXT' },
  // Sections 10, 15 and 16: project folders, favourites and richer shares.
  { table: 'projects', column: 'folder_id', ddl: 'TEXT' },
  // Section 15.2 sort options: a project's last-modified order.
  { table: 'projects', column: 'updated_at', ddl: "TEXT NOT NULL DEFAULT ''" },
  { table: 'conversations', column: 'folder_id', ddl: 'TEXT' },
  { table: 'conversations', column: 'is_favorite', ddl: 'INTEGER NOT NULL DEFAULT 0' },
  { table: 'conversation_shares', column: 'message_ids', ddl: "TEXT NOT NULL DEFAULT '[]'" },
  { table: 'conversation_shares', column: 'share_type', ddl: "TEXT NOT NULL DEFAULT 'conversation'" },
  { table: 'conversation_shares', column: 'target_id', ddl: 'TEXT' },
  { table: 'conversation_shares', column: 'title', ddl: 'TEXT' },
  { table: 'conversation_shares', column: 'view_count', ddl: 'INTEGER NOT NULL DEFAULT 0' },
  { table: 'conversation_shares', column: 'last_viewed_at', ddl: 'TEXT' },
  { table: 'uploaded_files', column: 'tags', ddl: "TEXT NOT NULL DEFAULT '[]'" },
  // Section 9: seeded archetype templates are flagged so the library can tell
  // them apart from assistants the account actually authored.
  { table: 'assistants', column: 'is_builtin', ddl: 'INTEGER NOT NULL DEFAULT 0' },
  // Section 21: structured feedback reports extend the original like/dislike row.
  { table: 'feedback', column: 'score', ddl: 'INTEGER' },
  { table: 'feedback', column: 'report_category', ddl: 'TEXT' },
  { table: 'feedback', column: 'reason', ddl: 'TEXT' },
  { table: 'feedback', column: 'model_identifier', ddl: 'TEXT' },
  { table: 'feedback', column: 'page_url', ddl: 'TEXT' },
  { table: 'feedback', column: 'status', ddl: "TEXT NOT NULL DEFAULT 'open'" },
  // Section 20.2: cancellation keeps access until the paid period ends.
  { table: 'subscriptions', column: 'cancel_at_period_end', ddl: 'INTEGER NOT NULL DEFAULT 0' },
  { table: 'subscriptions', column: 'trial_ends_at', ddl: 'TEXT' },
  // Sections 22.2 and 25: provider health counters and model fallback chains.
  { table: 'api_providers', column: 'total_requests', ddl: 'INTEGER NOT NULL DEFAULT 0' },
  { table: 'api_providers', column: 'error_count', ddl: 'INTEGER NOT NULL DEFAULT 0' },
  { table: 'api_providers', column: 'last_error', ddl: 'TEXT' },
  { table: 'api_providers', column: 'last_test_at', ddl: 'TEXT' },
  { table: 'ai_models', column: 'fallback_model_ids', ddl: "TEXT NOT NULL DEFAULT '[]'" },
  // Section 23.1: optional TOTP MFA flag beside the stored secret.
  { table: 'users', column: 'totp_enabled', ddl: 'INTEGER NOT NULL DEFAULT 0' },
  // Google Sign-In: Firebase subject, how the account was created, and the
  // avatar the provider returned. Existing rows keep 'email' as the provider.
  { table: 'users', column: 'google_uid', ddl: 'TEXT' },
  { table: 'users', column: 'auth_provider', ddl: "TEXT NOT NULL DEFAULT 'email'" },
  { table: 'users', column: 'avatar_url', ddl: 'TEXT' },
];

function hasColumn(database: DatabaseSync, table: string, column: string): boolean {
  const rows = database.prepare(`PRAGMA table_info(${table})`).all();
  return rows.some((row) => String(row['name']) === column);
}

function ensureAddedColumns(database: DatabaseSync): void {
  for (const { table, column, ddl } of ADDED_COLUMNS) {
    if (!tableExists(database, table)) continue;
    if (hasColumn(database, table, column)) continue;
    // Table and column names are compile-time constants from ADDED_COLUMNS.
    database.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${ddl}`);
  }
}

/**
 * `conversation_shares.conversation_id` started out NOT NULL, which made
 * project, document and image shares impossible — they have no conversation.
 * SQLite cannot relax a NOT NULL in place, so the table is rebuilt once,
 * keeping every row and the unique token index. The rebuild is a no-op on a
 * database that is already nullable.
 */
function relaxShareConversation(database: DatabaseSync): void {
  const columns = database.prepare('PRAGMA table_info(conversation_shares)').all() as Array<
    Record<string, unknown>
  >;
  const column = columns.find((entry) => entry['name'] === 'conversation_id');
  if (column === undefined || Number(column['notnull'] ?? 0) === 0) return;

  database.exec('PRAGMA foreign_keys = OFF');
  try {
    database.exec(`
      BEGIN;
      CREATE TABLE conversation_shares_rebuilt (
        id                TEXT PRIMARY KEY,
        conversation_id   TEXT REFERENCES conversations(id) ON DELETE CASCADE,
        message_id        TEXT REFERENCES messages(id) ON DELETE SET NULL,
        message_ids       TEXT NOT NULL DEFAULT '[]',
        share_type        TEXT NOT NULL DEFAULT 'conversation',
        target_id         TEXT,
        title             TEXT,
        share_token       TEXT NOT NULL UNIQUE,
        visibility        TEXT NOT NULL DEFAULT 'public' CHECK (visibility IN ('public', 'password_protected')),
        password_hash     TEXT,
        redact_pii        INTEGER NOT NULL DEFAULT 1,
        expires_at        TEXT,
        revoked_at        TEXT,
        view_count        INTEGER NOT NULL DEFAULT 0,
        last_viewed_at    TEXT,
        created_at        TEXT NOT NULL DEFAULT (strftime('%Y-%m-%d %H:%M:%f', 'now'))
      );
      INSERT INTO conversation_shares_rebuilt
        (id, conversation_id, message_id, message_ids, share_type, target_id, title,
         share_token, visibility, password_hash, redact_pii, expires_at, revoked_at,
         view_count, last_viewed_at, created_at)
      SELECT id, conversation_id, message_id, message_ids, share_type, target_id, title,
             share_token, visibility, password_hash, redact_pii, expires_at, revoked_at,
             view_count, last_viewed_at, created_at
      FROM conversation_shares;
      DROP TABLE conversation_shares;
      ALTER TABLE conversation_shares_rebuilt RENAME TO conversation_shares;
      COMMIT;
    `);
  } catch (error) {
    database.exec('ROLLBACK');
    throw error;
  } finally {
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
  ensureAddedColumns(database);
  // Must run after ensureAddedColumns: on a pre-Google database the column is
  // added there, and an index cannot be created on a column that does not yet
  // exist. The WHERE clause keeps email-only accounts (google_uid NULL) from
  // colliding, since several rows legitimately have no subject.
  database.exec(
    'CREATE UNIQUE INDEX IF NOT EXISTS idx_users_google_uid ON users(google_uid) WHERE google_uid IS NOT NULL',
  );
  relaxShareConversation(database);

  handle = database;
  // Lets the durable mirror take a consistent copy with VACUUM INTO. The
  // source is a getter rather than a value so closeDb()/reopen is reflected.
  registerSnapshotSource(() => handle);
  return handle;
}

/**
 * Marks a mutating statement as a reason to upload the snapshot.
 *
 * Every repository writes through `db.prepare(...).run(...)` or `db.exec(...)`,
 * so intercepting those two entry points covers the write path without
 * touching forty call sites. Reads are left alone: they cannot change the file.
 */
function afterWrite<T>(result: T): T {
  schedulePersist();
  return result;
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

    // A statement handles writes itself, so its `run` is wrapped rather than
    // the prepare call: preparing a SELECT must not schedule an upload.
    if (property === 'prepare') {
      return (sql: string) => {
        const statement = (
          real['prepare'] as (query: string) => { run: (...args: unknown[]) => unknown }
        ).call(real, sql);
        const originalRun = statement.run.bind(statement);
        statement.run = (...args: unknown[]) => afterWrite(originalRun(...args));
        return statement;
      };
    }

    if (property === 'exec') {
      return (sql: string) => {
        const result = (real['exec'] as (query: string) => unknown).call(real, sql);
        schedulePersist();
        return result;
      };
    }

    const value = real[property];
    return typeof value === 'function' ? value.bind(real) : value;
  },
  has(_target, property) {
    return property in (open() as unknown as object);
  },
});

export interface ConversationRow {
  id: string;
  /** 1 for a Temporary Chat, which is isolated from Memory unless opted in. */
  is_temporary?: number;
  /** 0 when this thread's Memory switch is off. */
  memory_enabled?: number;
  /**
   * Resolved owner: the account id when signed in, the browser's anonymous id
   * otherwise. Selected with COALESCE(user_id, anonymous_id) so callers do not
   * need to know which column carries it.
   */
  owner_id: string;
  /** Project the conversation belongs to, when it was moved there. */
  project_id?: string | null;
  /** Custom assistant governing this conversation (Section 9.1), when any. */
  assistant_id?: string | null;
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

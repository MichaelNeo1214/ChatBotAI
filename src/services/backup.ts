/**
 * SQLite backup policy (Section 23.2).
 *
 * `VACUUM INTO` writes a consistent copy without stopping the server: it takes
 * a read transaction and produces a compact database file. Backups live beside
 * the database (or in BACKUP_DIR) and the oldest are pruned after every run so
 * the retention count is enforced by construction, not by a separate cron.
 */

import { existsSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { config } from '../config.ts';
import { db } from '../db/index.ts';

export interface BackupEntry {
  filename: string;
  path: string;
  size_bytes: number;
  created_at: string;
}

const PREFIX = 'chatbotai-';
const SUFFIX = '.db';

export function backupDirectory(): string {
  const configured = (process.env['BACKUP_DIR'] ?? '').trim();
  if (configured !== '') return path.isAbsolute(configured) ? configured : path.join(config.databasePath, '..', configured);
  return path.join(path.dirname(config.databasePath), 'backups');
}

export function backupRetentionCount(): number {
  const raw = Number.parseInt(process.env['BACKUP_RETENTION_COUNT'] ?? '7', 10);
  return Number.isFinite(raw) && raw > 0 ? Math.min(raw, 100) : 7;
}

/** Stored backup files, newest first. */
export function listBackups(): BackupEntry[] {
  const directory = backupDirectory();
  if (!existsSync(directory)) return [];
  return readdirSync(directory)
    .filter((name) => name.startsWith(PREFIX) && name.endsWith(SUFFIX))
    .map((name) => {
      const file = path.join(directory, name);
      const stats = statSync(file);
      return {
        filename: name,
        path: file,
        size_bytes: stats.size,
        created_at: new Date(stats.mtimeMs).toISOString(),
      };
    })
    .sort((left, right) => right.created_at.localeCompare(left.created_at));
}

/** Deletes everything past `keep`, newest kept. Returns the removed entries. */
export function pruneBackups(keep = backupRetentionCount()): BackupEntry[] {
  const removed = listBackups().slice(Math.max(keep, 1));
  for (const entry of removed) {
    try {
      unlinkSync(entry.path);
    } catch {
      // A file that cannot be removed is reported by the next listing; the
      // backup itself already succeeded.
    }
  }
  return removed;
}

/**
 * Creates one timestamped backup and prunes older ones.
 *
 * The filename is generated here and contains only digits, dashes and the file
 * suffix, so interpolating it into `VACUUM INTO` is not an injection surface.
 */
export function createBackup(input: { label?: string } = {}): BackupEntry {
  const directory = backupDirectory();
  mkdirSync(directory, { recursive: true });

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const label = (input.label ?? '').replace(/[^a-z0-9-]+/gi, '').slice(0, 24);
  const filename = `${PREFIX}${stamp}${label === '' ? '' : `-${label}`}${SUFFIX}`;
  const target = path.join(directory, filename);
  if (existsSync(target)) unlinkSync(target);

  // node:sqlite accepts a bound expression for VACUUM INTO; the literal
  // fallback keeps the operation working on older SQLite builds.
  try {
    db.prepare('VACUUM INTO ?').run(target);
  } catch {
    db.exec(`VACUUM INTO '${target.replace(/'/g, "''")}'`);
  }

  const stats = statSync(target);
  pruneBackups();

  return {
    filename,
    path: target,
    size_bytes: stats.size,
    created_at: new Date(stats.mtimeMs).toISOString(),
  };
}

export interface RetentionPolicy {
  generated_at: string;
  temporary_chat_hours: number;
  backups: { directory: string; retention_count: number; schedule: string };
  policies: Array<{ data: string; retention: string; notes: string }>;
  encryption: Array<{ data: string; mechanism: string }>;
}

/** The transparent policy rendered on the privacy page and served by the API. */
export function retentionPolicy(): RetentionPolicy {
  return {
    generated_at: new Date().toISOString(),
    temporary_chat_hours: config.temporaryChatRetentionHours,
    backups: {
      directory: backupDirectory(),
      retention_count: backupRetentionCount(),
      schedule: 'on demand and before maintenance windows',
    },
    policies: [
      {
        data: 'Temporary Chat transcripts and their attachments',
        retention: `${config.temporaryChatRetentionHours} hours after the last activity`,
        notes: 'Excluded from history search, memory and personalization unless opted in.',
      },
      {
        data: 'Regular conversations and messages',
        retention: 'Until the account deletes them or deletes the account',
        notes: 'Deletion cascades to messages, attachments and shares.',
      },
      {
        data: 'Account and security audit logs',
        retention: '180 days',
        notes: 'Includes sign-in, MFA, admin and safety events; never contains message text.',
      },
      {
        data: 'Application and error logs',
        retention: 'Bounded ring of 2,000 rows',
        notes: 'Scrubbed of API keys and passwords before writing.',
      },
      {
        data: 'Database backups',
        retention: `${backupRetentionCount()} most recent backups`,
        notes: 'Created with VACUUM INTO; older files are pruned automatically.',
      },
      {
        data: 'Email outbox',
        retention: '30 days',
        notes: 'Delivery record with status, attempts and last error.',
      },
      {
        data: 'Deleted accounts',
        retention: 'Immediate cascade; backups roll off with the backup policy',
        notes: 'A backup taken before deletion can still contain the rows until it is pruned.',
      },
    ],
    encryption: [
      { data: 'User provider keys (BYOK)', mechanism: 'AES-256-GCM at rest, decrypted only for a turn' },
      { data: 'User integration credentials', mechanism: 'AES-256-GCM at rest' },
      { data: 'Developer API keys', mechanism: 'SHA-256 hash only; plaintext shown once at creation' },
      { data: 'Passwords', mechanism: 'scrypt hash with per-password salt' },
      { data: 'Transport', mechanism: 'HTTPS with HSTS when served over TLS' },
    ],
  };
}

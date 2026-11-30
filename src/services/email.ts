/**
 * Transactional email transport (Sections 23.1 and 23.4).
 *
 * Two transports share one persistent outbox:
 *
 *   smtp  SMTP_HOST is configured; the message is handed to that relay.
 *   dev   No relay is configured. The message is stored with status `logged`
 *         and remains readable through the admin outbox so a developer can
 *         copy a verification link instead of silently losing it.
 *
 * The outbox is the delivery record as well: attempts, last error and status
 * are persisted so retries are observable rather than fire-and-forget.
 */

import { randomUUID } from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import { config } from '../config.ts';
import { db } from '../db/index.ts';
import { logApplication } from './application-log.ts';

export interface OutboxRow {
  id: string;
  user_id: string | null;
  to_email: string;
  subject: string;
  body: string;
  category: string;
  status: 'queued' | 'sent' | 'failed' | 'logged';
  attempts: number;
  max_attempts: number;
  last_error: string | null;
  transport: string;
  sent_at: string | null;
  next_attempt_at: string | null;
  created_at: string;
  updated_at: string;
}

export interface SendEmailInput {
  to: string;
  subject: string;
  body: string;
  category?: string;
  userId?: string;
}

export interface SendEmailResult {
  id: string;
  status: OutboxRow['status'];
  transport: 'smtp' | 'dev';
  error?: string;
}

const SMTP_TIMEOUT_MS = 10_000;

function env(name: string): string {
  return (process.env[name] ?? '').trim();
}

/** The configured relay, or null when mail must use the dev transport. */
export function smtpSettings():
  | { host: string; port: number; secure: boolean; user: string; pass: string; from: string }
  | null {
  const host = env('SMTP_HOST');
  if (host === '') return null;
  const port = Number.parseInt(env('SMTP_PORT') || '465', 10);
  const secure = env('SMTP_SECURE') === '' ? port === 465 : env('SMTP_SECURE') !== 'false';
  return {
    host,
    port: Number.isFinite(port) ? port : 465,
    secure,
    user: env('SMTP_USER'),
    pass: env('SMTP_PASS'),
    from: env('SMTP_FROM') || 'no-reply@chatbotai.local',
  };
}

/**
 * Minimal SMTP dialogue: EHLO, optional AUTH LOGIN, MAIL FROM, RCPT TO, DATA.
 *
 * Deliberately small — a full MIME client is not needed for plain-text
 * notifications and would be another dependency to audit.
 */
async function sendOverSmtp(
  settings: NonNullable<ReturnType<typeof smtpSettings>>,
  message: { to: string; subject: string; body: string },
): Promise<void> {
  const socket: net.Socket = settings.secure
    ? tls.connect({ host: settings.host, port: settings.port, servername: settings.host })
    : net.connect({ host: settings.host, port: settings.port });

  socket.setTimeout(SMTP_TIMEOUT_MS);

  let buffer = '';
  const waiters: Array<{ test: RegExp; resolve: (reply: string) => void; reject: (error: Error) => void }> = [];

  const flush = (): void => {
    while (waiters.length > 0) {
      const waiter = waiters[0]!;
      const lines = buffer.split(/\r?\n/);
      const finalIndex = lines.findIndex((line) => /^\d{3} /.test(line));
      if (finalIndex === -1) return;
      const reply = lines.slice(0, finalIndex + 1).join('\n');
      buffer = lines.slice(finalIndex + 1).join('\n');
      waiters.shift();
      if (!waiter.test.test(reply)) {
        waiter.reject(new Error(`Unexpected SMTP reply: ${reply.split('\n')[0] ?? ''}`));
      } else {
        waiter.resolve(reply);
      }
    }
  };

  const onData = (chunk: Buffer): void => {
    buffer += chunk.toString('utf8');
    flush();
  };
  socket.on('data', onData);

  const closed = new Promise<never>((_resolve, reject) => {
    socket.on('error', (error) => reject(error));
    socket.on('timeout', () => reject(new Error('SMTP connection timed out')));
    socket.on('close', () => reject(new Error('SMTP connection closed')));
  });
  closed.catch(() => undefined);

  const expect = (test: RegExp): Promise<string> =>
    new Promise<string>((resolve, reject) => {
      waiters.push({ test, resolve, reject });
      flush();
    });

  const command = async (line: string, test: RegExp): Promise<string> => {
    socket.write(`${line}\r\n`);
    return expect(test);
  };

  try {
    await expect(/^220/);
    await command('EHLO chatbotai.local', /^250/);

    if (settings.user !== '' || settings.pass !== '') {
      const auth = await command('AUTH LOGIN', /^334/);
      void auth;
      await command(Buffer.from(settings.user).toString('base64'), /^334/);
      await command(Buffer.from(settings.pass).toString('base64'), /^235/);
    }

    await command(`MAIL FROM:<${settings.from}>`, /^250/);
    await command(`RCPT TO:<${message.to}>`, /^25[01]/);
    await command('DATA', /^354/);

    const headers = [
      `From: ${settings.from}`,
      `To: ${message.to}`,
      `Subject: ${message.subject.replace(/[\r\n]+/g, ' ')}`,
      'MIME-Version: 1.0',
      'Content-Type: text/plain; charset=utf-8',
      '',
    ].join('\r\n');
    const body = message.body.replace(/\r?\n/g, '\r\n').replace(/^\./gm, '..');
    socket.write(`${headers}\r\n${body}\r\n.\r\n`);
    await expect(/^250/);
    socket.write('QUIT\r\n');
  } finally {
    socket.removeListener('data', onData);
    socket.destroy();
  }
}

function row(id: string): OutboxRow | undefined {
  return db.prepare('SELECT * FROM email_outbox WHERE id = ?').get(id) as unknown as OutboxRow | undefined;
}

function mark(
  id: string,
  status: OutboxRow['status'],
  attempts: number,
  error: string | null,
  transport: string,
): void {
  db.prepare(
    `UPDATE email_outbox
     SET status = ?, attempts = ?, last_error = ?, transport = ?,
         sent_at = CASE WHEN ? = 'sent' THEN strftime('%Y-%m-%d %H:%M:%f', 'now') ELSE sent_at END,
         next_attempt_at = CASE WHEN ? = 'failed' AND attempts < max_attempts
           THEN strftime('%Y-%m-%d %H:%M:%f', 'now', '+5 minutes') ELSE NULL END,
         updated_at = strftime('%Y-%m-%d %H:%M:%f', 'now')
     WHERE id = ?`,
  ).run(status, attempts, error, transport, status, status, id);
}

/**
 * Queues one message and attempts delivery immediately.
 *
 * Never throws into a request path: a mail failure must not fail a signup or a
 * notification. The row records what happened.
 */
export async function sendEmail(input: SendEmailInput): Promise<SendEmailResult> {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO email_outbox (id, user_id, to_email, subject, body, category)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.userId ?? null,
    input.to.slice(0, 320),
    input.subject.slice(0, 300),
    input.body.slice(0, 20_000),
    (input.category ?? 'system').slice(0, 40),
  );

  const settings = smtpSettings();
  if (settings === null) {
    mark(id, 'logged', 1, 'No SMTP relay configured; stored in the outbox.', 'dev');
    logApplication({
      level: 'info',
      scope: 'email',
      message: `Dev transport stored "${input.subject}" for ${input.to}`,
      metadata: { outboxId: id },
    });
    return { id, status: 'logged', transport: 'dev' };
  }

  try {
    await sendOverSmtp(settings, input);
    mark(id, 'sent', 1, null, 'smtp');
    return { id, status: 'sent', transport: 'smtp' };
  } catch (error) {
    const message = error instanceof Error && error.message !== '' ? error.message : 'SMTP delivery failed';
    mark(id, 'failed', 1, message, 'smtp');
    logApplication({
      level: 'warn',
      scope: 'email',
      message: `SMTP delivery failed for ${input.to}`,
      metadata: { outboxId: id, error: message },
    });
    return { id, status: 'failed', transport: 'smtp', error: message };
  }
}

/** Retries failed messages whose backoff has elapsed. */
export async function retryOutbox(limit = 20): Promise<{ attempted: number; sent: number }> {
  const settings = smtpSettings();
  if (settings === null) return { attempted: 0, sent: 0 };

  const rows = db
    .prepare(
      `SELECT * FROM email_outbox
       WHERE status = 'failed' AND attempts < max_attempts
         AND (next_attempt_at IS NULL OR next_attempt_at <= strftime('%Y-%m-%d %H:%M:%f', 'now'))
       ORDER BY created_at ASC LIMIT ?`,
    )
    .all(limit) as unknown as OutboxRow[];

  let sent = 0;
  for (const entry of rows) {
    try {
      await sendOverSmtp(settings, { to: entry.to_email, subject: entry.subject, body: entry.body });
      mark(entry.id, 'sent', entry.attempts + 1, null, 'smtp');
      sent += 1;
    } catch (error) {
      const message = error instanceof Error && error.message !== '' ? error.message : 'SMTP delivery failed';
      mark(entry.id, 'failed', entry.attempts + 1, message, 'smtp');
    }
  }
  return { attempted: rows.length, sent };
}

export function listOutbox(limit = 50): OutboxRow[] {
  return db
    .prepare('SELECT * FROM email_outbox ORDER BY created_at DESC LIMIT ?')
    .all(limit) as unknown as OutboxRow[];
}

/** The most recent message for an address, used by tests and the admin view. */
export function findLatestEmail(to: string): OutboxRow | undefined {
  return db
    .prepare('SELECT * FROM email_outbox WHERE to_email = ? ORDER BY created_at DESC LIMIT 1')
    .get(to.trim().toLowerCase()) as unknown as OutboxRow | undefined;
}

/** A verification link the UI can show when no relay is configured. */
export function verificationEmailBody(link: string): string {
  return (
    'Confirm your email address for ChatBotAI.\n\n' +
    `${link}\n\n` +
    'This link expires in 24 hours. If you did not create this account, ignore this message.'
  );
}

export function isDevTransport(): boolean {
  return smtpSettings() === null;
}

/** Absolute origin for links in emails; never derived from a request Host. */
export function publicOrigin(): string {
  return config.corsOrigins[0] ?? 'http://localhost:3000';
}

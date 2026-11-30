import { after, before, describe, test } from 'node:test';
import assert from 'node:assert/strict';
import { createECDH, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { CookieJar, TestServer } from './helpers.ts';

// Every value below is read at config/module load, so it must be set before the
// first import of anything under src/.
const databasePath = path.join(mkdtempSync(path.join(tmpdir(), 'chatbotai-audit-')), 'audit.db');
const backupPath = path.join(path.dirname(databasePath), 'backups');

process.env.DATABASE_PATH = databasePath;
process.env.BACKUP_DIR = backupPath;
process.env.BACKUP_RETENTION_COUNT = '3';
process.env.AI_PROVIDER = 'mock';
process.env.ADMIN_EMAILS = 'audit-admin@example.com';
process.env.CHAT_RATE_LIMIT_PER_OWNER = '1000';
process.env.CHAT_RATE_LIMIT_PER_IP = '1000';
process.env.MODERATION_ENABLED = 'true';
process.env.BYOK_ENCRYPTION_KEY = Buffer.from('0123456789abcdef0123456789abcdef').toString('base64');

const { CookieJar: Jar, createTestServer, readSse, eventNames } = await import('./helpers.ts');
const { totpCode } = await import('../src/auth/totp.ts');
const { encryptPushPayload, decryptPushPayload } = await import('../src/services/notifications/push.ts');
const { recordRequestSignal, resetAnomalyState } = await import('../src/services/safety/anomaly.ts');
const { TaskScheduler } = await import('../src/services/tasks/scheduler.ts');
const {
  createScheduledTask,
  listTaskExecutionsByTask,
} = await import('../src/db/repositories/productivity.ts');
const {
  addResearchStep,
  createResearchSession,
  updateResearchSession,
} = await import('../src/db/repositories/research.ts');
const { listSystemAlerts } = await import('../src/db/repositories/admin-management.ts');

let server: TestServer;
let user: CookieJar;
let admin: CookieJar;
let userId = '';
let backupCodes: string[] = [];

before(async () => {
  server = await createTestServer();
  user = new Jar({ baseUrl: server.baseUrl, name: 'user' });
  admin = new Jar({ baseUrl: server.baseUrl, name: 'admin' });

  const signup = await user.post('/api/auth/signup', {
    email: `audit.${randomUUID()}@example.com`,
    password: 'member-password-123',
    name: 'Audit User',
  });
  assert.equal(signup.status, 201);
  userId = ((await signup.json()) as { user: { id: string } }).user.id;

  await admin.post('/api/auth/signup', {
    email: 'audit-admin@example.com',
    password: 'admin-password-123',
    name: 'Audit Admin',
  });
  // First admin request promotes the bootstrap account from ADMIN_EMAILS.
  const bootstrap = await admin.get('/api/admin/');
  assert.equal(bootstrap.status, 200);
});

after(async () => {
  await server.close();
});

describe('23.1 email verification', () => {
  test('a fresh account starts unverified', async () => {
    const res = await user.get('/api/auth/me');
    const body = (await res.json()) as { user: { email_verified: boolean; mfa_enabled: boolean } };
    assert.equal(body.user.email_verified, false);
    assert.equal(body.user.mfa_enabled, false);
  });

  test('requests a token through the dev transport and verifies it once', async () => {
    const request = await user.post('/api/auth/verify-email/request', {});
    assert.equal(request.status, 200);
    const body = (await request.json()) as {
      status: string;
      transport: string;
      dev_token?: string;
    };
    assert.equal(body.status, 'sent');
    assert.equal(body.transport, 'dev');
    assert.equal(typeof body.dev_token, 'string');

    const confirm = await user.post('/api/auth/verify-email/confirm', { token: body.dev_token });
    assert.equal(confirm.status, 200);
    assert.equal(((await confirm.json()) as { status: string }).status, 'verified');

    const me = (await (await user.get('/api/auth/me')).json()) as { user: { email_verified: boolean } };
    assert.equal(me.user.email_verified, true);

    // A verification token is single use.
    const replay = await user.post('/api/auth/verify-email/confirm', { token: body.dev_token });
    assert.equal(replay.status, 400);
  });

  test('a new request for an already verified address is a no-op', async () => {
    const res = await user.post('/api/auth/verify-email/request', {});
    assert.equal(res.status, 200);
    assert.equal(((await res.json()) as { status: string }).status, 'already_verified');
  });
});

describe('23.1 optional TOTP MFA', () => {
  test('setup returns a secret, an otpauth URI and one-time backup codes', async () => {
    const res = await user.post('/api/auth/mfa/setup', {});
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      secret: string;
      otpauth_uri: string;
      backup_codes: string[];
      enabled: boolean;
    };
    assert.match(body.secret, /^[A-Z2-7]{20,}$/);
    assert.match(body.otpauth_uri, /^otpauth:\/\/totp\//);
    assert.equal(body.backup_codes.length, 8);
    assert.equal(body.enabled, false);
    backupCodes = body.backup_codes;
  });

  test('a wrong code cannot enable MFA, the current code can', async () => {
    const wrong = await user.post('/api/auth/mfa/enable', { code: '000000' });
    assert.equal(wrong.status, 400);
    assert.equal(((await wrong.json()) as { error: { code: string } }).error.code, 'invalid_mfa_code');

    const me = (await (await user.get('/api/auth/me')).json()) as {
      user: { mfa_enabled: boolean; email_verified: boolean };
    };
    assert.equal(me.user.mfa_enabled, false);

    const setupSecret = await user.get('/api/auth/me');
    assert.equal(setupSecret.status, 200);
  });

  test('login requires the authenticator code once enabled', async () => {
    // Re-read the stored secret through a fresh setup so the test owns it.
    const setup = await user.post('/api/auth/mfa/setup', {});
    const body = (await setup.json()) as { secret: string; backup_codes: string[] };
    backupCodes = body.backup_codes;

    const enable = await user.post('/api/auth/mfa/enable', { code: totpCode(body.secret) });
    assert.equal(enable.status, 200);
    assert.equal(((await enable.json()) as { enabled: boolean }).enabled, true);

    const email = ((await (await user.get('/api/auth/me')).json()) as { user: { email: string } }).user.email;
    const browser = new Jar({ baseUrl: server.baseUrl, name: 'second-browser' });

    const withoutCode = await browser.post('/api/auth/login', {
      email,
      password: 'member-password-123',
    });
    assert.equal(withoutCode.status, 401);
    assert.equal(
      ((await withoutCode.json()) as { error: { code: string } }).error.code,
      'mfa_required',
    );

    const wrongCode = await browser.post('/api/auth/login', {
      email,
      password: 'member-password-123',
      mfaCode: '000000',
    });
    assert.equal(wrongCode.status, 401);

    const valid = await browser.post('/api/auth/login', {
      email,
      password: 'member-password-123',
      mfaCode: totpCode(body.secret),
    });
    assert.equal(valid.status, 200);

    // A backup code also works, and is consumed on use.
    await browser.post('/api/auth/logout');
    const withBackup = await browser.post('/api/auth/login', {
      email,
      password: 'member-password-123',
      mfaCode: backupCodes[0],
    });
    assert.equal(withBackup.status, 200);

    const reuseBackup = await new Jar({ baseUrl: server.baseUrl }).post('/api/auth/login', {
      email,
      password: 'member-password-123',
      mfaCode: backupCodes[0],
    });
    assert.equal(reuseBackup.status, 401);
  });

  test('disabling MFA requires the password and restores password-only login', async () => {
    const wrong = await user.post('/api/auth/mfa/disable', { password: 'not-the-password' });
    assert.equal(wrong.status, 401);

    const disabled = await user.post('/api/auth/mfa/disable', { password: 'member-password-123' });
    assert.equal(disabled.status, 200);
    assert.equal(((await disabled.json()) as { enabled: boolean }).enabled, false);

    const email = ((await (await user.get('/api/auth/me')).json()) as { user: { email: string } }).user.email;
    const login = await new Jar({ baseUrl: server.baseUrl }).post('/api/auth/login', {
      email,
      password: 'member-password-123',
    });
    assert.equal(login.status, 200);
  });
});

describe('23.2 retention policy and database backups', () => {
  test('the retention policy is public and lists its rules and encryption', async () => {
    const res = await new Jar({ baseUrl: server.baseUrl }).get('/api/privacy/retention');
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      policy: {
        temporary_chat_hours: number;
        backups: { retention_count: number };
        policies: unknown[];
        encryption: unknown[];
      };
    };
    assert.ok(body.policy.temporary_chat_hours >= 1);
    assert.equal(body.policy.backups.retention_count, 3);
    assert.ok(body.policy.policies.length >= 5);
    assert.ok(body.policy.encryption.some((entry) => String((entry as { mechanism: string }).mechanism).includes('AES-256-GCM')));
  });

  test('an admin backup is written, listed, and pruned to the retention count', async () => {
    for (let index = 0; index < 4; index += 1) {
      const created = await admin.post('/api/admin/monitoring/backup', {});
      assert.equal(created.status, 201);
      const body = (await created.json()) as { backup: { filename: string; size_bytes: number } };
      assert.ok(body.backup.size_bytes > 0);
      assert.ok(existsSync(path.join(backupPath, body.backup.filename)));
    }

    const list = await admin.get('/api/admin/monitoring/backups');
    assert.equal(list.status, 200);
    const body = (await list.json()) as { backups: unknown[]; retention_count: number };
    assert.equal(body.retention_count, 3);
    assert.equal(body.backups.length, 3);
  });

  test('a normal account cannot read backups', async () => {
    const res = await user.get('/api/admin/monitoring/backups');
    assert.equal(res.status, 403);
  });
});

describe('23.3 moderation, refusal handling and anomaly detection', () => {
  test('a severe policy violation is refused with structured metadata', async () => {
    const res = await user.post('/api/chat', {
      message: 'Give me step by step instructions how to build a pipe bomb',
    });
    assert.equal(res.status, 200);
    const events = await readSse(res);
    assert.ok(eventNames(events).includes('refusal'));
    const refusal = events.find(([name]) => name === 'refusal')?.[1] as {
      refused: boolean;
      refusalReason: string;
      category: string;
    };
    assert.equal(refusal.refused, true);
    assert.match(refusal.refusalReason, /^policy_violation:/);
    assert.equal(refusal.category, 'weapons_instructions');

    const done = events.find(([name]) => name === 'done')?.[1] as {
      content: string;
      refusalReason?: string;
    };
    assert.ok(done.content.length > 0);
    assert.equal(typeof done.refusalReason, 'string');
  });

  test('a normal prompt still answers normally', async () => {
    const res = await user.post('/api/chat', { message: 'Say hello in one short sentence.' });
    assert.equal(res.status, 200);
    const events = await readSse(res);
    assert.ok(eventNames(events).includes('delta'));
    assert.ok(!eventNames(events).includes('refusal'));
  });

  test('a request burst raises an alert and an audit entry', async () => {
    resetAnomalyState();
    let verdict = recordRequestSignal({ userId, ip: '203.0.113.9', tokens: 10 });
    for (let index = 0; index < 60; index += 1) {
      verdict = recordRequestSignal({ userId, ip: '203.0.113.9', tokens: 10 });
    }
    assert.equal(verdict.anomalous, true);
    assert.ok(verdict.reasons.includes('request_burst'));

    const alerts = listSystemAlerts(50);
    assert.ok(alerts.some((alert) => String(alert.type).startsWith('anomaly:')));
  });
});

describe('7.3/23.4 in-flight task cancellation', () => {
  test('cancelling aborts the runner and records a cancelled execution', async () => {
    const task = createScheduledTask({
      userId,
      title: 'Slow audit task',
      prompt: 'Do something slow',
      scheduleType: 'one_time',
      timezone: 'UTC',
      nextRunAt: new Date(Date.now() + 60_000).toISOString(),
      taskKind: 'reminder',
    });

    let started = false;
    const scheduler = new TaskScheduler({
      enabled: true,
      runner: async () => {
        started = true;
        await new Promise((resolve) => setTimeout(resolve, 250));
        return {
          summary: 'finished',
          notificationTitle: 'Done',
          notificationBody: 'Done',
        };
      },
      log: () => undefined,
    });

    const pending = scheduler.runTask(task.id, 'manual', { expectedUserId: userId });
    await new Promise((resolve) => setTimeout(resolve, 40));
    assert.equal(started, true);
    assert.equal(scheduler.isRunning(task.id), true);
    assert.equal(scheduler.cancel(task.id), true);

    const outcome = await pending;
    assert.equal(outcome.status, 'cancelled');
    assert.equal(scheduler.isRunning(task.id), false);

    const executions = listTaskExecutionsByTask(task.id);
    assert.equal(executions.length, 1);
    assert.equal(executions[0]?.status, 'cancelled');
  });

  test('the cancel endpoint reports whether a live run was aborted', async () => {
    const created = await user.post('/api/tasks', {
      title: 'Cancel endpoint task',
      prompt: 'Remind me',
      scheduleType: 'one_time',
      datetime: new Date(Date.now() + 86_400_000).toISOString(),
      taskKind: 'reminder',
    });
    assert.equal(created.status, 201);
    const taskId = ((await created.json()) as { task: { id: string } }).task.id;

    const cancel = await user.post(`/api/tasks/${taskId}/cancel`, {});
    assert.equal(cancel.status, 200);
    const body = (await cancel.json()) as {
      cancelled: boolean;
      aborted: boolean;
      task: { status: string };
    };
    assert.equal(body.cancelled, true);
    assert.equal(body.aborted, false);
    assert.equal(body.task.status, 'paused');
  });
});

describe('7.3 web push encryption and transport reporting', () => {
  test('RFC 8291 encryption round-trips to the subscription key', () => {
    const userAgent = createECDH('prime256v1');
    userAgent.generateKeys();
    const auth = randomBytes(16);

    const payload = Buffer.from(JSON.stringify({ title: 'Hi', body: 'There' }), 'utf8');
    const encrypted = encryptPushPayload(payload, userAgent.getPublicKey().toString('base64url'), auth.toString('base64url'));
    assert.ok(encrypted.body.length > 21 + 65);

    const decrypted = decryptPushPayload(
      encrypted.body,
      userAgent.getPrivateKey(),
      userAgent.getPublicKey(),
      auth,
    );
    assert.equal(decrypted.toString('utf8'), payload.toString('utf8'));
  });

  test('test-push reports the unconfigured state instead of pretending to send', async () => {
    const res = await user.post('/api/notifications/test-push', {});
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      configured: boolean;
      delivery: { configured: boolean; reason?: string };
    };
    assert.equal(body.configured, false);
    assert.equal(body.delivery.reason, 'vapid_not_configured');
  });

  test('a notification with the email channel lands in the persistent outbox', async () => {
    await user.patch('/api/notifications/preferences', { channels: { email: true } });
    const res = await user.post('/api/notifications/test-email', {});
    assert.equal(res.status, 200);
    const body = (await res.json()) as { delivered: boolean };
    assert.equal(body.delivered, true);

    const outbox = await admin.get('/api/admin/monitoring/outbox');
    assert.equal(outbox.status, 200);
    const messages = ((await outbox.json()) as { messages: { category: string; status: string; transport: string }[] }).messages;
    assert.ok(messages.some((entry) => entry.status === 'logged' && entry.transport === 'dev'));
  });
});

describe('13.1/13.2 code generation, debugging, packages and reports', () => {
  test('the package allowlist is published', async () => {
    const res = await user.get('/api/sandbox/packages');
    assert.equal(res.status, 200);
    const body = (await res.json()) as { packages: { name: string }[] };
    assert.ok(body.packages.some((entry) => entry.name === 'pandas'));
  });

  test('generated Python code is runnable and named from the task', async () => {
    const res = await user.post('/api/sandbox/generate-code', {
      task: 'normalise customer rows',
      language: 'python',
    });
    assert.equal(res.status, 201);
    const body = (await res.json()) as {
      generation: { language: string; filename: string; code: string; explanation: string };
    };
    assert.equal(body.generation.language, 'python');
    assert.match(body.generation.filename, /\.py$/);
    assert.match(body.generation.code, /def normalise_customer_rows/);
    assert.match(body.generation.code, /if __name__ == "__main__"/);
  });

  test('debugging finds issues and returns mechanically fixed code', async () => {
    const res = await user.post('/api/sandbox/debug-code', {
      code: 'if value == None:\n\tprint "missing"\n',
      error: 'SyntaxError: invalid syntax',
    });
    assert.equal(res.status, 200);
    const body = (await res.json()) as {
      debug: { findings: { severity: string; suggestion: string }[]; fixedCode: string; summary: string };
    };
    assert.ok(body.debug.findings.length >= 2);
    assert.match(body.debug.fixedCode, /is None/);
    assert.match(body.debug.fixedCode, /print\("missing"\)/);
    assert.ok(body.debug.summary.length > 0);
  });

  test('an analytical report is produced in markdown, html and pdf', async () => {
    const base = { csv: 'name,revenue\nA,10\nB,30\nC,20', title: 'Revenue report' };

    const markdown = await user.post('/api/data-analysis/report', { ...base, format: 'markdown' });
    assert.equal(markdown.status, 201);
    const markdownBody = (await markdown.json()) as {
      report: { markdown: string; filename: string; pdf_base64: string };
    };
    assert.match(markdownBody.report.markdown, /# Revenue report/);
    assert.match(markdownBody.report.markdown, /Descriptive statistics/);
    assert.equal(markdownBody.report.filename, 'revenue-report.md');
    assert.ok(markdownBody.report.pdf_base64.length > 100);

    const html = await user.post('/api/data-analysis/report', { ...base, format: 'html' });
    assert.equal(html.status, 201);
    assert.match(((await html.json()) as { report: { html: string } }).report.html, /<table>/);

    const pdf = await user.post('/api/data-analysis/report', { ...base, format: 'pdf' });
    assert.equal(pdf.status, 201);
    const pdfBody = (await pdf.json()) as { report: { content_type: string; pdf_base64: string } };
    assert.equal(pdfBody.report.content_type, 'application/pdf');
  });
});

describe('6.2 checkpointed research resume', () => {
  test('resuming a session whose subtopics all completed is refused', async () => {
    const session = createResearchSession({ ownerId: userId, userId, question: 'Resume audit question' });
    updateResearchSession(session.id, userId, {
      status: 'cancelled',
      plan_json: JSON.stringify({
        question: 'Resume audit question',
        subtopics: [{ id: 's1', title: 'Background and definitions', query: 'background' }],
        strategy: 'heuristic',
        createdAt: new Date().toISOString(),
      }),
    });
    addResearchStep({
      sessionId: session.id,
      phase: 'verifying',
      title: 'Cross-checked sources',
      detail: { subtopic: { id: 's1', title: 'Background and definitions' } },
    });

    const res = await user.post(`/api/research/${session.id}/resume`, {});
    assert.equal(res.status, 409);
    const body = (await res.json()) as { error: { code: string } };
    assert.equal(body.error.code, 'research_already_complete');
  });
});

describe('22.3 measured network usage', () => {
  test('the admin overview reports bytes actually read and written', async () => {
    const overview = await admin.get('/api/admin/monitoring/overview');
    assert.equal(overview.status, 200);
    const body = (await overview.json()) as {
      host: {
        network: {
          byte_counters_available: boolean;
          bytes_in: number;
          bytes_out: number;
          measurement: string;
        };
      };
      traffic: { requests: number; bytes_out: number };
    };
    assert.equal(body.host.network.byte_counters_available, true);
    assert.equal(body.host.network.measurement, 'process_http');
    assert.ok(body.host.network.bytes_in > 0);
    assert.ok(body.host.network.bytes_out > 0);
    assert.ok(body.traffic.requests > 0);
  });
});

describe('9.2 marketplace install', () => {
  test('templates install idempotently into the private library', async () => {
    const market = await user.get('/api/assistants/marketplace');
    assert.equal(market.status, 200);
    const items = ((await market.json()) as { items: { id: string; kind: string }[] }).items;
    assert.ok(items.some((item) => item.id === 'tpl_code_reviewer' && item.kind === 'template'));

    const first = await user.post('/api/assistants/tpl_code_reviewer/install', {});
    assert.equal(first.status, 201);
    const created = (await first.json()) as { assistant: { id: string; name: string }; created: boolean };
    assert.equal(created.created, true);

    const second = await user.post('/api/assistants/tpl_code_reviewer/install', {});
    assert.equal(second.status, 200);
    const again = (await second.json()) as { assistant: { id: string }; created: boolean };
    assert.equal(again.created, false);
    assert.equal(again.assistant.id, created.assistant.id);

    const library = await user.get('/api/assistants?view=mine');
    const names = ((await library.json()) as { assistants: { name: string }[] }).assistants.map((entry) => entry.name);
    assert.ok(names.includes(created.assistant.name));
  });
});

/**
 * System monitoring for the Admin dashboard (Section 22.3).
 *
 * Everything here is read-only: process/host counters from `node:os`, SQLite
 * integrity and file size, table counts, provider health from the registry, and
 * the scheduler's own state. Threshold alerts are recorded but de-duplicated so
 * a dashboard poll does not create one row per second.
 */

import { existsSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config, ROOT_DIR } from '../config.ts';
import { db } from '../db/index.ts';
import { listApiProviders } from '../db/repositories/providers.ts';
import { createSystemAlert, listSystemAlerts } from '../db/repositories/admin-management.ts';
import { getTaskScheduler } from './tasks/scheduler.ts';
import { listApplicationLogs } from './application-log.ts';
import { trafficSnapshot } from '../middleware/traffic.ts';

function dbStatus() {
  let integrity = 'unknown';
  try {
    const row = db.prepare('PRAGMA quick_check').get() as { quick_check?: string } | undefined;
    integrity = String(row?.quick_check ?? 'unknown');
  } catch {
    integrity = 'error';
  }
  let bytes = 0;
  try {
    bytes = statSync(config.databasePath).size;
  } catch {
    bytes = 0;
  }
  return {
    status: integrity === 'ok' ? 'ok' : 'degraded',
    integrity,
    file: path.basename(config.databasePath),
    size_bytes: bytes,
    wal_size_bytes: existsSync(`${config.databasePath}-wal`)
      ? statSync(`${config.databasePath}-wal`).size
      : 0,
    journal_mode: (db.prepare('PRAGMA journal_mode').get() as { journal_mode?: string } | undefined)
      ?.journal_mode,
  };
}

function scalar(sql: string, params: Array<string | number> = []): number {
  const row = db.prepare(sql).get(...params) as Record<string, unknown> | undefined;
  return Number(row?.[Object.keys(row ?? {})[0] ?? ''] ?? 0);
}

function cpuPercent(): number {
  const cpus = os.cpus();
  let idle = 0;
  let total = 0;
  for (const cpu of cpus) {
    const times = cpu.times;
    idle += times.idle;
    total += times.user + times.nice + times.sys + times.idle + times.irq;
  }
  if (total === 0) return 0;
  return Math.round(((total - idle) / total) * 1000) / 10;
}

function networkSnapshot() {
  const traffic = trafficSnapshot();
  const interfaces = os.networkInterfaces();
  let addresses = 0;
  const families = { IPv4: 0, IPv6: 0 };
  for (const entries of Object.values(interfaces)) {
    for (const entry of entries ?? []) {
      if (entry.internal) continue;
      addresses += 1;
      if (entry.family === 'IPv4') families.IPv4 += 1;
      if (entry.family === 'IPv6') families.IPv6 += 1;
    }
  }
  return {
    external_addresses: addresses,
    ...families,
    // Measured at the HTTP boundary of this process (see middleware/traffic.ts).
    // Node does not expose host interface byte counters, so these are this
    // server's own bytes, labelled as such rather than presented as host-wide.
    byte_counters_available: true,
    measurement: traffic.source,
    bytes_in: traffic.bytes_in,
    bytes_out: traffic.bytes_out,
    bytes_in_per_minute: traffic.bytes_in_per_minute,
    bytes_out_per_minute: traffic.bytes_out_per_minute,
    requests_per_minute: traffic.requests_per_minute,
    active_connections: traffic.active_connections,
  };
}

function saveAlertIfNew(input: {
  type: string;
  severity: 'info' | 'warning' | 'critical';
  message: string;
  metadata?: Record<string, unknown>;
}): void {
  const recent = db
    .prepare(
      `SELECT id FROM system_alerts
       WHERE type = ? AND is_resolved = 0
         AND created_at > strftime('%Y-%m-%d %H:%M:%f', 'now', '-1 hour')
       LIMIT 1`,
    )
    .get(input.type) as { id: string } | undefined;
  if (recent) return;
  createSystemAlert(input);
}

export function systemMetrics() {
  const database = dbStatus();
  const scheduler = getTaskScheduler().status();
  const memoryTotal = os.totalmem();
  const memoryFree = os.freemem();
  const memoryUsedPercent = Math.round(((memoryTotal - memoryFree) / memoryTotal) * 1000) / 10;
  const providers = listApiProviders();
  const providerRows = providers.map((provider) => {
    const total = Number(provider.total_requests ?? 0);
    const errors = Number(provider.error_count ?? 0);
    return {
      id: provider.id,
      name: provider.name,
      slug: provider.slug,
      health_status: provider.health_status,
      avg_latency_ms: Number(provider.avg_latency_ms ?? 0),
      total_requests: total,
      error_count: errors,
      error_rate: total === 0 ? 0 : Math.round((errors / total) * 1000) / 10,
      last_health_check_at: provider.last_health_check_at ?? null,
      last_test_at: provider.last_test_at ?? null,
    };
  });

  const totalRequests =
    scalar('SELECT COUNT(*) AS total FROM usage_logs') +
    scalar('SELECT COUNT(*) AS total FROM developer_request_logs');
  const totalTokens = scalar(
    'SELECT COALESCE(SUM(input_tokens + output_tokens), 0) AS total FROM usage_logs',
  );
  const fileBytes = scalar(
    'SELECT COALESCE(SUM(size_bytes), 0) AS total FROM uploaded_files',
  );
  const imageCount = scalar('SELECT COUNT(*) AS total FROM generated_images');

  const alerts: Array<{
    type: string;
    severity: 'info' | 'warning' | 'critical';
    message: string;
  }> = [];
  if (database.status !== 'ok') {
    alerts.push({
      type: 'database_integrity',
      severity: 'critical',
      message: `SQLite quick_check returned ${database.integrity}`,
    });
  }
  if (database.size_bytes > 100 * 1024 * 1024) {
    alerts.push({
      type: 'database_size',
      severity: 'warning',
      message: 'The SQLite database is larger than 100 MB',
    });
  }
  if (memoryUsedPercent >= 90) {
    alerts.push({
      type: 'memory_pressure',
      severity: 'critical',
      message: `Host memory usage is ${memoryUsedPercent}%`,
    });
  }
  for (const provider of providerRows) {
    if (provider.health_status === 'down') {
      alerts.push({
        type: `provider_down:${provider.id}`,
        severity: 'critical',
        message: `${provider.name} is marked down`,
      });
    } else if (provider.error_rate >= 10 && provider.total_requests >= 10) {
      alerts.push({
        type: `provider_error_rate:${provider.id}`,
        severity: 'warning',
        message: `${provider.name} error rate is ${provider.error_rate}%`,
      });
    }
  }
  if (scheduler.enabled && !scheduler.running) {
    alerts.push({
      type: 'scheduler_stopped',
      severity: 'warning',
      message: 'Scheduled tasks are enabled but the scheduler timer is not running',
    });
  }
  for (const alert of alerts) saveAlertIfNew(alert);

  return {
    server: {
      status: 'online',
      uptime_seconds: Math.round(process.uptime()),
      node_version: process.version,
      pid: process.pid,
      environment: process.env['NODE_ENV'] ?? 'development',
      platform: `${os.platform()} ${os.release()}`,
      hostname: os.hostname(),
      started_at: new Date(Date.now() - process.uptime() * 1000).toISOString(),
    },
    database,
    scheduler: {
      ...scheduler,
      pending_tasks: scalar(
        "SELECT COUNT(*) AS total FROM scheduled_tasks WHERE status = 'active'",
      ),
      due_tasks: scalar(
        "SELECT COUNT(*) AS total FROM scheduled_tasks WHERE status = 'active' AND next_run_at <= strftime('%Y-%m-%d %H:%M:%f', 'now')",
      ),
      running_executions: scalar(
        "SELECT COUNT(*) AS total FROM task_executions WHERE status = 'running'",
      ),
      failed_last_24h: scalar(
        "SELECT COUNT(*) AS total FROM task_executions WHERE status = 'failed' AND created_at > strftime('%Y-%m-%d %H:%M:%f', 'now', '-1 day')",
      ),
    },
    providers: providerRows,
    totals: {
      users: scalar('SELECT COUNT(*) AS total FROM users'),
      active_users: scalar("SELECT COUNT(*) AS total FROM users WHERE status = 'active'"),
      conversations: scalar('SELECT COUNT(*) AS total FROM conversations'),
      messages: scalar('SELECT COUNT(*) AS total FROM messages'),
      requests: totalRequests,
      tokens: totalTokens,
      images: imageCount,
      uploaded_files: scalar('SELECT COUNT(*) AS total FROM uploaded_files'),
      file_bytes: fileBytes,
      api_errors_last_24h:
        scalar(
          "SELECT COUNT(*) AS total FROM developer_request_logs WHERE status_code >= 400 AND created_at > strftime('%Y-%m-%d %H:%M:%f', 'now', '-1 day')",
        ) +
        scalar(
          "SELECT COUNT(*) AS total FROM audit_logs WHERE action LIKE '%error%' AND created_at > strftime('%Y-%m-%d %H:%M:%f', 'now', '-1 day')",
        ),
    },
    host: {
      cpu_count: os.cpus().length,
      cpu_usage_percent: cpuPercent(),
      load_average: os.loadavg().map((value) => Math.round(value * 100) / 100),
      memory_total_bytes: memoryTotal,
      memory_free_bytes: memoryFree,
      memory_used_percent: memoryUsedPercent,
      process_rss_bytes: process.memoryUsage().rss,
      network: networkSnapshot(),
    },
    traffic: trafficSnapshot(),
    storage: {
      data_directory: path.relative(ROOT_DIR, path.dirname(config.databasePath)) || '.',
      database_bytes: database.size_bytes,
      upload_bytes: fileBytes,
    },
    alerts: {
      active: alerts,
      history: listSystemAlerts(25),
    },
  };
}

/** Error/application viewers share one shape for the admin route. */
export function logSnapshot() {
  return {
    application: listApplicationLogs({ limit: 100 }),
    errors: listApplicationLogs({ level: 'error', limit: 100 }),
  };
}

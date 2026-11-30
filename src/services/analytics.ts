/**
 * Advanced analytics for the Admin and Usage views (Section 22.3, Phase 4).
 *
 * Everything is computed from rows the app already writes: usage_logs,
 * developer_request_logs, conversations, users and audit_logs. Percentiles are
 * calculated in SQL-free JavaScript over a bounded sample so the response time
 * stays predictable on a large database.
 */

import { db } from '../db/index.ts';
import { anomalySnapshot } from './safety/anomaly.ts';

type Row = Record<string, unknown>;

function rows(sql: string, params: Array<string | number> = []): Row[] {
  return db.prepare(sql).all(...params) as unknown as Row[];
}

function scalar(sql: string, params: Array<string | number> = []): number {
  const result = rows(sql, params)[0];
  if (result === undefined) return 0;
  return Number(Object.values(result)[0] ?? 0);
}

export function percentile(values: number[], p: number): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return Math.round((sorted[index] ?? 0) * 10) / 10;
}

function dayKeys(days: number): string[] {
  const keys: string[] = [];
  const now = new Date();
  for (let offset = days - 1; offset >= 0; offset -= 1) {
    const date = new Date(now.getTime() - offset * 24 * 60 * 60 * 1000);
    keys.push(date.toISOString().slice(0, 10));
  }
  return keys;
}

export function advancedAnalytics(days = 14) {
  const window = Math.min(Math.max(Math.trunc(days), 1), 90);
  const since = `-${window} days`;

  const totalUsers = scalar('SELECT COUNT(*) AS total FROM users');
  const active7 = scalar(
    "SELECT COUNT(DISTINCT user_id) AS total FROM usage_logs WHERE created_at > strftime('%Y-%m-%d %H:%M:%f', 'now', '-7 days')",
  );
  const active30 = scalar(
    "SELECT COUNT(DISTINCT user_id) AS total FROM usage_logs WHERE created_at > strftime('%Y-%m-%d %H:%M:%f', 'now', '-30 days')",
  );
  const newUsers30 = scalar(
    "SELECT COUNT(*) AS total FROM users WHERE created_at > strftime('%Y-%m-%d %H:%M:%f', 'now', '-30 days')",
  );

  const latencySamples = rows(
    `SELECT latency_ms FROM developer_request_logs
     WHERE created_at > strftime('%Y-%m-%d %H:%M:%f', 'now', ?)
     ORDER BY created_at DESC LIMIT 1000`,
    [since],
  )
    .map((row) => Number(row['latency_ms'] ?? 0))
    .filter((value) => Number.isFinite(value) && value >= 0);

  const bySource = rows(
    `SELECT credential_source AS source,
            COUNT(*) AS requests,
            COUNT(DISTINCT user_id) AS users,
            COALESCE(SUM(input_tokens), 0) AS input_tokens,
            COALESCE(SUM(output_tokens), 0) AS output_tokens
     FROM usage_logs
     WHERE created_at > strftime('%Y-%m-%d %H:%M:%f', 'now', ?)
     GROUP BY credential_source`,
    [since],
  );
  const platform = bySource.find((row) => row['source'] === 'platform_free');
  const byok = bySource.find((row) => row['source'] === 'user_byok');
  const platformRequests = Number(platform?.['requests'] ?? 0);
  const byokRequests = Number(byok?.['requests'] ?? 0);
  const totalRequests = platformRequests + byokRequests;

  const modelUsage = rows(
    `SELECT model_identifier AS model,
            credential_source AS source,
            COUNT(*) AS requests,
            COALESCE(SUM(input_tokens + output_tokens), 0) AS tokens
     FROM usage_logs
     WHERE created_at > strftime('%Y-%m-%d %H:%M:%f', 'now', ?)
     GROUP BY model_identifier, credential_source
     ORDER BY requests DESC LIMIT 12`,
    [since],
  ).map((row) => ({
    model: String(row['model'] ?? 'unknown'),
    source: String(row['source'] ?? 'unknown'),
    requests: Number(row['requests'] ?? 0),
    tokens: Number(row['tokens'] ?? 0),
  }));

  const keys = dayKeys(window);
  const usageByDay = new Map<string, { requests: number; tokens: number }>();
  for (const row of rows(
    `SELECT substr(created_at, 1, 10) AS day,
            COUNT(*) AS requests,
            COALESCE(SUM(input_tokens + output_tokens), 0) AS tokens
     FROM usage_logs
     WHERE created_at > strftime('%Y-%m-%d %H:%M:%f', 'now', ?)
     GROUP BY day`,
    [since],
  )) {
    usageByDay.set(String(row['day']), {
      requests: Number(row['requests'] ?? 0),
      tokens: Number(row['tokens'] ?? 0),
    });
  }

  const errorsByDay = new Map<string, number>();
  for (const row of rows(
    `SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS total
     FROM developer_request_logs
     WHERE status_code >= 400 AND created_at > strftime('%Y-%m-%d %H:%M:%f', 'now', ?)
     GROUP BY day`,
    [since],
  )) {
    errorsByDay.set(String(row['day']), Number(row['total'] ?? 0));
  }
  const appErrorsByDay = new Map<string, number>();
  for (const row of rows(
    `SELECT substr(created_at, 1, 10) AS day, COUNT(*) AS total
     FROM application_logs
     WHERE level = 'error' AND created_at > strftime('%Y-%m-%d %H:%M:%f', 'now', ?)
     GROUP BY day`,
    [since],
  )) {
    appErrorsByDay.set(String(row['day']), Number(row['total'] ?? 0));
  }

  const trends = keys.map((day) => {
    const usage = usageByDay.get(day) ?? { requests: 0, tokens: 0 };
    const apiErrors = errorsByDay.get(day) ?? 0;
    return {
      day,
      requests: usage.requests,
      tokens: usage.tokens,
      api_errors: apiErrors,
      app_errors: appErrorsByDay.get(day) ?? 0,
      error_rate:
        usage.requests === 0 ? 0 : Math.round((apiErrors / usage.requests) * 1000) / 10,
    };
  });

  const totalToolCalls = scalar(
    "SELECT COUNT(*) AS total FROM tool_invocations WHERE created_at > strftime('%Y-%m-%d %H:%M:%f', 'now', ?)",
    [since],
  );

  return {
    generated_at: new Date().toISOString(),
    window_days: window,
    retention: {
      total_users: totalUsers,
      active_7d: active7,
      active_30d: active30,
      new_30d: newUsers30,
      retention_7d_percent: totalUsers === 0 ? 0 : Math.round((active7 / totalUsers) * 1000) / 10,
      retention_30d_percent: totalUsers === 0 ? 0 : Math.round((active30 / totalUsers) * 1000) / 10,
      churn_30d_percent:
        totalUsers === 0 ? 0 : Math.round(((totalUsers - active30) / totalUsers) * 1000) / 10,
    },
    latency: {
      samples: latencySamples.length,
      p50_ms: percentile(latencySamples, 50),
      p90_ms: percentile(latencySamples, 90),
      p95_ms: percentile(latencySamples, 95),
      p99_ms: percentile(latencySamples, 99),
      average_ms:
        latencySamples.length === 0
          ? 0
          : Math.round((latencySamples.reduce((total, value) => total + value, 0) / latencySamples.length) * 10) / 10,
    },
    adoption: {
      platform_free_requests: platformRequests,
      byok_requests: byokRequests,
      platform_free_percent:
        totalRequests === 0 ? 0 : Math.round((platformRequests / totalRequests) * 1000) / 10,
      byok_percent: totalRequests === 0 ? 0 : Math.round((byokRequests / totalRequests) * 1000) / 10,
      byok_users: Number(byok?.['users'] ?? 0),
      platform_free_users: Number(platform?.['users'] ?? 0),
      stored_provider_keys: scalar('SELECT COUNT(*) AS total FROM user_provider_keys WHERE is_enabled = 1'),
    },
    models: modelUsage,
    trends,
    tools: { invocations: totalToolCalls },
    anomalies: anomalySnapshot(),
  };
}

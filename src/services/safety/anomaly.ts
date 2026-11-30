/**
 * Abuse and usage-anomaly detection (Section 23.3).
 *
 * A per-owner and per-IP sliding window is enough to notice the shapes that
 * matter here: a burst of requests, or one turn claiming an absurd token count.
 * Detection writes an actionable `system_alerts` row and an audit entry — it
 * never blocks a request on its own, because the existing rate limiters own
 * admission control and a heuristic must not become a denial of service.
 */

import { createHash } from 'node:crypto';
import { createAuditLog } from '../../db/repositories/admin.ts';
import { createSystemAlert } from '../../db/repositories/admin-management.ts';
import { logApplication } from '../application-log.ts';

export interface AnomalySignal {
  userId?: string;
  ip?: string;
  tokens?: number;
}

export interface AnomalyVerdict {
  anomalous: boolean;
  reasons: string[];
  severity: 'info' | 'warning' | 'critical';
}

interface Bucket {
  requests: number[];
  tokens: number;
}

const WINDOW_MS = 60_000;
const REQUEST_LIMIT = 40;
const IP_REQUEST_LIMIT = 90;
const TOKEN_LIMIT = 250_000;

const buckets = new Map<string, Bucket>();
const alertCooldown = new Map<string, number>();
const COOLDOWN_MS = 5 * 60_000;

function bucketFor(key: string): Bucket {
  const existing = buckets.get(key);
  if (existing !== undefined) return existing;
  const created: Bucket = { requests: [], tokens: 0 };
  buckets.set(key, created);
  return created;
}

function prune(bucket: Bucket, now: number): void {
  const cutoff = now - WINDOW_MS;
  bucket.requests = bucket.requests.filter((stamp) => stamp > cutoff);
}

function ipHash(ip: string | undefined): string {
  return createHash('sha256').update(ip ?? 'unknown').digest('hex').slice(0, 32);
}

/**
 * Records one request and returns whether it crossed a threshold.
 *
 * `tokens` is the size of the turn when known (input + output characters); the
 * detector only needs an order of magnitude.
 */
export function recordRequestSignal(signal: AnomalySignal, now = Date.now()): AnomalyVerdict {
  const reasons: string[] = [];

  if (signal.userId !== undefined) {
    const bucket = bucketFor(`user:${signal.userId}`);
    prune(bucket, now);
    bucket.requests.push(now);
    bucket.tokens += Math.max(0, signal.tokens ?? 0);
    if (bucket.requests.length > REQUEST_LIMIT) reasons.push('request_burst');
    if (bucket.tokens > TOKEN_LIMIT) reasons.push('token_burst');
  }

  if (signal.ip !== undefined) {
    const bucket = bucketFor(`ip:${signal.ip}`);
    prune(bucket, now);
    bucket.requests.push(now);
    if (bucket.requests.length > IP_REQUEST_LIMIT) reasons.push('ip_request_burst');
  }

  if (reasons.length === 0) return { anomalous: false, reasons, severity: 'info' };

  const severity: AnomalyVerdict['severity'] = reasons.includes('token_burst') ? 'critical' : 'warning';
  const key = `${signal.userId ?? signal.ip ?? 'unknown'}:${reasons.sort().join(',')}`;
  const last = alertCooldown.get(key) ?? 0;
  if (now - last < COOLDOWN_MS) return { anomalous: true, reasons, severity };
  alertCooldown.set(key, now);

  try {
    createSystemAlert({
      type: `anomaly:${reasons[0] ?? 'unknown'}`,
      severity,
      message:
        `Usage anomaly detected for ${signal.userId === undefined ? 'an anonymous caller' : `user ${signal.userId}`}: ` +
        reasons.join(', '),
      metadata: {
        reasons,
        userId: signal.userId ?? null,
        ipHash: ipHash(signal.ip),
        tokens: signal.tokens ?? 0,
        windowMs: WINDOW_MS,
      },
    });
    createAuditLog({
      ...(signal.userId !== undefined ? { actorUserId: signal.userId } : {}),
      action: 'security.anomaly_detected',
      resourceType: 'usage',
      ipHash: ipHash(signal.ip),
      metadata: { reasons, tokens: signal.tokens ?? 0 },
    });
    logApplication({
      level: severity === 'critical' ? 'error' : 'warn',
      scope: 'anomaly',
      message: `Anomaly: ${reasons.join(', ')}`,
      metadata: { userId: signal.userId ?? null },
    });
  } catch {
    // Detection must never fail the request it is observing.
  }

  return { anomalous: true, reasons, severity };
}

/** Live window state for the admin analytics view. */
export function anomalySnapshot(limit = 10) {
  const now = Date.now();
  const entries = [...buckets.entries()]
    .map(([key, bucket]) => {
      prune(bucket, now);
      return { key, requests_last_minute: bucket.requests.length, tokens_last_minute: bucket.tokens };
    })
    .filter((entry) => entry.requests_last_minute > 0)
    .sort((left, right) => right.requests_last_minute - left.requests_last_minute)
    .slice(0, limit);
  return { window_ms: WINDOW_MS, thresholds: { requests: REQUEST_LIMIT, ip_requests: IP_REQUEST_LIMIT, tokens: TOKEN_LIMIT }, active: entries };
}

/** Test helper: forget every window. */
export function resetAnomalyState(): void {
  buckets.clear();
  alertCooldown.clear();
}

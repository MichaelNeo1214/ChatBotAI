/**
 * Repository layer for billing entities: usage_logs, subscriptions, payments.
 * Strict user_id ownership isolation.
 */

import { db } from '../index.ts';
import type { SQLInputValue } from 'node:sqlite';
import { toSqlValue } from './sql.ts';
import { randomUUID } from 'node:crypto';

export interface UsageLogRow {
  id: string;
  user_id: string;
  conversation_id?: string;
  credential_source: 'platform_free' | 'user_byok';
  model_identifier: string;
  tool_key?: string;
  input_tokens: number;
  output_tokens: number;
  image_count: number;
  search_count: number;
  estimated_cost_usd: number;
  created_at: string;
}

export interface SubscriptionRow {
  id: string;
  user_id: string;
  plan_tier: 'free' | 'basic' | 'pro' | 'premium' | 'enterprise';
  billing_cycle: 'monthly' | 'yearly';
  status: 'active' | 'past_due' | 'canceled' | 'trialing' | 'expired';
  current_period_start: string;
  current_period_end: string;
  custom_quotas: string;
  cancel_at_period_end?: number;
  trial_ends_at?: string | null;
  created_at: string;
  updated_at: string;
}

export interface PaymentRow {
  id: string;
  user_id: string;
  subscription_id?: string;
  amount: number;
  currency: string;
  status: 'pending' | 'paid' | 'failed' | 'refunded';
  invoice_number?: string;
  invoice_url?: string;
  paid_at?: string;
  created_at: string;
}

const NOW_MS = `strftime('%Y-%m-%d %H:%M:%f', 'now')`;

// ---------------------------------------------------------------------------
// Usage logs
// ---------------------------------------------------------------------------

export function createUsageLog(input: {
  userId: string;
  conversationId?: string;
  credentialSource: 'platform_free' | 'user_byok';
  modelIdentifier: string;
  toolKey?: string;
  inputTokens?: number;
  outputTokens?: number;
  imageCount?: number;
  searchCount?: number;
  estimatedCostUsd?: number;
}): UsageLogRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO usage_logs
       (id, user_id, conversation_id, credential_source, model_identifier, tool_key,
        input_tokens, output_tokens, image_count, search_count, estimated_cost_usd)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.userId,
    input.conversationId ?? null,
    input.credentialSource,
    input.modelIdentifier,
    input.toolKey ?? null,
    input.inputTokens ?? 0,
    input.outputTokens ?? 0,
    input.imageCount ?? 0,
    input.searchCount ?? 0,
    input.estimatedCostUsd ?? 0,
  );
  const row = getUsageLog(id);
  if (!row) throw new Error(`Usage log ${id} vanished immediately after insert`);
  return row;
}

export function getUsageLog(id: string): UsageLogRow | undefined {
  return db
    .prepare(`SELECT * FROM usage_logs WHERE id = ?`)
    .get(id) as unknown as UsageLogRow | undefined;
}

export function listUsageLogsByUser(input: {
  userId: string;
  credentialSource?: 'platform_free' | 'user_byok';
  limit?: number;
  offset?: number;
}): UsageLogRow[] {
  const { userId, credentialSource, limit = 100, offset = 0 } = input;
  let sql = `SELECT * FROM usage_logs WHERE user_id = ?`;
  const params: SQLInputValue[] = [userId];
  if (credentialSource) {
    sql += ` AND credential_source = ?`;
    params.push(credentialSource);
  }
  sql += ` ORDER BY created_at DESC LIMIT ? OFFSET ?`;
  params.push(limit, offset);
  return db.prepare(sql).all(...params) as unknown as UsageLogRow[];
}

export function getUsageSummaryByUser(input: {
  userId: string;
  credentialSource?: 'platform_free' | 'user_byok';
  startDate?: string;
  endDate?: string;
}): {
  totalPrompts: number;
  totalConversations: number;
  inputTokens: number;
  outputTokens: number;
  imageCount: number;
  searchCount: number;
  estimatedCostUsd: number;
  modelBreakdown: Record<string, { input: number; output: number; count: number }>;
} {
  const { userId, credentialSource, startDate, endDate } = input;
  let sql = `SELECT * FROM usage_logs WHERE user_id = ?`;
  const params: SQLInputValue[] = [userId];
  if (credentialSource) {
    sql += ` AND credential_source = ?`;
    params.push(credentialSource);
  }
  if (startDate) {
    sql += ` AND created_at >= ?`;
    params.push(startDate);
  }
  if (endDate) {
    sql += ` AND created_at <= ?`;
    params.push(endDate);
  }
  const rows = db.prepare(sql).all(...params) as unknown as UsageLogRow[];

  const modelBreakdown: Record<string, { input: number; output: number; count: number }> = {};
  let inputTokens = 0;
  let outputTokens = 0;
  let imageCount = 0;
  let searchCount = 0;
  let estimatedCostUsd = 0;
  const conversationIds = new Set<string>();

  for (const row of rows) {
    inputTokens += row.input_tokens;
    outputTokens += row.output_tokens;
    imageCount += row.image_count;
    searchCount += row.search_count;
    estimatedCostUsd += row.estimated_cost_usd;
    if (row.conversation_id) conversationIds.add(row.conversation_id);

    const mb = modelBreakdown[row.model_identifier] ?? { input: 0, output: 0, count: 0 };
    mb.input += row.input_tokens;
    mb.output += row.output_tokens;
    mb.count += 1;
    modelBreakdown[row.model_identifier] = mb;
  }

  return {
    totalPrompts: rows.length,
    totalConversations: conversationIds.size,
    inputTokens,
    outputTokens,
    imageCount,
    searchCount,
    estimatedCostUsd: Math.round(estimatedCostUsd * 100) / 100,
    modelBreakdown,
  };
}

// ---------------------------------------------------------------------------
// Subscriptions
// ---------------------------------------------------------------------------

export function createSubscription(input: {
  userId: string;
  planTier: SubscriptionRow['plan_tier'];
  billingCycle: SubscriptionRow['billing_cycle'];
  status?: SubscriptionRow['status'];
  currentPeriodStart: string;
  currentPeriodEnd: string;
  customQuotas?: Record<string, unknown>;
  cancelAtPeriodEnd?: boolean;
  trialEndsAt?: string | null;
}): SubscriptionRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO subscriptions
       (id, user_id, plan_tier, billing_cycle, status, current_period_start,
        current_period_end, custom_quotas, cancel_at_period_end, trial_ends_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.userId,
    input.planTier,
    input.billingCycle,
    input.status ?? 'active',
    input.currentPeriodStart,
    input.currentPeriodEnd,
    JSON.stringify(input.customQuotas ?? {}),
    input.cancelAtPeriodEnd === true ? 1 : 0,
    input.trialEndsAt ?? null,
  );
  const row = getSubscription(id);
  if (!row) throw new Error(`Subscription ${id} vanished immediately after insert`);
  return row;
}

export function getSubscription(id: string): SubscriptionRow | undefined {
  return db
    .prepare(`SELECT * FROM subscriptions WHERE id = ?`)
    .get(id) as unknown as SubscriptionRow | undefined;
}

export function getSubscriptionByUser(userId: string): SubscriptionRow | undefined {
  return db
    .prepare(
      `SELECT * FROM subscriptions WHERE user_id = ? ORDER BY created_at DESC LIMIT 1`,
    )
    .get(userId) as unknown as SubscriptionRow | undefined;
}

export function updateSubscription(
  id: string,
  fields: Partial<Pick<
    SubscriptionRow,
    | 'plan_tier'
    | 'billing_cycle'
    | 'status'
    | 'current_period_start'
    | 'current_period_end'
    | 'custom_quotas'
    | 'cancel_at_period_end'
    | 'trial_ends_at'
  >>,
): boolean {
  const sets: string[] = [];
  const values: SQLInputValue[] = [];
  for (const [key, value] of Object.entries(fields)) {
    if (value === undefined) continue;
    if (key === 'custom_quotas') {
      sets.push(`${key} = ?`);
      values.push(JSON.stringify(value));
      continue;
    }
    sets.push(`${key} = ?`);
    values.push(toSqlValue(value));
  }
  if (sets.length === 0) return false;
  sets.push(`updated_at = ${NOW_MS}`);
  values.push(id);
  const stmt = db.prepare(`UPDATE subscriptions SET ${sets.join(', ')} WHERE id = ?`);
  return stmt.run(...values).changes > 0;
}

// ---------------------------------------------------------------------------
// Payments
// ---------------------------------------------------------------------------

export function createPayment(input: {
  userId: string;
  subscriptionId?: string;
  amount: number;
  currency?: string;
  status?: PaymentRow['status'];
  invoiceNumber?: string;
  invoiceUrl?: string;
  paidAt?: string;
}): PaymentRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO payments
       (id, user_id, subscription_id, amount, currency, status, invoice_number, invoice_url, paid_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.userId,
    input.subscriptionId ?? null,
    input.amount,
    input.currency ?? 'USD',
    input.status ?? 'pending',
    input.invoiceNumber ?? null,
    input.invoiceUrl ?? null,
    input.paidAt ?? null,
  );
  const row = getPayment(id);
  if (!row) throw new Error(`Payment ${id} vanished immediately after insert`);
  return row;
}

export function getPayment(id: string): PaymentRow | undefined {
  return db.prepare(`SELECT * FROM payments WHERE id = ?`).get(id) as unknown as PaymentRow | undefined;
}

export function listPaymentsByUser(userId: string, limit = 50): PaymentRow[] {
  return db
    .prepare(
      `SELECT * FROM payments WHERE user_id = ? ORDER BY created_at DESC LIMIT ?`,
    )
    .all(userId, limit) as unknown as PaymentRow[];
}

export function updatePaymentStatus(
  id: string,
  status: PaymentRow['status'],
  paidAt?: string,
): boolean {
  const result = db.prepare(
    `UPDATE payments SET status = ?, paid_at = ? WHERE id = ?`,
  ).run(status, paidAt ?? null, id);
  return result.changes > 0;
}

// ---------------------------------------------------------------------------
// Dashboard and quota aggregates (Section 20)
// ---------------------------------------------------------------------------

export interface UsageTotals {
  rows: number;
  inputTokens: number;
  outputTokens: number;
  imageCount: number;
  searchCount: number;
  estimatedCostUsd: number;
}

export function usageTotals(input: {
  userId: string;
  startDate?: string;
  endDate?: string;
  credentialSource?: 'platform_free' | 'user_byok';
}): UsageTotals {
  let sql = `SELECT COUNT(*) AS rows,
                    COALESCE(SUM(input_tokens), 0) AS input_tokens,
                    COALESCE(SUM(output_tokens), 0) AS output_tokens,
                    COALESCE(SUM(image_count), 0) AS image_count,
                    COALESCE(SUM(search_count), 0) AS search_count,
                    COALESCE(SUM(estimated_cost_usd), 0) AS estimated_cost_usd
               FROM usage_logs WHERE user_id = ?`;
  const params: SQLInputValue[] = [input.userId];
  if (input.startDate !== undefined) {
    sql += ` AND created_at >= ?`;
    params.push(input.startDate);
  }
  if (input.endDate !== undefined) {
    sql += ` AND created_at <= ?`;
    params.push(input.endDate);
  }
  if (input.credentialSource !== undefined) {
    sql += ` AND credential_source = ?`;
    params.push(input.credentialSource);
  }
  const row = db.prepare(sql).get(...params) as Record<string, unknown> | undefined;
  return {
    rows: Number(row?.['rows'] ?? 0),
    inputTokens: Number(row?.['input_tokens'] ?? 0),
    outputTokens: Number(row?.['output_tokens'] ?? 0),
    imageCount: Number(row?.['image_count'] ?? 0),
    searchCount: Number(row?.['search_count'] ?? 0),
    estimatedCostUsd: Math.round(Number(row?.['estimated_cost_usd'] ?? 0) * 10000) / 10000,
  };
}

/** Token totals per credential source for the dashboard split. */
export function usageBySource(input: {
  userId: string;
  startDate?: string;
}): Record<'platform_free' | 'user_byok', UsageTotals> {
  return {
    platform_free: usageTotals({
      userId: input.userId,
      credentialSource: 'platform_free',
      ...(input.startDate !== undefined ? { startDate: input.startDate } : {}),
    }),
    user_byok: usageTotals({
      userId: input.userId,
      credentialSource: 'user_byok',
      ...(input.startDate !== undefined ? { startDate: input.startDate } : {}),
    }),
  };
}

export function usageDailySeries(input: {
  userId: string;
  days: number;
}): Array<{ day: string; prompts: number; input: number; output: number; images: number; searches: number }> {
  return db
    .prepare(
      `SELECT substr(created_at, 1, 10) AS day,
              COUNT(*) AS prompts,
              COALESCE(SUM(input_tokens), 0) AS input,
              COALESCE(SUM(output_tokens), 0) AS output,
              COALESCE(SUM(image_count), 0) AS images,
              COALESCE(SUM(search_count), 0) AS searches
         FROM usage_logs
        WHERE user_id = ? AND created_at >= datetime('now', ?)
        GROUP BY substr(created_at, 1, 10)
        ORDER BY day ASC`,
    )
    .all(input.userId, `-${Math.min(Math.max(input.days, 1), 365)} days`) as unknown as Array<{
    day: string;
    prompts: number;
    input: number;
    output: number;
    images: number;
    searches: number;
  }>;
}

/** Tokens spent in a calendar month, used by the monthly quota. */
export function monthlyTokens(userId: string, startDate: string): number {
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(input_tokens + output_tokens), 0) AS tokens
         FROM usage_logs WHERE user_id = ? AND created_at >= ?`,
    )
    .get(userId, startDate) as { tokens?: number } | undefined;
  return Number(row?.tokens ?? 0);
}

export function monthlyImageCount(userId: string, startDate: string): number {
  const row = db
    .prepare(
      `SELECT COALESCE(SUM(image_count), 0) AS count FROM usage_logs
        WHERE user_id = ? AND created_at >= ?`,
    )
    .get(userId, startDate) as { count?: number } | undefined;
  const generated = db
    .prepare(`SELECT COUNT(*) AS count FROM generated_images WHERE user_id = ? AND created_at >= ?`)
    .get(userId, startDate) as { count?: number } | undefined;
  return Number(row?.count ?? 0) + Number(generated?.count ?? 0);
}

export function uploadedFileStats(userId: string): { count: number; maxBytes: number } {
  const row = db
    .prepare(
      `SELECT COUNT(*) AS count, COALESCE(MAX(size_bytes), 0) AS max_bytes
         FROM uploaded_files WHERE user_id = ?`,
    )
    .get(userId) as { count?: number; max_bytes?: number } | undefined;
  return { count: Number(row?.count ?? 0), maxBytes: Number(row?.max_bytes ?? 0) };
}

export function countUserConversations(userId: string): number {
  return Number(
    (
      db
        .prepare(`SELECT COUNT(*) AS c FROM conversations WHERE user_id = ? AND deleted_at IS NULL`)
        .get(userId) as { c?: number } | undefined
    )?.c ?? 0,
  );
}

export function countUserMessages(userId: string): number {
  return Number(
    (
      db
        .prepare(
          `SELECT COUNT(*) AS c FROM messages m
             JOIN conversations c ON c.id = m.conversation_id
            WHERE c.user_id = ? AND c.deleted_at IS NULL`,
        )
        .get(userId) as { c?: number } | undefined
    )?.c ?? 0,
  );
}

export function getPaymentForUser(id: string, userId: string): PaymentRow | undefined {
  return db
    .prepare(`SELECT * FROM payments WHERE id = ? AND user_id = ?`)
    .get(id, userId) as unknown as PaymentRow | undefined;
}

export function nextInvoiceNumber(now = new Date()): string {
  const stamp = now.toISOString().slice(0, 10).replace(/-/g, '');
  const suffix = Math.floor(Math.random() * 9000 + 1000);
  return `INV-${stamp}-${suffix}`;
}

export function monthlyTokensByModel(
  userId: string,
  startDate: string,
): Array<{ model_identifier: string; tokens: number }> {
  return db
    .prepare(
      `SELECT model_identifier, COALESCE(SUM(input_tokens + output_tokens), 0) AS tokens
         FROM usage_logs WHERE user_id = ? AND created_at >= ?
        GROUP BY model_identifier ORDER BY tokens DESC`,
    )
    .all(userId, startDate) as unknown as Array<{ model_identifier: string; tokens: number }>;
}

export function usageByModel(
  userId: string,
  startDate?: string,
): Array<{
  model_identifier: string;
  credential_source: 'platform_free' | 'user_byok';
  prompts: number;
  input_tokens: number;
  output_tokens: number;
  estimated_cost_usd: number;
}> {
  let sql = `SELECT model_identifier, credential_source, COUNT(*) AS prompts,
                    COALESCE(SUM(input_tokens), 0) AS input_tokens,
                    COALESCE(SUM(output_tokens), 0) AS output_tokens,
                    COALESCE(SUM(estimated_cost_usd), 0) AS estimated_cost_usd
               FROM usage_logs WHERE user_id = ?`;
  const params: SQLInputValue[] = [userId];
  if (startDate !== undefined) {
    sql += ` AND created_at >= ?`;
    params.push(startDate);
  }
  sql += ` GROUP BY model_identifier, credential_source
           ORDER BY input_tokens + output_tokens DESC LIMIT 50`;
  return db.prepare(sql).all(...params) as unknown as Array<{
    model_identifier: string;
    credential_source: 'platform_free' | 'user_byok';
    prompts: number;
    input_tokens: number;
    output_tokens: number;
    estimated_cost_usd: number;
  }>;
}

export function getUserBillingProfile(userId: string): {
  id: string;
  email: string;
  name: string;
} | undefined {
  return db
    .prepare(`SELECT id, email, name FROM users WHERE id = ?`)
    .get(userId) as { id: string; email: string; name: string } | undefined;
}

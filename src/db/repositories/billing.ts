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
}): SubscriptionRow {
  const id = randomUUID();
  db.prepare(
    `INSERT INTO subscriptions
       (id, user_id, plan_tier, billing_cycle, status, current_period_start,
        current_period_end, custom_quotas)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    input.userId,
    input.planTier,
    input.billingCycle,
    input.status ?? 'active',
    input.currentPeriodStart,
    input.currentPeriodEnd,
    JSON.stringify(input.customQuotas ?? {}),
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
    'plan_tier' | 'billing_cycle' | 'status' | 'current_period_start' | 'current_period_end' | 'custom_quotas'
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

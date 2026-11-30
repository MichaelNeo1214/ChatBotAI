/**
 * Invoice rendering (Section 20.2).
 *
 * Payments are recorded locally — no payment provider is connected — so an
 * invoice is a statement of the recorded row, not proof a card was charged.
 * The HTML and PDF share one line model so they cannot disagree.
 */

import type { PaymentRow } from '../../db/repositories/billing.ts';
import { getPlan, type PlanTier } from './plans.ts';

export interface InvoiceInput {
  payment: PaymentRow;
  email: string;
  name: string;
  tier: PlanTier;
  cycle: 'monthly' | 'yearly';
}

function formatAmount(amount: number, currency: string): string {
  return `${currency} ${amount.toFixed(2)}`;
}

function linesOf(input: InvoiceInput): string[] {
  const plan = getPlan(input.tier);
  const label = plan.name === 'Enterprise' ? 'Enterprise plan' : `${plan.name} plan`;
  return [
    `Invoice ${input.payment.invoice_number ?? input.payment.id}`,
    `Billed to: ${input.name} <${input.email}>`,
    `Date: ${input.payment.paid_at ?? input.payment.created_at}`,
    `Status: ${input.payment.status}`,
    '',
    `Description: ${label} (${input.cycle})`,
    `Amount: ${formatAmount(input.payment.amount, input.payment.currency)}`,
    '',
    'This invoice records a subscription entry in ChatBotAI.',
    'No card was charged by this deployment: no payment provider is connected.',
  ];
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function invoiceHtml(input: InvoiceInput): string {
  const plan = getPlan(input.tier);
  const number = input.payment.invoice_number ?? input.payment.id;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Invoice ${escapeHtml(number)}</title>
<style>
  body{font-family:system-ui,-apple-system,Segoe UI,sans-serif;margin:0;padding:2rem;color:#111827;background:#f8fafc}
  main{max-width:720px;margin:0 auto;background:#fff;border:1px solid #e5e7eb;border-radius:14px;padding:2rem}
  h1{margin:0 0 .25rem;font-size:1.5rem}
  .muted{color:#6b7280;font-size:.9rem}
  table{width:100%;border-collapse:collapse;margin:1.5rem 0}
  th,td{text-align:left;padding:.75rem;border-bottom:1px solid #e5e7eb}
  th{font-size:.8rem;text-transform:uppercase;letter-spacing:.04em;color:#6b7280}
  .total{font-weight:700;font-size:1.1rem}
  .badge{display:inline-block;padding:.2rem .6rem;border-radius:999px;background:#ecfdf5;color:#047857;font-size:.8rem}
  @media print{body{background:#fff;padding:0}main{border:0}}
</style></head>
<body><main>
  <h1>ChatBotAI invoice</h1>
  <p class="muted">${escapeHtml(number)}</p>
  <p>Billed to <strong>${escapeHtml(input.name)}</strong><br>${escapeHtml(input.email)}</p>
  <p class="muted">Issued ${escapeHtml(input.payment.paid_at ?? input.payment.created_at)}
    · <span class="badge">${escapeHtml(input.payment.status)}</span></p>
  <table>
    <thead><tr><th>Description</th><th>Cycle</th><th>Amount</th></tr></thead>
    <tbody>
      <tr>
        <td>${escapeHtml(plan.name)} plan</td>
        <td>${escapeHtml(input.cycle)}</td>
        <td>${escapeHtml(formatAmount(input.payment.amount, input.payment.currency))}</td>
      </tr>
      <tr><td colspan="2" class="total">Total</td>
        <td class="total">${escapeHtml(formatAmount(input.payment.amount, input.payment.currency))}</td></tr>
    </tbody>
  </table>
  <p class="muted">No payment provider is connected to this deployment; this invoice records the
  subscription entry stored in your account. Nothing was charged automatically.</p>
</main></body></html>`;
}

function pdfEscape(value: string): string {
  return value
    .replace(/[^\x20-\x7e]/g, '?')
    .replace(/\\/g, '\\\\')
    .replace(/\(/g, '\\(')
    .replace(/\)/g, '\\)');
}

/** A small, dependency-free single-page PDF containing the invoice lines. */
export function invoicePdf(input: InvoiceInput): Buffer {
  const lines = linesOf(input);
  const text = [
    'BT',
    '/F1 14 Tf',
    '50 790 Td',
    `(${pdfEscape('ChatBotAI invoice')}) Tj`,
    '/F1 10 Tf',
    '0 -28 Td',
    ...lines.flatMap((line) => [`(${pdfEscape(line)}) Tj`, '0 -16 Td']),
    'ET',
  ].join('\n');

  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 5 0 R >> >> /Contents 4 0 R >>',
    `<< /Length ${Buffer.byteLength(text, 'latin1')} >>\nstream\n${text}\nendstream`,
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];

  let output = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, index) => {
    offsets.push(Buffer.byteLength(output, 'latin1'));
    output += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });

  const xrefOffset = Buffer.byteLength(output, 'latin1');
  output += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) {
    output += `${offset.toString().padStart(10, '0')} 00000 n \n`;
  }
  output += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  return Buffer.from(output, 'latin1');
}

export { linesOf };

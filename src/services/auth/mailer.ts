/**
 * Password-reset email delivery.
 *
 * SMTP through `nodemailer`, which works with any free relay a small project
 * can use: a Gmail app password, Brevo's free tier, Resend's SMTP bridge, or a
 * local MailHog during development. When SMTP is not configured the message is
 * not silently dropped — the reset link is printed to stdout and returned to
 * the caller, so the whole flow stays testable without paid infrastructure.
 */
import { createTransport } from 'nodemailer';
import { publicOrigin } from '../email.ts';

/** The subset of a nodemailer transporter this module needs (the test seam). */
export interface MailTransport {
  sendMail(options: Record<string, unknown>): Promise<unknown>;
}

export interface ResetMailInput {
  to: string;
  name?: string;
  resetUrl: string;
  expiresMinutes: number;
}

export interface ResetDelivery {
  delivered: boolean;
  transport: 'smtp' | 'stdout';
  /** Present only when nothing was actually emailed. */
  previewUrl?: string;
}

export interface SmtpMailSettings {
  host: string;
  port: number;
  secure: boolean;
  user: string;
  pass: string;
  from: string;
}

function env(name: string): string {
  return (process.env[name] ?? '').trim();
}

/**
 * The configured relay, or null when mail must fall back to stdout.
 *
 * Both a user and a password are required: an anonymous relay that happens to
 * be reachable would otherwise be used for authentication mail, which is a
 * deliverability and abuse problem rather than a convenience.
 */
export function smtpMailSettings(): SmtpMailSettings | null {
  const host = env('SMTP_HOST');
  const user = env('SMTP_USER');
  const pass = env('SMTP_PASS');
  if (host === '' || user === '' || pass === '') return null;

  const port = Number.parseInt(env('SMTP_PORT') || '465', 10);
  const secure = env('SMTP_SECURE') === '' ? port === 465 : env('SMTP_SECURE') !== 'false';
  return {
    host,
    port: Number.isFinite(port) ? port : 465,
    secure,
    user,
    pass,
    from: env('SMTP_FROM') || user,
  };
}

export function mailConfigured(): boolean {
  return smtpMailSettings() !== null;
}

/** The page that hosts the "set a new password" view. */
export function resetPageUrl(): string {
  return `${publicOrigin()}/components/auth/signup.html`;
}

/** A clickable reset link carrying the single-use token. */
export function resetLink(rawToken: string): string {
  return `${resetPageUrl()}?reset_token=${encodeURIComponent(rawToken)}`;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function resetBodies(input: ResetMailInput): { subject: string; text: string; html: string } {
  const greeting = input.name !== undefined && input.name.trim() !== '' ? `Hi ${input.name.trim()},` : 'Hi,';
  const subject = 'Reset your ChatBotAI password';
  const text = [
    greeting,
    '',
    'Someone asked to reset the password for your ChatBotAI account.',
    `Open this link within ${input.expiresMinutes} minutes to set a new password:`,
    '',
    input.resetUrl,
    '',
    'The link can be used once. If you did not ask for this, you can ignore this email — your password will not change.',
    '',
    'ChatBotAI',
  ].join('\n');

  const html = `<!doctype html>
<html lang="en"><body style="margin:0;padding:24px;background:#f5f5f5;font-family:-apple-system,Segoe UI,sans-serif;color:#111">
  <div style="max-width:520px;margin:0 auto;background:#fff;border:1px solid #e5e5e5;border-radius:12px;padding:28px">
    <h1 style="margin:0 0 12px;font-size:18px">Reset your password</h1>
    <p style="margin:0 0 12px;font-size:14px;line-height:1.6">${escapeHtml(greeting)}</p>
    <p style="margin:0 0 18px;font-size:14px;line-height:1.6">Someone asked to reset the password for your ChatBotAI account. This link expires in ${input.expiresMinutes} minutes and can be used once.</p>
    <p style="margin:0 0 20px"><a href="${escapeHtml(input.resetUrl)}" style="display:inline-block;background:#111;color:#fff;text-decoration:none;padding:10px 18px;border-radius:8px;font-size:14px">Set a new password</a></p>
    <p style="margin:0 0 8px;font-size:12px;color:#666;word-break:break-all">${escapeHtml(input.resetUrl)}</p>
    <p style="margin:16px 0 0;font-size:12px;color:#666;line-height:1.6">If you did not ask for this, ignore this email — your password will not change.</p>
  </div>
</body></html>`;

  return { subject, text, html };
}

/**
 * Sends the reset message.
 *
 * `transport` is passed by tests; production builds one from the SMTP settings.
 * With no relay configured the link is written to stdout, which is what makes
 * a local or preview deployment usable end to end without an email account.
 */
export async function sendPasswordResetEmail(
  input: ResetMailInput,
  transport?: MailTransport,
): Promise<ResetDelivery> {
  const bodies = resetBodies(input);
  const settings = smtpMailSettings();

  if (transport === undefined && settings === null) {
    console.log(
      `[auth] SMTP is not configured — password reset link for ${input.to} (valid ${input.expiresMinutes} minutes): ${input.resetUrl}`,
    );
    return { delivered: false, transport: 'stdout', previewUrl: input.resetUrl };
  }

  const sender: MailTransport =
    transport ??
    createTransport({
      host: settings!.host,
      port: settings!.port,
      secure: settings!.secure,
      auth: { user: settings!.user, pass: settings!.pass },
    });

  await sender.sendMail({
    from: settings?.from ?? 'no-reply@chatbotai.local',
    to: input.to,
    subject: bodies.subject,
    text: bodies.text,
    html: bodies.html,
  });

  return { delivered: true, transport: 'smtp' };
}

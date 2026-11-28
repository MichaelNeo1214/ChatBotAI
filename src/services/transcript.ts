/**
 * Conversation export and import.
 *
 * Export is offered in five formats: `json` keeps the full message tree, while
 * `markdown`, `txt`, `html` and `pdf` render the reader's branch as a document.
 *
 * Import accepts a JSON transcript (this app's own shape, or a plain
 * `{ title, messages }` object) or a Markdown/plain-text transcript with
 * `User` / `Assistant` headings. Everything is untrusted input and is bounded
 * before it reaches the database.
 */

import { buildPdf } from './pdf.ts';
import { buildDocx } from './files/docx.ts';

export const EXPORT_FORMATS = ['json', 'markdown', 'txt', 'html', 'pdf', 'docx', 'csv'] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

const MAX_IMPORT_MESSAGES = 500;
const MAX_IMPORT_CONTENT = 200_000;

export interface TranscriptMessage {
  id: string;
  parent_message_id: string | null;
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string;
  status: string;
  model_identifier: string | null;
  created_at: string;
}

export interface Transcript {
  title: string;
  createdAt: string;
  /** The branch the reader is on, root → leaf. */
  messages: TranscriptMessage[];
}

export interface ExportResult {
  body: Buffer;
  contentType: string;
  extension: string;
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function roleLabel(role: string): string {
  if (role === 'user') return 'User';
  if (role === 'assistant') return 'Assistant';
  if (role === 'system') return 'System';
  return 'Tool';
}

/** Renders one branch of a conversation in the requested format. */
export function exportTranscript(format: ExportFormat, transcript: Transcript): ExportResult {
  const { title, createdAt, messages } = transcript;

  switch (format) {
    case 'json': {
      const payload = {
        format: 'chatbotai-transcript',
        version: 1,
        conversation: { title, created_at: createdAt },
        messages: messages.map((message) => ({
          id: message.id,
          parent_message_id: message.parent_message_id,
          role: message.role,
          content: message.content,
          status: message.status,
          model_identifier: message.model_identifier,
          created_at: message.created_at,
        })),
      };
      return {
        body: Buffer.from(`${JSON.stringify(payload, null, 2)}\n`, 'utf8'),
        contentType: 'application/json; charset=utf-8',
        extension: 'json',
      };
    }

    case 'markdown': {
      const lines = [`# ${title}`, ''];
      for (const message of messages) {
        lines.push(`## ${roleLabel(message.role)}`, '', message.content, '');
      }
      return {
        body: Buffer.from(lines.join('\n'), 'utf8'),
        contentType: 'text/markdown; charset=utf-8',
        extension: 'md',
      };
    }

    case 'txt': {
      const lines = [title, '='.repeat(Math.min(title.length, 60)), ''];
      for (const message of messages) {
        lines.push(`[${roleLabel(message.role)}]`, message.content, '');
      }
      return {
        body: Buffer.from(lines.join('\n'), 'utf8'),
        contentType: 'text/plain; charset=utf-8',
        extension: 'txt',
      };
    }

    case 'html': {
      const blocks = messages
        .map(
          (message) =>
            `<section class="${message.role}">` +
            `<h2>${escapeHtml(roleLabel(message.role))}</h2>` +
            `<pre>${escapeHtml(message.content)}</pre>` +
            `</section>`,
        )
        .join('\n');

      const document =
        '<!doctype html>\n<html lang="en">\n<head>\n<meta charset="utf-8">\n' +
        `<title>${escapeHtml(title)}</title>\n` +
        '<style>body{font:16px/1.6 system-ui,sans-serif;max-width:820px;margin:2rem auto;padding:0 1rem;color:#111}' +
        'section{border-top:1px solid #ddd;padding:1rem 0}pre{white-space:pre-wrap;font-family:inherit;margin:0}' +
        'h2{font-size:.8rem;text-transform:uppercase;letter-spacing:.08em;color:#666}</style>\n' +
        `</head>\n<body>\n<h1>${escapeHtml(title)}</h1>\n${blocks}\n</body>\n</html>\n`;

      return {
        body: Buffer.from(document, 'utf8'),
        contentType: 'text/html; charset=utf-8',
        extension: 'html',
      };
    }

    case 'pdf': {
      const sections = messages.map((message) => ({
        heading: roleLabel(message.role),
        body: message.content,
      }));
      return {
        body: buildPdf(title, sections),
        contentType: 'application/pdf',
        extension: 'pdf',
      };
    }

    case 'docx': {
      const sections = messages.map((message) => ({
        heading: `${roleLabel(message.role)} · ${message.created_at}`,
        paragraphs: [message.content],
      }));
      return {
        body: buildDocx(title, [
          { heading: 'Conversation', paragraphs: [`Created ${createdAt}`] },
          ...sections,
        ]),
        contentType:
          'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        extension: 'docx',
      };
    }

    case 'csv': {
      // RFC 4180 quoting, with a BOM so Excel reads UTF-8 correctly.
      const cell = (value: string): string => `"${value.replace(/"/g, '""')}"`;
      const rows = [
        ['conversation', 'role', 'created_at', 'model', 'content'].map(cell).join(','),
      ];
      for (const message of messages) {
        rows.push(
          [
            title,
            message.role,
            message.created_at,
            message.model_identifier ?? '',
            message.content,
          ]
            .map(cell)
            .join(','),
        );
      }
      return {
        body: Buffer.from(`\uFEFF${rows.join('\r\n')}\r\n`, 'utf8'),
        contentType: 'text/csv; charset=utf-8',
        extension: 'csv',
      };
    }
  }
}

export function isExportFormat(value: string): value is ExportFormat {
  return (EXPORT_FORMATS as readonly string[]).includes(value);
}

// ---------------------------------------------------------------------------
// Import
// ---------------------------------------------------------------------------

export interface ImportedMessage {
  role: 'user' | 'assistant' | 'system';
  content: string;
}

export interface ImportedConversation {
  title?: string;
  messages: ImportedMessage[];
}

export interface ImportResult {
  ok: boolean;
  value?: ImportedConversation;
  error?: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

function readMessages(raw: unknown): ImportResult {
  if (!Array.isArray(raw)) {
    return { ok: false, error: '"messages" must be an array.' };
  }
  if (raw.length > MAX_IMPORT_MESSAGES) {
    return { ok: false, error: `At most ${MAX_IMPORT_MESSAGES} messages can be imported at once.` };
  }

  const messages: ImportedMessage[] = [];
  for (const [index, entry] of raw.entries()) {
    const record = asRecord(entry);
    if (record === undefined) {
      return { ok: false, error: `messages[${index}] must be an object.` };
    }

    const role = record.role;
    if (role !== 'user' && role !== 'assistant' && role !== 'system') {
      return { ok: false, error: `messages[${index}].role must be user, assistant or system.` };
    }

    const content = record.content;
    if (typeof content !== 'string' || content.trim() === '') {
      return { ok: false, error: `messages[${index}].content must be a non-empty string.` };
    }
    if (content.length > MAX_IMPORT_CONTENT) {
      return {
        ok: false,
        error: `messages[${index}].content must be at most ${MAX_IMPORT_CONTENT} characters.`,
      };
    }

    messages.push({ role, content });
  }

  if (messages.length === 0) {
    return { ok: false, error: 'At least one message is required.' };
  }
  return { ok: true, value: { messages } };
}

/** Parses `## User` / `## Assistant` sections out of a Markdown transcript. */
function parseMarkdownTranscript(raw: string): ImportResult {
  const lines = raw.split(/\r?\n/);
  let title: string | undefined;
  const messages: ImportedMessage[] = [];
  let current: ImportedMessage | undefined;

  const headingPattern = /^#{1,3}\s*(user|assistant|system)\s*:?\s*$/i;

  for (const line of lines) {
    const heading = headingPattern.exec(line.trim());
    if (heading !== null) {
      const role = (heading[1] ?? '').toLowerCase() as ImportedMessage['role'];
      current = { role, content: '' };
      messages.push(current);
      continue;
    }

    if (title === undefined && /^#\s+/.test(line)) {
      title = line.replace(/^#\s+/, '').trim();
      continue;
    }

    if (current !== undefined) {
      current.content += `${line}\n`;
    }
  }

  const cleaned = messages
    .map((message) => ({ role: message.role, content: message.content.trim() }))
    .filter((message) => message.content !== '');

  if (cleaned.length === 0) {
    return {
      ok: false,
      error:
        'Could not find any messages. Use "## User" / "## Assistant" headings, or send a JSON transcript.',
    };
  }
  if (cleaned.length > MAX_IMPORT_MESSAGES) {
    return { ok: false, error: `At most ${MAX_IMPORT_MESSAGES} messages can be imported at once.` };
  }

  return { ok: true, value: { ...(title !== undefined ? { title } : {}), messages: cleaned } };
}

/**
 * Accepts this app's JSON export, a plain `{ title, messages }` object, or a
 * Markdown/text transcript in the `content` field.
 */
export function parseImport(body: unknown): ImportResult {
  const record = asRecord(body);
  if (record === undefined) {
    return { ok: false, error: 'Import body must be a JSON object.' };
  }

  const conversation = asRecord(record.conversation);
  const rawMessages = record.messages ?? conversation?.messages;

  if (rawMessages !== undefined) {
    const parsed = readMessages(rawMessages);
    if (!parsed.ok || parsed.value === undefined) return parsed;

    const rawTitle = record.title ?? conversation?.title;
    const title = typeof rawTitle === 'string' && rawTitle.trim() !== '' ? rawTitle.trim() : undefined;
    return { ok: true, value: { ...(title !== undefined ? { title } : {}), messages: parsed.value.messages } };
  }

  if (typeof record.content === 'string') {
    return parseMarkdownTranscript(record.content);
  }

  return {
    ok: false,
    error: 'Send either "messages" (JSON) or "content" (Markdown/text transcript).',
  };
}

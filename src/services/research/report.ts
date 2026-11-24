/**
 * Research report export.
 *
 * The report is stored as Markdown, which is the canonical form; PDF and DOCX
 * are renderings of it. Both renderers take the same parsed sections, so the
 * two exports cannot drift apart.
 */

import { buildDocx } from '../files/docx.ts';
import { buildPdf } from '../pdf.ts';

export type ReportFormat = 'markdown' | 'pdf' | 'docx';

export const REPORT_FORMATS: readonly ReportFormat[] = ['markdown', 'pdf', 'docx'];

export interface ReportSection {
  heading?: string;
  paragraphs: string[];
}

export interface ReportInput {
  title: string;
  markdown: string;
  createdAt?: string;
  question?: string;
}

export interface ReportExport {
  body: Buffer;
  contentType: string;
  extension: string;
}

export function isReportFormat(value: unknown): value is ReportFormat {
  return typeof value === 'string' && (REPORT_FORMATS as readonly string[]).includes(value);
}

/**
 * Splits Markdown into sections: `#` becomes the document title, `##` starts a
 * section, and everything else is paragraph text. List items keep their `- ` so
 * the DOCX and PDF bodies read like the Markdown.
 */
export function reportSections(markdown: string): ReportSection[] {
  const sections: ReportSection[] = [];
  let current: ReportSection = { paragraphs: [] };

  for (const rawLine of markdown.replace(/\r\n?/g, '\n').split('\n')) {
    const line = rawLine.trimEnd();

    const levelTwo = /^##\s+(.*)$/.exec(line);
    if (levelTwo !== null) {
      if (current.heading !== undefined || current.paragraphs.length > 0) sections.push(current);
      current = { heading: (levelTwo[1] ?? '').trim(), paragraphs: [] };
      continue;
    }

    if (/^#\s+/.test(line)) continue; // the title is passed separately

    if (line.trim() === '') {
      continue;
    }

    current.paragraphs.push(line.trim());
  }

  if (current.heading !== undefined || current.paragraphs.length > 0) sections.push(current);
  return sections;
}

/** Plain-text rendering used by the PDF writer (which has no Markdown). */
function plain(paragraph: string): string {
  return paragraph
    .replace(/^[-*]\s+/, '• ')
    .replace(/\*\*(.+?)\*\*/g, '$1')
    .replace(/__(.+?)__/g, '$1')
    .replace(/`([^`]+)`/g, '$1');
}

export function exportResearchReport(format: ReportFormat, input: ReportInput): ReportExport {
  const sections = reportSections(input.markdown);
  const stamp = input.createdAt ?? new Date().toISOString();

  if (format === 'markdown') {
    const header = `# ${input.title}\n\n_Generated ${stamp}_\n\n`;
    // Only skip the header when the document already opens with this exact
    // title; a report whose own H1 says "Research report" still needs the
    // question as its title.
    const firstLine = (input.markdown.split('\n')[0] ?? '').trim();
    const body = firstLine === `# ${input.title}`.trim() ? input.markdown : `${header}${input.markdown}`;
    return {
      body: Buffer.from(body, 'utf8'),
      contentType: 'text/markdown; charset=utf-8',
      extension: 'md',
    };
  }

  if (format === 'pdf') {
    const pdfSections = [
      { heading: 'Question', body: input.question ?? '' },
      ...sections.map((section) => ({
        ...(section.heading !== undefined ? { heading: section.heading } : {}),
        body: section.paragraphs.map(plain).join('\n'),
      })),
    ].filter((section) => section.body.trim() !== '' || section.heading !== undefined);

    return {
      body: buildPdf(input.title, pdfSections),
      contentType: 'application/pdf',
      extension: 'pdf',
    };
  }

  const docx = buildDocx(input.title, [
    ...(input.question !== undefined ? [{ heading: 'Question', paragraphs: [input.question] }] : []),
    ...sections.map((section) => ({
      ...(section.heading !== undefined ? { heading: section.heading } : {}),
      paragraphs: section.paragraphs.map(plain),
    })),
  ]);

  return {
    body: docx,
    contentType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
    extension: 'docx',
  };
}

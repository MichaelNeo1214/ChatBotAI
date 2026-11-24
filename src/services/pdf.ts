/**
 * A deliberately small PDF writer for conversation export.
 *
 * It produces a valid PDF 1.4 (Helvetica, A4, automatic pagination) rather than
 * shelling out to a headless browser or pulling in a rendering dependency. Text
 * is encoded as WinAnsi (Latin-1); characters outside that set are replaced with
 * `?` because standard PDF fonts have no glyphs for them.
 */

const PAGE_WIDTH = 595;
const PAGE_HEIGHT = 842;
const MARGIN = 56;
const LINE_HEIGHT = 14;
const FONT_SIZE = 10;
const MAX_CHARS_PER_LINE = 92;

/** Encodes a string for Helvetica/WinAnsi, dropping what the font cannot show. */
function toWinAnsi(value: string): string {
  let out = '';
  for (const char of value) {
    const code = char.codePointAt(0) ?? 63;
    if (code === 0x09) {
      out += '    ';
    } else if (code === 0x0a || code === 0x0d) {
      out += ' ';
    } else if (code >= 0x20 && code <= 0x7e) {
      out += char;
    } else if (code >= 0xa0 && code <= 0xff) {
      out += char;
    } else if (code === 0x2013 || code === 0x2014) {
      out += '-';
    } else if (code >= 0x2018 && code <= 0x201d) {
      out += "'";
    } else if (code === 0x2026) {
      out += '...';
    } else {
      out += '?';
    }
  }
  return out;
}

/** Escapes the three characters that are special inside a PDF string literal. */
function escapePdfText(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\(/g, '\\(').replace(/\)/g, '\\)');
}

/** Greedy wrap on characters; PDF fonts are not measured here on purpose. */
function wrap(line: string): string[] {
  const text = line.replace(/\t/g, '    ');
  if (text.length <= MAX_CHARS_PER_LINE) return [text];

  const out: string[] = [];
  let rest = text;
  while (rest.length > MAX_CHARS_PER_LINE) {
    const window = rest.slice(0, MAX_CHARS_PER_LINE + 1);
    const breakAt = window.lastIndexOf(' ');
    const cut = breakAt > 0 ? breakAt : MAX_CHARS_PER_LINE;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^ +/, '');
  }
  if (rest !== '') out.push(rest);
  return out;
}

export interface PdfSection {
  heading?: string;
  body: string;
}

/** Flattens the sections into wrapped display lines. */
function toLines(title: string, sections: PdfSection[]): string[] {
  const lines: string[] = [];
  for (const line of wrap(toWinAnsi(title))) lines.push(line);
  lines.push('');

  for (const section of sections) {
    if (section.heading !== undefined && section.heading !== '') {
      lines.push(...wrap(toWinAnsi(section.heading)));
    }
    for (const paragraph of toWinAnsi(section.body).split(/\r?\n/)) {
      lines.push(...wrap(paragraph));
    }
    lines.push('');
  }
  return lines;
}

/**
 * Builds a PDF document with one text line per row.
 *
 * Pagination is a straight line count: every page shows the same number of
 * lines, so no page can overflow the A4 media box.
 */
export function buildPdf(title: string, sections: PdfSection[]): Buffer {
  const lines = toLines(title, sections);
  const linesPerPage = Math.floor((PAGE_HEIGHT - MARGIN * 2) / LINE_HEIGHT);
  const pageCount = Math.max(1, Math.ceil(lines.length / linesPerPage));

  const pages: string[][] = [];
  for (let index = 0; index < pageCount; index += 1) {
    pages.push(lines.slice(index * linesPerPage, (index + 1) * linesPerPage));
  }

  const objects: string[] = [];
  const pageObjectIds: number[] = [];

  // 1 = Catalog, 2 = Pages, then two objects per page, then the font.
  const firstPageObject = 3;
  for (let index = 0; index < pageCount; index += 1) {
    pageObjectIds.push(firstPageObject + index * 2);
  }
  const fontObjectId = firstPageObject + pageCount * 2;

  objects.push('<< /Type /Catalog /Pages 2 0 R >>');
  objects.push(
    `<< /Type /Pages /Kids [${pageObjectIds.map((id) => `${id} 0 R`).join(' ')}] /Count ${pageCount} >>`,
  );

  pages.forEach((pageLines, index) => {
    const pageId = pageObjectIds[index] as number;
    const contentId = pageId + 1;

    objects.push(
      `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${PAGE_WIDTH} ${PAGE_HEIGHT}] ` +
        `/Resources << /Font << /F1 ${fontObjectId} 0 R >> >> /Contents ${contentId} 0 R >>`,
    );

    const commands: string[] = ['BT', `/F1 ${FONT_SIZE} Tf`, `${LINE_HEIGHT} TL`, `1 0 0 1 ${MARGIN} ${PAGE_HEIGHT - MARGIN} Tm`];
    for (const line of pageLines) {
      commands.push(`(${escapePdfText(line)}) Tj`);
      commands.push('T*');
    }
    commands.push('ET');

    const stream = commands.join('\n');
    objects.push(
      `<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`,
    );
  });

  objects.push(
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>',
  );

  let pdf = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((body, index) => {
    offsets.push(Buffer.byteLength(pdf, 'latin1'));
    pdf += `${index + 1} 0 obj\n${body}\nendobj\n`;
  });

  const xrefOffset = Buffer.byteLength(pdf, 'latin1');
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets) {
    pdf += `${String(offset).padStart(10, '0')} 00000 n \n`;
  }
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`;

  return Buffer.from(pdf, 'latin1');
}

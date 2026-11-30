/**
 * Server-side tool execution (Sections 14.1 and 14.2).
 *
 * Every tool here runs locally and deterministically, except the two that
 * genuinely need the network (`web_search`, `url_reader`), and those surface a
 * failed result rather than throwing, so one unavailable provider does not fail
 * an agent run. Tools marked `client` in the registry are handled by their own
 * route in the browser and are refused here with a clear explanation.
 */

import { buildDocx } from '../files/docx.ts';
import { buildPptx, type SlideSpec } from '../files/pptx.ts';
import { buildXlsx } from '../files/xlsx-write.ts';
import { buildPdf } from '../pdf.ts';
import { runPythonInSandbox } from '../sandbox/python-runner.ts';
import { readUrl } from '../search/url-reader.ts';
import { searchWeb } from '../search/web-search.ts';
import { buildDefaultCharts, type ChartConfig, type ChartType, CHART_TYPES } from '../data/charts.ts';
import {
  aggregateTable,
  analyseTrend,
  applyOperations,
  compareGroups,
  parseTable,
  profileTable,
  tableToCsv,
  tableToJson,
  type AnalysisOperations,
  type Table,
} from '../data/table.ts';
import { getToolDefinition, type ToolKey } from './registry.ts';

export interface ToolArtifact {
  filename: string;
  mimeType: string;
  data: Buffer;
}

export interface ToolExecution {
  ok: boolean;
  toolKey: string;
  result: Record<string, unknown>;
  artifact?: ToolArtifact;
  error?: string;
  durationMs: number;
}

export interface ToolContext {
  userId: string;
  timeoutMs?: number;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asString(value: unknown, fallback = ''): string {
  return typeof value === 'string' ? value : fallback;
}

function asNumber(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function asStringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((entry): entry is string => typeof entry === 'string') : [];
}

function safeFileName(value: string, fallback: string): string {
  const cleaned = value
    .trim()
    .replace(/[^a-zA-Z0-9-_ ]+/g, '')
    .replace(/\s+/g, '-')
    .slice(0, 60);
  return cleaned === '' ? fallback : cleaned;
}

// ---------------------------------------------------------------------------
// Calculator (no eval)
// ---------------------------------------------------------------------------

class CalculatorError extends Error {}

/** Recursive-descent arithmetic: + - * / % ^, parentheses, unary signs. */
export function evaluateExpression(source: string): number {
  let at = 0;
  const input = source.replace(/,/g, '').replace(/\s+/g, '');

  const peek = (): string => input[at] ?? '';
  const eat = (char: string): boolean => {
    if (peek() === char) {
      at += 1;
      return true;
    }
    return false;
  };

  const parseNumber = (): number => {
    const match = /^\d*\.?\d+(?:[eE][+-]?\d+)?/.exec(input.slice(at));
    if (match === null) throw new CalculatorError(`Expected a number at position ${at + 1}`);
    at += match[0].length;
    return Number(match[0]);
  };

  const parsePrimary = (): number => {
    if (eat('(')) {
      const value = parseExpression();
      if (!eat(')')) throw new CalculatorError('Missing closing parenthesis');
      return value;
    }
    if (eat('-')) return -parsePrimary();
    if (eat('+')) return parsePrimary();
    return parseNumber();
  };

  const parsePower = (): number => {
    const base = parsePrimary();
    if (eat('^')) return base ** parsePower();
    return base;
  };

  const parseTerm = (): number => {
    let value = parsePower();
    for (;;) {
      if (eat('*')) value *= parsePower();
      else if (eat('/')) {
        const divisor = parsePower();
        if (divisor === 0) throw new CalculatorError('Division by zero');
        value /= divisor;
      } else if (eat('%')) {
        const divisor = parsePower();
        if (divisor === 0) throw new CalculatorError('Division by zero');
        value %= divisor;
      } else break;
    }
    return value;
  };

  function parseExpression(): number {
    let value = parseTerm();
    for (;;) {
      if (eat('+')) value += parseTerm();
      else if (eat('-')) value -= parseTerm();
      else break;
    }
    return value;
  }

  if (input === '') throw new CalculatorError('The expression is empty');
  const result = parseExpression();
  if (at !== input.length) throw new CalculatorError(`Unexpected "${input.slice(at)}"`);
  if (!Number.isFinite(result)) throw new CalculatorError('The result is not a finite number');
  return result;
}

// ---------------------------------------------------------------------------
// Summarizer
// ---------------------------------------------------------------------------

const STOP_WORDS = new Set([
  'the', 'a', 'an', 'and', 'or', 'but', 'if', 'then', 'than', 'that', 'this', 'these', 'those',
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'to', 'of', 'in', 'on', 'for', 'with', 'as',
  'by', 'at', 'from', 'it', 'its', 'we', 'you', 'they', 'he', 'she', 'i', 'not', 'no', 'so',
  'dan', 'yang', 'untuk', 'dengan', 'pada', 'adalah', 'ini', 'itu', 'atau', 'juga', 'dari',
]);

function sentences(text: string): string[] {
  return text
    .replace(/\s+/g, ' ')
    .split(/(?<=[.!?])\s+(?=[A-Z0-9"'“])/u)
    .map((sentence) => sentence.trim())
    .filter((sentence) => sentence.length > 0);
}

function words(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{N}']+/gu) ?? []).filter(
    (word) => word.length > 2 && !STOP_WORDS.has(word),
  );
}

export function summarizeText(text: string, maxSentences = 5): { summary: string; sentences: string[]; keyTerms: string[] } {
  const all = sentences(text);
  if (all.length === 0) return { summary: text.trim(), sentences: [], keyTerms: [] };

  const frequency = new Map<string, number>();
  for (const word of words(text)) frequency.set(word, (frequency.get(word) ?? 0) + 1);

  const scored = all.map((sentence, index) => {
    const score = words(sentence).reduce((total, word) => total + (frequency.get(word) ?? 0), 0);
    return { sentence, index, score: score / Math.max(1, Math.sqrt(words(sentence).length)) };
  });

  const chosen = [...scored]
    .sort((a, b) => b.score - a.score)
    .slice(0, Math.min(Math.max(maxSentences, 1), 12))
    .sort((a, b) => a.index - b.index);

  const keyTerms = [...frequency.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, 10)
    .map(([term]) => term);

  return { summary: chosen.map((entry) => entry.sentence).join(' '), sentences: chosen.map((entry) => entry.sentence), keyTerms };
}

// ---------------------------------------------------------------------------
// Translator
// ---------------------------------------------------------------------------

const GLOSSARY: ReadonlyArray<[string, string]> = [
  ['hello', 'halo'], ['good morning', 'selamat pagi'], ['good night', 'selamat malam'],
  ['thank you', 'terima kasih'], ['please', 'tolong'], ['sorry', 'maaf'], ['yes', 'ya'], ['no', 'tidak'],
  ['help', 'bantuan'], ['file', 'berkas'], ['document', 'dokumen'], ['project', 'proyek'],
  ['image', 'gambar'], ['chat', 'obrolan'], ['search', 'pencarian'], ['summary', 'ringkasan'],
  ['report', 'laporan'], ['data', 'data'], ['analysis', 'analisis'], ['meeting', 'rapat'],
  ['team', 'tim'], ['user', 'pengguna'], ['account', 'akun'], ['settings', 'pengaturan'],
  ['today', 'hari ini'], ['tomorrow', 'besok'], ['yesterday', 'kemarin'], ['now', 'sekarang'],
  ['and', 'dan'], ['or', 'atau'], ['with', 'dengan'], ['without', 'tanpa'], ['from', 'dari'],
  ['to', 'ke'], ['in', 'di'], ['on', 'pada'], ['for', 'untuk'], ['because', 'karena'],
  ['fast', 'cepat'], ['slow', 'lambat'], ['big', 'besar'], ['small', 'kecil'], ['new', 'baru'],
  ['old', 'lama'], ['good', 'baik'], ['bad', 'buruk'], ['important', 'penting'], ['free', 'gratis'],
];

const REVERSE_GLOSSARY = new Map(GLOSSARY.map(([english, indonesian]) => [indonesian, english]));

function translateWords(text: string, dictionary: ReadonlyMap<string, string>): { text: string; replaced: number } {
  let replaced = 0;
  const translated = text.replace(/[\p{L}']+/gu, (word) => {
    const match = dictionary.get(word.toLowerCase());
    if (match === undefined) return word;
    replaced += 1;
    if (word[0] === word[0]?.toUpperCase()) return match[0]?.toUpperCase() + match.slice(1);
    return match;
  });
  return { text: translated, replaced };
}

export function translateText(
  text: string,
  targetLanguage: string,
): { translation: string; targetLanguage: string; engine: string; replacedWords: number } {
  const target = targetLanguage.trim().toLowerCase();
  const indonesian = target === 'id' || target === 'indonesian' || target === 'indonesia';
  const english = target === 'en' || target === 'english' || target === 'inggris';

  if (indonesian) {
    const result = translateWords(text, new Map(GLOSSARY));
    return { translation: result.text, targetLanguage: 'id', engine: 'local-glossary', replacedWords: result.replaced };
  }
  if (english) {
    const result = translateWords(text, REVERSE_GLOSSARY);
    return { translation: result.text, targetLanguage: 'en', engine: 'local-glossary', replacedWords: result.replaced };
  }
  // An unsupported pair is returned unchanged and labelled, never invented.
  return { translation: text, targetLanguage: target, engine: 'passthrough', replacedWords: 0 };
}

// ---------------------------------------------------------------------------
// Diagram generators
// ---------------------------------------------------------------------------

function stepsFrom(input: Record<string, unknown>): string[] {
  const explicit = asStringArray(input['steps']);
  if (explicit.length > 0) return explicit.slice(0, 24);
  const text = asString(input['text']);
  if (text.trim() === '') return [];
  return text
    .split(/\r?\n|(?:->|→)|;/)
    .map((line) => line.replace(/^\s*(?:\d+[.)]|[-*])\s*/, '').trim())
    .filter((line) => line !== '')
    .slice(0, 24);
}

export function buildMermaid(input: Record<string, unknown>): { mermaid: string; nodes: number } {
  const title = asString(input['title'], 'Diagram');
  const steps = stepsFrom(input);
  const direction = asString(input['direction'], 'TD') === 'LR' ? 'LR' : 'TD';
  const lines = [`flowchart ${direction}`];
  lines.push(`  start([${title.replace(/[[\]()]/g, '')}])`);
  let previous = 'start';
  steps.forEach((step, index) => {
    const id = `s${index + 1}`;
    const label = step.replace(/["\n]/g, ' ').slice(0, 80);
    lines.push(`  ${id}["${label}"]`);
    lines.push(`  ${previous} --> ${id}`);
    previous = id;
  });
  if (steps.length === 0) lines.push(`  start --> done(["Done"])`);
  else lines.push(`  ${previous} --> finish(["Done"])`);
  return { mermaid: lines.join('\n'), nodes: steps.length + 2 };
}

export interface DiagramNode {
  id: string;
  label: string;
  kind: 'start' | 'step' | 'decision' | 'end';
}

export interface DiagramEdge {
  from: string;
  to: string;
  label?: string;
}

export function buildDiagram(input: Record<string, unknown>): {
  nodes: DiagramNode[];
  edges: DiagramEdge[];
  mermaid: string;
} {
  const title = asString(input['title'], 'Process');
  const steps = stepsFrom(input);
  const nodes: DiagramNode[] = [{ id: 'start', label: title, kind: 'start' }];
  const edges: DiagramEdge[] = [];

  let previous = 'start';
  steps.forEach((step, index) => {
    const id = `step_${index + 1}`;
    nodes.push({ id, label: step, kind: 'step' });
    edges.push({ from: previous, to: id });
    previous = id;
  });
  nodes.push({ id: 'end', label: 'Done', kind: 'end' });
  edges.push({ from: previous, to: 'end' });

  const mermaid = [
    'flowchart TD',
    ...nodes.map((node) =>
      node.kind === 'decision' ? `  ${node.id}{${node.label}}` : node.kind === 'start' || node.kind === 'end' ? `  ${node.id}([${node.label}])` : `  ${node.id}[${node.label}]`,
    ),
    ...edges.map((edge) => `  ${edge.from} --> ${edge.to}`),
  ].join('\n');

  return { nodes, edges, mermaid };
}

// ---------------------------------------------------------------------------
// Document, presentation and spreadsheet generators
// ---------------------------------------------------------------------------

interface DocumentSection {
  heading?: string;
  body: string;
}

function sectionsFrom(input: Record<string, unknown>): DocumentSection[] {
  const raw = input['sections'];
  if (Array.isArray(raw)) {
    return raw
      .map((entry) => {
        const record = asRecord(entry);
        return {
          ...(typeof record['heading'] === 'string' ? { heading: record['heading'] } : {}),
          body: asString(record['body'] ?? record['content']),
        };
      })
      .filter((section) => section.body.trim() !== '' || (section.heading ?? '') !== '')
      .slice(0, 40);
  }
  const text = asString(input['text']);
  return text.trim() === '' ? [] : [{ body: text }];
}

export function buildDocumentTool(
  input: Record<string, unknown>,
): { artifact: ToolArtifact; result: Record<string, unknown> } {
  const title = asString(input['title'], 'Document');
  const format = asString(input['format'], 'docx').toLowerCase();
  const sections = sectionsFrom(input);
  const filename = safeFileName(title, 'document');

  if (format === 'pdf') {
    return {
      artifact: {
        filename: `${filename}.pdf`,
        mimeType: 'application/pdf',
        data: buildPdf(title, sections.map((section) => ({ ...(section.heading !== undefined ? { heading: section.heading } : {}), body: section.body }))),
      },
      result: { title, format, sections: sections.length },
    };
  }
  if (format === 'md' || format === 'markdown') {
    const body = [`# ${title}`, '', ...sections.flatMap((section) => [...(section.heading !== undefined ? [`## ${section.heading}`, ''] : []), section.body, ''])].join('\n');
    return {
      artifact: { filename: `${filename}.md`, mimeType: 'text/markdown; charset=utf-8', data: Buffer.from(body, 'utf8') },
      result: { title, format: 'md', sections: sections.length },
    };
  }
  return {
    artifact: {
      filename: `${filename}.docx`,
      mimeType: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      data: buildDocx(title, sections.map((section) => ({
        ...(section.heading !== undefined ? { heading: section.heading } : {}),
        paragraphs: section.body.split(/\n{2,}/).filter((paragraph) => paragraph.trim() !== ''),
      }))),
    },
    result: { title, format: 'docx', sections: sections.length },
  };
}

export function buildPresentationTool(input: Record<string, unknown>): {
  artifact: ToolArtifact;
  result: Record<string, unknown>;
} {
  const title = asString(input['title'], 'Presentation');
  const rawSlides = input['slides'];
  const slides: SlideSpec[] = Array.isArray(rawSlides)
    ? rawSlides.map((entry, index) => {
        const record = asRecord(entry);
        return {
          title: asString(record['title'], `Slide ${index + 1}`),
          bullets: asStringArray(record['bullets']).slice(0, 12),
        };
      })
    : (asString(input['text']).split(/\n{2,}/).filter((block) => block.trim() !== '')).map((block, index) => ({
        title: index === 0 ? title : `Point ${index}`,
        bullets: block.split(/\r?\n/).filter((line) => line.trim() !== '').slice(0, 8),
      }));

  const deck = slides.length > 0 ? slides : [{ title, bullets: [] }];
  return {
    artifact: {
      filename: `${safeFileName(title, 'presentation')}.pptx`,
      mimeType: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      data: buildPptx(title, deck),
    },
    result: { title, slides: deck.length },
  };
}

/** Typed rows the spreadsheet generator accepts: objects or positional arrays. */
function spreadsheetTable(input: Record<string, unknown>): Table {
  const headers = asStringArray(input['headers']);
  const rawRows = input['rows'];

  if (Array.isArray(rawRows) && rawRows.length > 0 && !Array.isArray(rawRows[0])) {
    const objects = rawRows.map((row) => asRecord(row));
    const columns =
      headers.length > 0 ? headers : [...new Set(objects.flatMap((row) => Object.keys(row)))].slice(0, 60);
    return {
      headers: columns,
      rows: objects.slice(0, 5000).map((row) =>
        columns.map((column) => {
          const value = row[column];
          return typeof value === 'number' || typeof value === 'string' ? value : null;
        }),
      ),
    };
  }

  if (Array.isArray(rawRows)) {
    return {
      headers: headers.length > 0 ? headers : (rawRows[0] as unknown[] | undefined)?.map((_value, index) => `column_${index + 1}`) ?? [],
      rows: (rawRows as unknown[][]).map((row) =>
        row.map((value) => (typeof value === 'number' || typeof value === 'string' ? value : null)),
      ),
    };
  }

  const parsed = parseTable({ csv: asString(input['csv']) });
  return parsed.ok ? parsed.table : { headers, rows: [] };
}

export function buildSpreadsheetTool(input: Record<string, unknown>): {
  artifact: ToolArtifact;
  result: Record<string, unknown>;
} {
  const title = asString(input['title'], 'Spreadsheet');
  const format = asString(input['format'], 'xlsx').toLowerCase();
  const table = spreadsheetTable(input);
  const filename = safeFileName(title, 'spreadsheet');

  if (format === 'csv') {
    return {
      artifact: {
        filename: `${filename}.csv`,
        mimeType: 'text/csv; charset=utf-8',
        data: Buffer.from(tableToCsv(table), 'utf8'),
      },
      result: { title, format: 'csv', rows: table.rows.length, columns: table.headers.length },
    };
  }
  return {
    artifact: {
      filename: `${filename}.xlsx`,
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      data: buildXlsx({ name: title.slice(0, 31), headers: table.headers, rows: table.rows }),
    },
    result: { title, format: 'xlsx', rows: table.rows.length, columns: table.headers.length },
  };
}

// ---------------------------------------------------------------------------
// Data analysis
// ---------------------------------------------------------------------------

function tableFromInput(input: Record<string, unknown>): Table | undefined {
  const base64 = asString(input['file'] ?? input['base64']);
  const parsed = parseTable({
    ...(asString(input['csv']) !== '' ? { csv: asString(input['csv']) } : {}),
    ...(base64 !== '' ? { base64 } : {}),
    ...(asString(input['filename']) !== '' ? { filename: asString(input['filename']) } : {}),
  });
  if (parsed.ok) return parsed.table;
  const rows = input['rows'];
  if (Array.isArray(rows) && Array.isArray(rows[0])) {
    return spreadsheetTable(input);
  }
  return undefined;
}

export interface DataAnalysisOutcome {
  table: Table;
  profile: ReturnType<typeof profileTable>;
  applied: string[];
  aggregations: ReturnType<typeof aggregateTable>;
  trend?: ReturnType<typeof analyseTrend>;
  comparison?: ReturnType<typeof compareGroups>;
  charts: Array<{ config: ChartConfig; svg: string }>;
  chartData: ChartConfig[];
  exportArtifact?: ToolArtifact;
}

/** Profiles, cleans, aggregates, forecasts and charts one table. */
export function analyseData(input: Record<string, unknown>): DataAnalysisOutcome | undefined {
  const table = tableFromInput(input);
  if (table === undefined) return undefined;

  const operations = asRecord(input['operations']) as AnalysisOperations;
  const { table: cleaned, applied } = applyOperations(table, operations);
  const profile = profileTable(cleaned);

  const aggregates =
    typeof operations.groupBy === 'string' && Array.isArray(operations.aggregates)
      ? aggregateTable(cleaned, operations.groupBy, operations.aggregates)
      : [];

  const requestedTrendColumn =
    typeof input['trendColumn'] === 'string' ? input['trendColumn'] : profile.numericColumns[0];
  const trend =
    requestedTrendColumn !== undefined
      ? analyseTrend(cleaned, requestedTrendColumn, asNumber(input['forecastPeriods'], 3), asNumber(input['movingAverage'], 0))
      : undefined;

  const comparison =
    typeof input['compareBy'] === 'string'
      ? compareGroups(cleaned, asString(input['compareBy']), asString(input['metric']))
      : undefined;

  const requested = asStringArray(input['charts']).filter(
    (type): type is ChartType => (CHART_TYPES as readonly string[]).includes(type),
  );
  const types: ChartType[] = requested.length > 0 ? requested : ['bar'];
  const title = asString(input['title'], 'Data analysis');
  const charts = buildDefaultCharts(cleaned, types, title);

  const exportFormat = asString(input['export'], '');
  let exportArtifact: ToolArtifact | undefined;
  if (exportFormat === 'csv') {
    exportArtifact = {
      filename: `${safeFileName(title, 'dataset')}.csv`,
      mimeType: 'text/csv; charset=utf-8',
      data: Buffer.from(tableToCsv(cleaned), 'utf8'),
    };
  } else if (exportFormat === 'xlsx') {
    exportArtifact = {
      filename: `${safeFileName(title, 'dataset')}.xlsx`,
      mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      data: buildXlsx({ name: 'Analysis', headers: cleaned.headers, rows: cleaned.rows }),
    };
  } else if (exportFormat === 'json') {
    exportArtifact = {
      filename: `${safeFileName(title, 'dataset')}.json`,
      mimeType: 'application/json',
      data: Buffer.from(tableToJson(cleaned), 'utf8'),
    };
  }

  return { table: cleaned, profile, applied, aggregations: aggregates, ...(trend !== undefined ? { trend } : {}), ...(comparison !== undefined ? { comparison } : {}), charts, chartData: charts.map((chart: { config: ChartConfig; svg: string }) => chart.config), ...(exportArtifact !== undefined ? { exportArtifact } : {}) };
}

// ---------------------------------------------------------------------------
// File analysis
// ---------------------------------------------------------------------------

export function analyseFile(input: Record<string, unknown>): Record<string, unknown> {
  const text = asString(input['text'] ?? input['content']);
  const filename = asString(input['filename'], 'pasted text');
  const lines = text.split(/\r?\n/);
  const headings = lines.filter((line) => /^#{1,6}\s+/.test(line)).map((line) => line.replace(/^#+\s+/, ''));
  const wordCount = words(text).length + (text.match(/\b(?:the|a|an|and|or|of|to|in|is|are)\b/gi)?.length ?? 0);
  const summary = summarizeText(text, 3);

  return {
    filename,
    characters: text.length,
    words: Math.max(wordCount, text.trim() === '' ? 0 : text.trim().split(/\s+/).length),
    lines: lines.length,
    sections: headings.slice(0, 30),
    keyTerms: summary.keyTerms,
    summary: summary.summary,
    looksLike: /^\s*[[{]/.test(text)
      ? 'json'
      : text.includes(',') && lines.length > 2
        ? 'csv'
        : /^#{1,6}\s+/m.test(text)
          ? 'markdown'
          : 'text',
  };
}

// ---------------------------------------------------------------------------
// Dispatcher
// ---------------------------------------------------------------------------

const CLIENT_ONLY_REASON =
  'This tool runs in the browser against its own route; call that endpoint instead.';

export async function executeTool(
  toolKey: string,
  rawInput: unknown,
  context: ToolContext,
): Promise<ToolExecution> {
  const started = Date.now();
  const input = asRecord(rawInput);
  const definition = getToolDefinition(toolKey);

  const finish = (
    ok: boolean,
    result: Record<string, unknown>,
    extra: { artifact?: ToolArtifact; error?: string } = {},
  ): ToolExecution => ({
    ok,
    toolKey,
    result,
    ...(extra.artifact !== undefined ? { artifact: extra.artifact } : {}),
    ...(extra.error !== undefined ? { error: extra.error } : {}),
    durationMs: Date.now() - started,
  });

  if (definition === undefined) {
    return finish(false, {}, { error: `Unknown tool "${toolKey}".` });
  }
  if (definition.mode === 'client') {
    return finish(false, { endpoint: definition.endpoint }, { error: CLIENT_ONLY_REASON });
  }

  try {
    switch (definition.key as ToolKey) {
      case 'calculator': {
        const expression = asString(input['expression'] ?? input['text']);
        if (expression.trim() === '') return finish(false, {}, { error: 'Provide "expression".' });
        try {
          const value = evaluateExpression(expression);
          return finish(true, { expression, value });
        } catch (error) {
          return finish(false, { expression }, { error: error instanceof Error ? error.message : 'Invalid expression' });
        }
      }

      case 'summarizer': {
        const text = asString(input['text'] ?? input['content']);
        if (text.trim() === '') return finish(false, {}, { error: 'Provide "text" to summarize.' });
        const result = summarizeText(text, asNumber(input['maxSentences'], 5));
        return finish(true, { ...result, originalLength: text.length, summaryLength: result.summary.length });
      }

      case 'translator': {
        const text = asString(input['text'] ?? input['content']);
        if (text.trim() === '') return finish(false, {}, { error: 'Provide "text" to translate.' });
        return finish(true, { ...translateText(text, asString(input['targetLanguage'] ?? input['target'], 'en')) });
      }

      case 'mermaid':
        return finish(true, { ...buildMermaid(input) });

      case 'diagram':
        return finish(true, { ...buildDiagram(input) });

      case 'presentation': {
        const built = buildPresentationTool(input);
        return finish(true, built.result, { artifact: built.artifact });
      }

      case 'document': {
        const built = buildDocumentTool(input);
        return finish(true, built.result, { artifact: built.artifact });
      }

      case 'spreadsheet': {
        const built = buildSpreadsheetTool(input);
        return finish(true, built.result, { artifact: built.artifact });
      }

      case 'file_analysis':
        return finish(true, analyseFile(input));

      case 'data_analysis': {
        const analysis = analyseData(input);
        if (analysis === undefined) {
          return finish(false, {}, { error: 'Provide "csv", a base64 "file", or a "rows" table.' });
        }
        const result = {
          rows: analysis.profile.rows,
          columns: analysis.profile.columns,
          profile: analysis.profile.profile,
          applied: analysis.applied,
          aggregations: analysis.aggregations,
          ...(analysis.trend !== undefined ? { trend: analysis.trend } : {}),
          ...(analysis.comparison !== undefined ? { comparison: analysis.comparison } : {}),
          charts: analysis.charts,
          chartData: analysis.chartData,
        };
        return finish(true, result, analysis.exportArtifact !== undefined ? { artifact: analysis.exportArtifact } : {});
      }

      case 'code_interpreter': {
        const code = asString(input['code']);
        const run = await runPythonInSandbox(code, {
          timeoutMs: asNumber(input['timeoutMs'], context.timeoutMs ?? 5_000),
          ...(typeof input['memoryLimitMb'] === 'number' ? { memoryLimitMb: input['memoryLimitMb'] } : {}),
          allowNetwork: input['allowNetwork'] === true,
        });
        const artifacts = run.artifacts.map((artifact) => ({
          filename: artifact.filename,
          mimeType: artifact.mimeType,
          sizeBytes: artifact.data.length,
          base64: artifact.data.toString('base64'),
        }));
        return finish(
          run.ok,
          {
            status: run.status,
            stdout: run.stdout,
            stderr: run.stderr,
            exitCode: run.exitCode,
            durationMs: run.durationMs,
            artifacts,
          },
          run.error !== undefined ? { error: run.error } : {},
        );
      }

      case 'url_reader': {
        const url = asString(input['url']);
        if (!/^https?:\/\//i.test(url)) return finish(false, {}, { error: 'Provide an http(s) "url".' });
        try {
          const page = await readUrl(url, { maxChars: asNumber(input['maxChars'], 12_000) });
          return finish(true, {
            url: page.url,
            finalUrl: page.finalUrl,
            title: page.title,
            domain: page.domain,
            text: page.text,
            truncated: page.truncated,
          });
        } catch (error) {
          return finish(false, { url }, { error: error instanceof Error ? error.message : 'The page could not be read.' });
        }
      }

      case 'web_search': {
        const query = asString(input['query'] ?? input['text']);
        if (query.trim() === '') return finish(false, {}, { error: 'Provide a "query".' });
        const outcome = await searchWeb({ query, limit: asNumber(input['limit'], 5) });
        return finish(
          outcome.results.length > 0,
          {
            query,
            results: outcome.results.slice(0, 10).map((result) => ({
              title: result.title,
              url: result.url,
              snippet: result.snippet,
              source: result.source,
            })),
            adapters: outcome.adapters,
            errors: outcome.errors,
          },
          outcome.results.length > 0 ? {} : { error: 'No search provider returned a result.' },
        );
      }

      default:
        return finish(false, {}, { error: `Tool "${definition.key}" has no server executor.` });
    }
  } catch (error) {
    return finish(false, {}, { error: error instanceof Error ? error.message : 'The tool failed.' });
  }
}

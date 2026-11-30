/**
 * Spreadsheet data analysis (Sections 13.1 and 13.3).
 *
 * Parsing, cleaning, aggregation, descriptive statistics, trend/forecast and
 * dataset export. Everything here is deterministic and local: the same request
 * produces the same numbers, which is what makes the analysis testable and what
 * keeps a CSV out of a third party's hands.
 *
 * XLSX is read from the OOXML package directly. A cell's shared-string index,
 * inline string and numeric value are all handled; formulas are read as their
 * cached value, never evaluated.
 */

import { inflateRawSync } from 'node:zlib';

export type CellValue = string | number | null;

export interface Table {
  headers: string[];
  rows: CellValue[][];
  sheetName?: string;
}

export type ColumnType = 'number' | 'text' | 'date' | 'mixed' | 'empty';

export interface ColumnProfile {
  name: string;
  index: number;
  type: ColumnType;
  count: number;
  missing: number;
  unique: number;
  min?: number;
  max?: number;
  sum?: number;
  mean?: number;
  median?: number;
  std?: number;
  p25?: number;
  p50?: number;
  p75?: number;
}

export interface TableProfile {
  rows: number;
  columns: number;
  profile: ColumnProfile[];
  numericColumns: string[];
  textColumns: string[];
}

export const MAX_TABLE_ROWS = 5000;
export const MAX_TABLE_COLUMNS = 60;

// ---------------------------------------------------------------------------
// CSV
// ---------------------------------------------------------------------------

/**
 * RFC 4180 parser: quoted fields, doubled quotes and embedded newlines.
 *
 * A trailing newline does not create a row, and a blank line is skipped so an
 * exported file round-trips.
 */
export function parseCsv(text: string): Table {
  const source = text.replace(/^\uFEFF/, '');
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;

  for (let index = 0; index < source.length; index += 1) {
    const char = source[index] ?? '';

    if (quoted) {
      if (char === '"') {
        if (source[index + 1] === '"') {
          field += '"';
          index += 1;
        } else {
          quoted = false;
        }
      } else {
        field += char;
      }
      continue;
    }

    if (char === '"') {
      quoted = true;
    } else if (char === ',') {
      row.push(field);
      field = '';
    } else if (char === '\n' || char === '\r') {
      if (char === '\r' && source[index + 1] === '\n') index += 1;
      row.push(field);
      field = '';
      if (row.some((cell) => cell.trim() !== '')) rows.push(row);
      row = [];
    } else {
      field += char;
    }
  }

  if (field !== '' || row.length > 0) {
    row.push(field);
    if (row.some((cell) => cell.trim() !== '')) rows.push(row);
  }

  const [headerRow, ...body] = rows;
  const headers = (headerRow ?? []).map((header, index) => {
    const trimmed = header.trim();
    return trimmed === '' ? `column_${index + 1}` : trimmed;
  });

  return {
    headers,
    rows: body.map((cells) => headers.map((_header, index) => cells[index] ?? '')),
  };
}

/** Writes a table back out with RFC 4180 quoting and a UTF-8 BOM. */
export function tableToCsv(table: Table): string {
  const cell = (value: CellValue): string => {
    if (value === null) return '""';
    const text = String(value);
    return `"${text.replace(/"/g, '""')}"`;
  };
  const lines = [table.headers.map(cell).join(',')];
  for (const row of table.rows) lines.push(row.map(cell).join(','));
  return `\uFEFF${lines.join('\r\n')}\r\n`;
}

export function tableToJson(table: Table): string {
  const objects = table.rows.map((row) =>
    Object.fromEntries(table.headers.map((header, index) => [header, row[index] ?? null])),
  );
  return `${JSON.stringify({ sheet: table.sheetName ?? 'Sheet1', headers: table.headers, rows: objects }, null, 2)}\n`;
}

// ---------------------------------------------------------------------------
// XLSX reader
// ---------------------------------------------------------------------------

interface ZipMember {
  name: string;
  data: Buffer;
}

/** Reads the ZIP central directory, so data-descriptor entries also work. */
function readZip(buffer: Buffer): Map<string, Buffer> {
  const members = new Map<string, Buffer>();
  let eocd = -1;
  for (let index = buffer.length - 22; index >= 0 && index > buffer.length - 66_000; index -= 1) {
    if (buffer.readUInt32LE(index) === 0x06054b50) {
      eocd = index;
      break;
    }
  }
  if (eocd === -1) throw new Error('Not a readable XLSX package (no ZIP directory)');

  const count = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);

  for (let entry = 0; entry < count; entry += 1) {
    if (offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) break;
    const method = buffer.readUInt16LE(offset + 10);
    const compressedSize = buffer.readUInt32LE(offset + 20);
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const localOffset = buffer.readUInt32LE(offset + 42);
    const name = buffer.subarray(offset + 46, offset + 46 + nameLength).toString('utf8');

    if (buffer.readUInt32LE(localOffset) === 0x04034b50) {
      const localNameLength = buffer.readUInt16LE(localOffset + 26);
      const localExtraLength = buffer.readUInt16LE(localOffset + 28);
      const start = localOffset + 30 + localNameLength + localExtraLength;
      const raw = buffer.subarray(start, start + compressedSize);
      try {
        members.set(
          name,
          method === 0 ? Buffer.from(raw) : method === 8 ? inflateRawSync(raw) : Buffer.alloc(0),
        );
      } catch {
        // A corrupt member is skipped; the caller reports an empty sheet rather
        // than failing the whole request on one unreadable part.
      }
    }

    offset += 46 + nameLength + extraLength + commentLength;
  }

  return members;
}

function xmlUnescape(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function columnIndex(reference: string): number {
  const letters = /^[A-Z]+/.exec(reference)?.[0] ?? 'A';
  let index = 0;
  for (const letter of letters) index = index * 26 + (letter.charCodeAt(0) - 64);
  return index - 1;
}

function tags(xml: string, name: string): string[] {
  const pattern = new RegExp(`<${name}(?:\\s[^>]*)?>[\\s\\S]*?</${name}>|<${name}(?:\\s[^>]*)?/>`, 'g');
  return xml.match(pattern) ?? [];
}

/** Reads the first worksheet of an XLSX package into a table. */
export function readXlsx(buffer: Buffer): Table {
  const members = readZip(buffer);
  const sharedXml = members.get('xl/sharedStrings.xml')?.toString('utf8') ?? '';
  const shared = tags(sharedXml, 'si').map((entry) =>
    xmlUnescape(tags(entry, 't').map((node) => node.replace(/<[^>]*>/g, '')).join('')),
  );

  const sheetNames = [...members.keys()].filter((name) => /^xl\/worksheets\/sheet\d+\.xml$/.test(name));
  sheetNames.sort();
  const sheetPath = sheetNames[0];
  if (sheetPath === undefined) throw new Error('The XLSX package has no worksheet');

  const sheetXml = members.get(sheetPath)?.toString('utf8') ?? '';
  const workbookXml = members.get('xl/workbook.xml')?.toString('utf8') ?? '';
  const sheetNameMatch = /<sheet[^>]*name="([^"]*)"/.exec(workbookXml);
  const sheetName = sheetNameMatch !== null ? xmlUnescape(sheetNameMatch[1] ?? 'Sheet1') : 'Sheet1';

  const parsedRows: CellValue[][] = [];
  for (const rowXml of tags(sheetXml, 'row')) {
    const cells: CellValue[] = [];
    for (const cellXml of tags(rowXml, 'c')) {
      const reference = /r="([A-Z]+\d+)"/.exec(cellXml)?.[1] ?? 'A1';
      const type = /t="([^"]+)"/.exec(cellXml)?.[1];
      const at = columnIndex(reference);

      let value: CellValue = null;
      const inline = /<is>([\s\S]*?)<\/is>/.exec(cellXml);
      if (type === 'inlineStr' && inline !== null) {
        value = xmlUnescape(tags(inline[1] ?? '', 't').map((node) => node.replace(/<[^>]*>/g, '')).join(''));
      } else {
        const raw = /<v>([\s\S]*?)<\/v>/.exec(cellXml)?.[1];
        if (raw !== undefined) {
          if (type === 's') {
            const index = Number.parseInt(raw, 10);
            value = shared[index] ?? null;
          } else if (type === 'str' || type === 'b' || type === 'e') {
            value = xmlUnescape(raw);
          } else {
            const numeric = Number(raw);
            value = Number.isFinite(numeric) ? numeric : xmlUnescape(raw);
          }
        }
      }
      while (cells.length < at) cells.push(null);
      cells[at] = value;
    }
    if (cells.some((cell) => cell !== null && String(cell).trim() !== '')) parsedRows.push(cells);
  }

  const headerRow = parsedRows.shift() ?? [];
  const width = Math.max(headerRow.length, ...parsedRows.map((row) => row.length), 1);
  const headers = Array.from({ length: width }, (_unused, index) => {
    const raw = headerRow[index];
    const text = raw === null || raw === undefined ? '' : String(raw).trim();
    return text === '' ? `column_${index + 1}` : text;
  });

  return {
    headers,
    rows: parsedRows.map((row) => headers.map((_header, index) => row[index] ?? null)),
    sheetName,
  };
}

/** Reads either format from base64 or plain text, by filename or leading bytes. */
export function parseTable(input: {
  csv?: string;
  base64?: string;
  filename?: string;
}): { ok: true; table: Table } | { ok: false; error: string } {
  const filename = (input.filename ?? '').toLowerCase();

  if (typeof input.base64 === 'string' && input.base64.trim() !== '') {
    let buffer: Buffer;
    try {
      buffer = Buffer.from(input.base64.replace(/^data:[^;]+;base64,/, ''), 'base64');
    } catch {
      return { ok: false, error: 'The uploaded file is not valid base64.' };
    }
    if (buffer.length === 0) return { ok: false, error: 'The uploaded file is empty.' };
    if (buffer.readUInt32LE(0) === 0x04034b50 || filename.endsWith('.xlsx')) {
      try {
        return { ok: true, table: readXlsx(buffer) };
      } catch (error) {
        return {
          ok: false,
          error: error instanceof Error ? error.message : 'The XLSX file could not be read.',
        };
      }
    }
    const text = buffer.toString('utf8');
    if (text.includes('\u0000')) return { ok: false, error: 'Only CSV, TSV and XLSX files are supported.' };
    return { ok: true, table: parseCsv(text) };
  }

  if (typeof input.csv === 'string' && input.csv.trim() !== '') {
    return { ok: true, table: parseCsv(input.csv) };
  }

  return { ok: false, error: 'Provide "csv" text or a base64 "file" to analyse.' };
}

// ---------------------------------------------------------------------------
// Profiling and statistics
// ---------------------------------------------------------------------------

function numeric(value: CellValue): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined;
  if (typeof value === 'string') {
    const cleaned = value.trim().replace(/,/g, '').replace(/%$/, '');
    if (cleaned === '') return undefined;
    const parsed = Number(cleaned);
    return Number.isFinite(parsed) ? parsed : undefined;
  }
  return undefined;
}

function percentile(sorted: readonly number[], fraction: number): number | undefined {
  if (sorted.length === 0) return undefined;
  if (sorted.length === 1) return sorted[0];
  const position = (sorted.length - 1) * fraction;
  const lower = Math.floor(position);
  const upper = Math.ceil(position);
  const weight = position - lower;
  return (sorted[lower] ?? 0) * (1 - weight) + (sorted[upper] ?? 0) * weight;
}

/** Descriptive statistics for every column, with the column type detected. */
export function profileTable(table: Table): TableProfile {
  const numericColumns: string[] = [];
  const textColumns: string[] = [];

  const profile = table.headers.map((name, index) => {
    const values = table.rows.map((row) => row[index] ?? null);
    const present = values.filter((value) => value !== null && String(value).trim() !== '');
    const numbers = present.map(numeric).filter((value): value is number => value !== undefined);
    const dates = present.filter((value) => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}/.test(value));

    let type: ColumnType = 'empty';
    if (present.length > 0) {
      if (numbers.length === present.length) type = 'number';
      else if (dates.length === present.length) type = 'date';
      else if (numbers.length === 0) type = 'text';
      else type = 'mixed';
    }

    const base: ColumnProfile = {
      name,
      index,
      type,
      count: present.length,
      missing: values.length - present.length,
      unique: new Set(present.map((value) => String(value))).size,
    };

    if (numbers.length > 0) {
      const sorted = [...numbers].sort((a, b) => a - b);
      const sum = numbers.reduce((total, value) => total + value, 0);
      const mean = sum / numbers.length;
      const variance =
        numbers.reduce((total, value) => total + (value - mean) ** 2, 0) / numbers.length;
      base.min = sorted[0];
      base.max = sorted[sorted.length - 1];
      base.sum = sum;
      base.mean = mean;
      base.median = percentile(sorted, 0.5);
      base.std = Math.sqrt(variance);
      base.p25 = percentile(sorted, 0.25);
      base.p50 = percentile(sorted, 0.5);
      base.p75 = percentile(sorted, 0.75);
      numericColumns.push(name);
    } else if (type === 'text' || type === 'date') {
      textColumns.push(name);
    }

    return base;
  });

  return {
    rows: table.rows.length,
    columns: table.headers.length,
    profile,
    numericColumns,
    textColumns,
  };
}

// ---------------------------------------------------------------------------
// Cleaning, transformation, filtering and aggregation
// ---------------------------------------------------------------------------

export type ComparisonOperator = '=' | '!=' | '>' | '>=' | '<' | '<=' | 'contains';

export interface FilterOperation {
  column: string;
  op: ComparisonOperator;
  value: string | number;
}

export interface TransformOperation {
  column: string;
  op: 'multiply' | 'add' | 'round' | 'uppercase' | 'lowercase';
  value?: number;
}

export interface AggregateOperation {
  column: string;
  op: 'count' | 'sum' | 'mean' | 'min' | 'max';
}

export interface AnalysisOperations {
  dropDuplicates?: boolean;
  fillMissing?: { column: string; value: string | number } | Array<{ column: string; value: string | number }>;
  filter?: FilterOperation[];
  transform?: TransformOperation[];
  groupBy?: string;
  aggregates?: AggregateOperation[];
  sortBy?: { column: string; direction?: 'asc' | 'desc' };
  limit?: number;
}

export interface AggregationResult {
  group: string;
  values: Record<string, number | string | null>;
}

function columnAt(table: Table, column: string): number {
  return table.headers.indexOf(column);
}

function compare(left: CellValue, op: ComparisonOperator, right: string | number): boolean {
  if (op === 'contains') return String(left ?? '').toLowerCase().includes(String(right).toLowerCase());
  const leftNumber = numeric(left);
  const rightNumber = typeof right === 'number' ? right : numeric(right);

  if (leftNumber !== undefined && rightNumber !== undefined) {
    switch (op) {
      case '=':
        return leftNumber === rightNumber;
      case '!=':
        return leftNumber !== rightNumber;
      case '>':
        return leftNumber > rightNumber;
      case '>=':
        return leftNumber >= rightNumber;
      case '<':
        return leftNumber < rightNumber;
      case '<=':
        return leftNumber <= rightNumber;
      default:
        return false;
    }
  }

  const a = String(left ?? '').toLowerCase();
  const b = String(right).toLowerCase();
  if (op === '=') return a === b;
  if (op === '!=') return a !== b;
  return a.localeCompare(b) > 0;
}

/** Applies the requested cleaning and transformation steps, returning a new table. */
export function applyOperations(
  table: Table,
  operations: AnalysisOperations,
): { table: Table; applied: string[] } {
  const applied: string[] = [];
  let rows = table.rows.map((row) => [...row]);

  if (operations.dropDuplicates === true) {
    const seen = new Set<string>();
    const before = rows.length;
    rows = rows.filter((row) => {
      const key = JSON.stringify(row);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
    applied.push(`Dropped ${before - rows.length} duplicate row(s).`);
  }

  if (operations.fillMissing !== undefined) {
    const fills = Array.isArray(operations.fillMissing)
      ? operations.fillMissing
      : [operations.fillMissing];
    for (const fill of fills) {
      const index = columnAt(table, fill.column);
      if (index === -1) continue;
      let filled = 0;
      rows = rows.map((row) => {
        const value = row[index];
        if (value === null || String(value).trim() === '') {
          filled += 1;
          const copy = [...row];
          copy[index] = fill.value;
          return copy;
        }
        return row;
      });
      applied.push(`Filled ${filled} missing value(s) in "${fill.column}".`);
    }
  }

  if (operations.transform !== undefined) {
    for (const transform of operations.transform) {
      const index = columnAt(table, transform.column);
      if (index === -1) continue;
      rows = rows.map((row) => {
        const copy = [...row];
        const value = copy[index] ?? null;
        if (transform.op === 'uppercase') copy[index] = String(value ?? '').toUpperCase();
        else if (transform.op === 'lowercase') copy[index] = String(value ?? '').toLowerCase();
        else {
          const number = numeric(value);
          if (number === undefined) return copy;
          if (transform.op === 'multiply') copy[index] = number * (transform.value ?? 1);
          else if (transform.op === 'add') copy[index] = number + (transform.value ?? 0);
          else if (transform.op === 'round') {
            const factor = 10 ** (transform.value ?? 0);
            copy[index] = Math.round(number * factor) / factor;
          }
        }
        return copy;
      });
      applied.push(`Applied ${transform.op} to "${transform.column}".`);
    }
  }

  if (operations.filter !== undefined) {
    for (const filter of operations.filter) {
      const index = columnAt(table, filter.column);
      if (index === -1) continue;
      const before = rows.length;
      rows = rows.filter((row) => compare(row[index] ?? null, filter.op, filter.value));
      applied.push(`Filtered "${filter.column}" ${filter.op} ${String(filter.value)} (${before - rows.length} removed).`);
    }
  }

  if (operations.sortBy !== undefined) {
    const index = columnAt(table, operations.sortBy.column);
    if (index !== -1) {
      const direction = operations.sortBy.direction ?? 'asc';
      rows.sort((left, right) => {
        const a = left[index] ?? null;
        const b = right[index] ?? null;
        const an = numeric(a);
        const bn = numeric(b);
        const order =
          an !== undefined && bn !== undefined ? an - bn : String(a ?? '').localeCompare(String(b ?? ''));
        return direction === 'desc' ? -order : order;
      });
      applied.push(`Sorted by "${operations.sortBy.column}" (${direction}).`);
    }
  }

  if (operations.limit !== undefined && operations.limit > 0) {
    rows = rows.slice(0, operations.limit);
    applied.push(`Limited to ${operations.limit} row(s).`);
  }

  return { table: { ...table, rows }, applied };
}

/** Grouped aggregation: one row per group with the requested measures. */
export function aggregateTable(table: Table, groupBy: string, aggregates: AggregateOperation[]): AggregationResult[] {
  const groupIndex = columnAt(table, groupBy);
  if (groupIndex === -1 || aggregates.length === 0) return [];

  const groups = new Map<string, CellValue[][]>();
  for (const row of table.rows) {
    const key = String(row[groupIndex] ?? '(blank)');
    const bucket = groups.get(key);
    if (bucket === undefined) groups.set(key, [row]);
    else bucket.push(row);
  }

  return [...groups.entries()].map(([group, rows]) => {
    const values: Record<string, number | string | null> = {};
    for (const aggregate of aggregates) {
      const index = columnAt(table, aggregate.column);
      const label = `${aggregate.op}_${aggregate.column}`;
      if (index === -1) {
        values[label] = null;
        continue;
      }
      if (aggregate.op === 'count') {
        values[label] = rows.length;
        continue;
      }
      const numbers = rows
        .map((row) => numeric(row[index] ?? null))
        .filter((value): value is number => value !== undefined);
      if (numbers.length === 0) {
        values[label] = null;
      } else if (aggregate.op === 'sum') {
        values[label] = numbers.reduce((total, value) => total + value, 0);
      } else if (aggregate.op === 'mean') {
        values[label] = numbers.reduce((total, value) => total + value, 0) / numbers.length;
      } else if (aggregate.op === 'min') {
        values[label] = Math.min(...numbers);
      } else {
        values[label] = Math.max(...numbers);
      }
    }
    return { group, values };
  });
}

// ---------------------------------------------------------------------------
// Trend and forecast
// ---------------------------------------------------------------------------

export interface TrendResult {
  column: string;
  direction: 'up' | 'down' | 'flat';
  slope: number;
  intercept: number;
  r2: number;
  changePercent: number;
  forecast: Array<{ period: number; value: number }>;
}

/** Least-squares trend over row order, with a linear forecast. */
export function analyseTrend(
  table: Table,
  column: string,
  periods = 3,
  movingAverage = 0,
): TrendResult | undefined {
  const index = columnAt(table, column);
  if (index === -1) return undefined;

  const points = table.rows
    .map((row, position) => ({ x: position + 1, y: numeric(row[index] ?? null) }))
    .filter((point): point is { x: number; y: number } => point.y !== undefined);

  if (points.length < 2) return undefined;

  const meanX = points.reduce((total, point) => total + point.x, 0) / points.length;
  const meanY = points.reduce((total, point) => total + point.y, 0) / points.length;
  const covariance = points.reduce((total, point) => total + (point.x - meanX) * (point.y - meanY), 0);
  const varianceX = points.reduce((total, point) => total + (point.x - meanX) ** 2, 0);
  const slope = varianceX === 0 ? 0 : covariance / varianceX;
  const intercept = meanY - slope * meanX;

  const totalVariance = points.reduce((total, point) => total + (point.y - meanY) ** 2, 0);
  const residual = points.reduce(
    (total, point) => total + (point.y - (intercept + slope * point.x)) ** 2,
    0,
  );
  const r2 = totalVariance === 0 ? 1 : Math.max(0, 1 - residual / totalVariance);

  const first = points[0]?.y ?? 0;
  const last = points[points.length - 1]?.y ?? 0;
  const changePercent = first === 0 ? 0 : ((last - first) / Math.abs(first)) * 100;
  const direction: TrendResult['direction'] =
    Math.abs(changePercent) < 1 ? 'flat' : changePercent > 0 ? 'up' : 'down';

  const forecast: Array<{ period: number; value: number }> = [];
  const lastX = points[points.length - 1]?.x ?? points.length;
  for (let step = 1; step <= Math.min(Math.max(periods, 1), 24); step += 1) {
    const x = lastX + step;
    const linear = intercept + slope * x;
    // A moving average smooths the forecast when the caller asked for one.
    const window = movingAverage > 0 ? points.slice(-movingAverage) : [];
    const average = window.length === 0 ? undefined : window.reduce((total, p) => total + p.y, 0) / window.length;
    forecast.push({ period: x, value: average === undefined ? linear : (linear + average) / 2 });
  }

  return { column, direction, slope, intercept, r2, changePercent, forecast };
}

export interface ComparisonResult {
  groupBy: string;
  metric: string;
  groups: Array<{ group: string; count: number; mean: number; min: number; max: number }>;
  difference: number;
  leader: string | null;
}

/** Compares one numeric metric across the values of a text column. */
export function compareGroups(table: Table, groupBy: string, metric?: string): ComparisonResult | undefined {
  const groupIndex = columnAt(table, groupBy);
  if (groupIndex === -1) return undefined;
  const metricIndex = columnAt(table, metric ?? '');
  const numericIndex =
    metricIndex !== -1
      ? metricIndex
      : table.headers.findIndex((_header, index) =>
          table.rows.some((row) => numeric(row[index] ?? null) !== undefined),
        );
  if (numericIndex === -1) return undefined;

  const buckets = new Map<string, number[]>();
  for (const row of table.rows) {
    const value = numeric(row[numericIndex] ?? null);
    if (value === undefined) continue;
    const key = String(row[groupIndex] ?? '(blank)');
    const bucket = buckets.get(key);
    if (bucket === undefined) buckets.set(key, [value]);
    else bucket.push(value);
  }

  const groups = [...buckets.entries()]
    .map(([group, values]) => ({
      group,
      count: values.length,
      mean: values.reduce((total, value) => total + value, 0) / values.length,
      min: Math.min(...values),
      max: Math.max(...values),
    }))
    .sort((a, b) => b.mean - a.mean);

  if (groups.length === 0) return undefined;
  const top = groups[0];
  const bottom = groups[groups.length - 1];
  return {
    groupBy,
    metric: table.headers[numericIndex] ?? '',
    groups,
    difference: (top?.mean ?? 0) - (bottom?.mean ?? 0),
    leader: top?.group ?? null,
  };
}

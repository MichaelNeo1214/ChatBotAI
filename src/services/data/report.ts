/**
 * Analytical report builder (Section 13.1, `Generate analytical report`).
 *
 * Takes the same analysis object the data studio produces and renders it as
 * Markdown, HTML or PDF. The report is deterministic: every number in it comes
 * from the caller's dataset, so it can be attached to a decision without
 * wondering whether a model invented a figure.
 */

import { buildPdf } from '../pdf.ts';
import type { DataAnalysisOutcome } from '../tools/execute.ts';

export type ReportFormat = 'markdown' | 'html' | 'pdf';

function formatNumber(value: unknown): string {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '—';
  if (Number.isInteger(value)) return value.toLocaleString('en-US');
  return Math.round(value * 1000) / 1000 === value
    ? String(value)
    : value.toFixed(2);
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function escapeMarkdownCell(value: string): string {
  return value.replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
}

interface ReportModel {
  title: string;
  generatedAt: string;
  overview: Array<[string, string]>;
  columns: Array<{ name: string; type: string; count: number; missing: number; unique: number }>;
  statistics: Array<{ column: string; min: number; max: number; mean: number; median: number }>;
  aggregations: Array<{ group: string; values: Array<[string, string]> }>;
  trend: Array<[string, string]>;
  comparison: Array<[string, string]>;
  charts: Array<{ type: string; title: string; series: string[] }>;
  findings: string[];
}

function buildModel(analysis: DataAnalysisOutcome, title: string): ReportModel {
  const profile = analysis.profile;
  const overview: Array<[string, string]> = [
    ['Rows', formatNumber(profile.rows)],
    ['Columns', formatNumber(profile.columns)],
    ['Numeric columns', String(profile.numericColumns.length)],
    ['Text/date columns', String(profile.textColumns.length)],
    ['Cleaning steps applied', analysis.applied.length === 0 ? 'none' : analysis.applied.join(', ')],
    ['Charts generated', String(analysis.charts.length)],
  ];
  const missing = profile.profile.reduce((total, column) => total + column.missing, 0);

  const columns = profile.profile.map((column) => ({
    name: column.name,
    type: column.type,
    count: column.count,
    missing: column.missing,
    unique: column.unique,
  }));

  const statistics = profile.profile
    .filter((column) => typeof column.mean === 'number')
    .slice(0, 12)
    .map((column) => ({
      column: column.name,
      min: Number(column.min ?? 0),
      max: Number(column.max ?? 0),
      mean: Number(column.mean ?? 0),
      median: Number(column.median ?? 0),
    }));

  const aggregations = (analysis.aggregations ?? []).slice(0, 10).map((entry) => ({
    group: String(entry.group ?? 'group'),
    values: Object.entries(entry.values ?? {})
      .slice(0, 8)
      .map(([key, value]) => [key, typeof value === 'number' ? formatNumber(value) : String(value ?? '—')] as [string, string]),
  }));

  const trend: Array<[string, string]> = [];
  if (analysis.trend !== undefined) {
    const source = analysis.trend as unknown as Record<string, unknown>;
    for (const key of ['column', 'direction', 'slope', 'changePercent', 'r2', 'forecast']) {
      if (source[key] !== undefined) {
        const value = source[key];
        trend.push([key, typeof value === 'number' ? formatNumber(value) : String(value)]);
      }
    }
  }

  const comparison: Array<[string, string]> = [];
  if (analysis.comparison !== undefined) {
    const source = analysis.comparison as unknown as Record<string, unknown>;
    for (const [key, value] of Object.entries(source).slice(0, 10)) {
      comparison.push([key, typeof value === 'number' ? formatNumber(value) : String(value)]);
    }
  }

  const charts = analysis.charts.slice(0, 8).map((chart) => ({
    type: chart.config.type,
    title: chart.config.title,
    series: chart.config.series.map((series) => series.label),
  }));

  const findings: string[] = [];
  if (missing > 0) {
    findings.push(`${missing} missing value(s) were detected; cleaning and aggregation only use present values.`);
  }
  for (const column of profile.profile) {
    if (column.type === 'mixed') {
      findings.push(`Column "${column.name}" mixes numbers and text; convert it before numeric analysis.`);
    }
  }
  if (analysis.trend !== undefined) {
    const direction = (analysis.trend as unknown as Record<string, unknown>)['direction'];
    findings.push(`The trend column moves ${String(direction ?? 'without a clear direction')} across the rows.`);
  }
  if (analysis.comparison !== undefined) {
    findings.push('A group comparison was requested; see the comparison table for the per-group spread.');
  }
  if (findings.length === 0) findings.push('No structural data-quality issues were detected.');

  return {
    title,
    generatedAt: new Date().toISOString(),
    overview,
    columns,
    statistics,
    aggregations,
    trend,
    comparison,
    charts,
    findings,
  };
}

export function reportToMarkdown(model: ReportModel): string {
  const lines: string[] = [
    `# ${model.title}`,
    '',
    `_Generated ${model.generatedAt} from the uploaded dataset._`,
    '',
    '## Overview',
    '',
    '| Metric | Value |',
    '| --- | --- |',
    ...model.overview.map(([key, value]) => `| ${escapeMarkdownCell(key)} | ${escapeMarkdownCell(value)} |`),
    '',
    '## Columns',
    '',
    '| Column | Type | Present | Missing | Unique |',
    '| --- | --- | --- | --- | --- |',
    ...model.columns.map(
      (column) =>
        `| ${escapeMarkdownCell(column.name)} | ${column.type} | ${column.count} | ${column.missing} | ${column.unique} |`,
    ),
    '',
  ];

  if (model.statistics.length > 0) {
    lines.push(
      '## Descriptive statistics',
      '',
      '| Column | Min | Max | Mean | Median |',
      '| --- | --- | --- | --- | --- |',
      ...model.statistics.map(
        (entry) =>
          `| ${escapeMarkdownCell(entry.column)} | ${formatNumber(entry.min)} | ${formatNumber(entry.max)} | ${formatNumber(entry.mean)} | ${formatNumber(entry.median)} |`,
      ),
      '',
    );
  }

  if (model.aggregations.length > 0) {
    lines.push('## Aggregations', '');
    for (const group of model.aggregations) {
      lines.push(`### ${group.group}`, '');
      lines.push('| Metric | Value |', '| --- | --- |');
      for (const [key, value] of group.values) lines.push(`| ${escapeMarkdownCell(key)} | ${value} |`);
      lines.push('');
    }
  }

  if (model.trend.length > 0) {
    lines.push('## Trend', '', '| Metric | Value |', '| --- | --- |');
    for (const [key, value] of model.trend) lines.push(`| ${key} | ${value} |`);
    lines.push('');
  }

  if (model.comparison.length > 0) {
    lines.push('## Comparison', '', '| Metric | Value |', '| --- | --- |');
    for (const [key, value] of model.comparison) lines.push(`| ${key} | ${value} |`);
    lines.push('');
  }

  if (model.charts.length > 0) {
    lines.push('## Charts', '');
    for (const chart of model.charts) {
      lines.push(`- **${chart.title}** — ${chart.type} chart (${chart.series.join(', ')})`);
    }
    lines.push('');
  }

  lines.push('## Findings', '');
  for (const finding of model.findings) lines.push(`- ${finding}`);
  lines.push('');
  return lines.join('\n');
}

export function reportToHtml(model: ReportModel): string {
  const table = (headers: string[], rows: string[][]): string =>
    `<table><thead><tr>${headers.map((header) => `<th>${escapeHtml(header)}</th>`).join('')}</tr></thead><tbody>${rows
      .map((row) => `<tr>${row.map((cell) => `<td>${escapeHtml(cell)}</td>`).join('')}</tr>`)
      .join('')}</tbody></table>`;

  return [
    '<!doctype html>',
    '<html lang="en"><head><meta charset="utf-8">',
    `<title>${escapeHtml(model.title)}</title>`,
    '<style>body{font-family:system-ui,sans-serif;max-width:900px;margin:2rem auto;padding:0 1rem;color:#111}' +
      'table{border-collapse:collapse;width:100%;margin:1rem 0}th,td{border:1px solid #ddd;padding:.4rem .6rem;text-align:left}' +
      'th{background:#f4f4f5}h2{margin-top:2rem}footer{color:#666;font-size:.85rem}</style>',
    '</head><body>',
    `<h1>${escapeHtml(model.title)}</h1>`,
    `<p><em>Generated ${escapeHtml(model.generatedAt)} from the uploaded dataset.</em></p>`,
    '<h2>Overview</h2>',
    table(['Metric', 'Value'], model.overview.map(([key, value]) => [key, value])),
    '<h2>Columns</h2>',
    table(
      ['Column', 'Type', 'Present', 'Missing', 'Unique'],
      model.columns.map((column) => [column.name, column.type, String(column.count), String(column.missing), String(column.unique)]),
    ),
    ...(model.statistics.length > 0
      ? [
          '<h2>Descriptive statistics</h2>',
          table(
            ['Column', 'Min', 'Max', 'Mean', 'Median'],
            model.statistics.map((entry) => [
              entry.column,
              formatNumber(entry.min),
              formatNumber(entry.max),
              formatNumber(entry.mean),
              formatNumber(entry.median),
            ]),
          ),
        ]
      : []),
    ...(model.aggregations.length > 0
      ? [
          '<h2>Aggregations</h2>',
          ...model.aggregations.map(
            (group) =>
              `<h3>${escapeHtml(group.group)}</h3>` +
              table(['Metric', 'Value'], group.values.map(([key, value]) => [key, value])),
          ),
        ]
      : []),
    ...(model.trend.length > 0
      ? ['<h2>Trend</h2>', table(['Metric', 'Value'], model.trend.map(([key, value]) => [key, value]))]
      : []),
    ...(model.comparison.length > 0
      ? ['<h2>Comparison</h2>', table(['Metric', 'Value'], model.comparison.map(([key, value]) => [key, value]))]
      : []),
    ...(model.charts.length > 0
      ? [
          '<h2>Charts</h2><ul>',
          ...model.charts.map(
            (chart) =>
              `<li><strong>${escapeHtml(chart.title)}</strong> — ${escapeHtml(chart.type)} chart (${escapeHtml(chart.series.join(', '))})</li>`,
          ),
          '</ul>',
        ]
      : []),
    '<h2>Findings</h2><ul>',
    ...model.findings.map((finding) => `<li>${escapeHtml(finding)}</li>`),
    '</ul>',
    `<footer>ChatBotAI data studio — ${escapeHtml(model.generatedAt)}</footer>`,
    '</body></html>',
  ].join('\n');
}

export interface AnalyticalReport {
  title: string;
  format: ReportFormat;
  filename: string;
  markdown: string;
  html: string;
  pdf_base64: string;
  content_type: string;
}

/** Renders the report in every format; the caller picks one to download. */
export function buildAnalyticalReport(input: {
  analysis: DataAnalysisOutcome;
  title?: string;
  format?: ReportFormat;
}): AnalyticalReport {
  const title = (input.title ?? 'Data analysis report').slice(0, 200);
  const model = buildModel(input.analysis, title);
  const markdown = reportToMarkdown(model);
  const html = reportToHtml(model);

  const sections = [
    { heading: 'Overview', body: model.overview.map(([key, value]) => `${key}: ${value}`).join('\n') },
    {
      heading: 'Columns',
      body: model.columns
        .map(
          (column) => `${column.name} (${column.type}) — present ${column.count}, missing ${column.missing}, unique ${column.unique}`,
        )
        .join('\n'),
    },
    ...(model.statistics.length > 0
      ? [
          {
            heading: 'Descriptive statistics',
            body: model.statistics
              .map(
                (entry) =>
                  `${entry.column}: min ${formatNumber(entry.min)}, max ${formatNumber(entry.max)}, mean ${formatNumber(entry.mean)}, median ${formatNumber(entry.median)}`,
              )
              .join('\n'),
          },
        ]
      : []),
    ...(model.trend.length > 0
      ? [{ heading: 'Trend', body: model.trend.map(([key, value]) => `${key}: ${value}`).join('\n') }]
      : []),
    { heading: 'Findings', body: model.findings.join('\n') },
  ];

  const pdf = buildPdf(title, sections);
  const format = input.format ?? 'markdown';
  const filenameBase = title.replace(/[^a-z0-9]+/gi, '-').replace(/^-+|-+$/g, '').toLowerCase() || 'report';

  return {
    title,
    format,
    filename: `${filenameBase}.${format === 'markdown' ? 'md' : format}`,
    markdown,
    html,
    pdf_base64: pdf.toString('base64'),
    content_type:
      format === 'pdf'
        ? 'application/pdf'
        : format === 'html'
          ? 'text/html; charset=utf-8'
          : 'text/markdown; charset=utf-8',
  };
}

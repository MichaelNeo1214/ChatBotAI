/**
 * Spreadsheet data analysis and visualization (Sections 13.1 and 13.3).
 *
 *   POST /api/data-analysis/analyze   profile, clean, aggregate, forecast, chart
 *   POST /api/data-analysis/chart     render one chart as SVG + PNG
 *   POST /api/data-analysis/export    export the cleaned dataset
 *   GET  /api/data-analysis/types     the seven supported chart types
 *
 * CSV arrives as text, XLSX as base64. Both are parsed locally, and every
 * response is derived from the caller's own upload — nothing is stored.
 */

import { Router } from 'express';
import type { Request } from 'express';
import {
  CHART_TYPES,
  chartToPng,
  chartToSvg,
  type ChartConfig,
  type ChartSeries,
  type ChartType,
} from '../services/data/charts.ts';
import { analyseData, analyseFile } from '../services/tools/execute.ts';
import { applyOperations, parseTable, tableToCsv, tableToJson, type AnalysisOperations, type CellValue } from '../services/data/table.ts';
import { buildXlsx } from '../services/files/xlsx-write.ts';
import { buildAnalyticalReport, type ReportFormat } from '../services/data/report.ts';
import { HttpError, badRequest } from '../middleware/errors.ts';
import { rateLimit } from '../middleware/rate-limit.ts';
import { recordActivity } from '../services/activity.ts';

export const dataAnalysisRouter = Router();

const LIMITER = rateLimit({
  windowMs: 60_000,
  max: 60,
  code: 'rate_limited',
  message: 'Too many data analysis requests. Please wait a moment.',
});

function requireUser(req: Request): string {
  const userId = req.userId;
  if (!userId) throw new HttpError(401, 'Sign in required', { code: 'auth_required' });
  return userId;
}

function bodyOf(req: Request): Record<string, unknown> {
  const body = req.body;
  if (typeof body !== 'object' || body === null || Array.isArray(body)) return {};
  return body as Record<string, unknown>;
}

function chartTypes(value: unknown): ChartType[] {
  if (value === undefined) return ['bar'];
  if (!Array.isArray(value)) throw badRequest('"charts" must be an array of chart types');
  const types = value.filter(
    (entry): entry is ChartType => typeof entry === 'string' && (CHART_TYPES as readonly string[]).includes(entry),
  );
  return types.length > 0 ? [...new Set(types)] : ['bar'];
}

dataAnalysisRouter.get('/types', LIMITER, (_req, res) => {
  res.json({ types: CHART_TYPES });
});

dataAnalysisRouter.post('/analyze', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const body = bodyOf(req);

    const csv = typeof body['csv'] === 'string' ? body['csv'] : '';
    const file = typeof body['file'] === 'string' ? body['file'] : '';
    const filename = typeof body['filename'] === 'string' ? body['filename'] : '';
    const rows = body['rows'];

    if (csv.trim() === '' && file.trim() === '' && !Array.isArray(rows)) {
      throw badRequest('Provide "csv" text, a base64 "file", or a "rows" table.');
    }

    const operations = (
      typeof body['operations'] === 'object' && body['operations'] !== null
        ? body['operations']
        : {}
    ) as AnalysisOperations;

    const analysis = analyseData({
      ...(csv !== '' ? { csv } : {}),
      ...(file !== '' ? { file } : {}),
      ...(filename !== '' ? { filename } : {}),
      ...(Array.isArray(rows) ? { rows } : {}),
      operations,
      charts: chartTypes(body['charts']),
      title: typeof body['title'] === 'string' ? body['title'] : 'Data analysis',
      ...(typeof body['trendColumn'] === 'string' ? { trendColumn: body['trendColumn'] } : {}),
      ...(typeof body['compareBy'] === 'string' ? { compareBy: body['compareBy'] } : {}),
      ...(typeof body['forecastPeriods'] === 'number' ? { forecastPeriods: body['forecastPeriods'] } : {}),
      ...(typeof body['export'] === 'string' ? { export: body['export'] } : {}),
    });

    if (analysis === undefined) {
      throw badRequest('The table could not be read. Check that it is CSV or XLSX.');
    }

    recordActivity({
      userId,
      type: 'document_analysis',
      title: `Analysed ${analysis.profile.rows} rows`,
      entityType: 'dataset',
      actionUrl: '/assistants',
      metadata: { rows: analysis.profile.rows, columns: analysis.profile.columns, charts: analysis.charts.length },
    });

    res.json({
      sheet: analysis.table.sheetName ?? 'Sheet1',
      table: {
        headers: analysis.table.headers,
        rows: analysis.table.rows.slice(0, 200),
        truncated: analysis.table.rows.length > 200,
      },
      profile: analysis.profile,
      applied: analysis.applied,
      aggregations: analysis.aggregations,
      ...(analysis.trend !== undefined ? { trend: analysis.trend } : {}),
      ...(analysis.comparison !== undefined ? { comparison: analysis.comparison } : {}),
      charts: analysis.charts,
      chartData: analysis.chartData,
    });
  } catch (error) {
    next(error);
  }
});

dataAnalysisRouter.post('/chart', LIMITER, (req, res, next) => {
  try {
    requireUser(req);
    const body = bodyOf(req);
    const type = typeof body['type'] === 'string' ? body['type'] : 'bar';
    if (!(CHART_TYPES as readonly string[]).includes(type)) {
      throw badRequest(`"type" must be one of ${CHART_TYPES.join(', ')}`);
    }

    const labels = Array.isArray(body['labels'])
      ? body['labels'].filter((entry): entry is string => typeof entry === 'string').slice(0, 200)
      : [];
    const rawSeries = Array.isArray(body['series']) ? body['series'] : [];
    const series: ChartSeries[] = rawSeries.slice(0, 8).map((entry, index) => {
      const record = typeof entry === 'object' && entry !== null ? (entry as Record<string, unknown>) : {};
      const values = Array.isArray(record['values'])
        ? record['values']
            .filter((value): value is number => typeof value === 'number' && Number.isFinite(value))
            .slice(0, 200)
        : [];
      return {
        key: typeof record['key'] === 'string' ? record['key'] : `series_${index + 1}`,
        label: typeof record['label'] === 'string' ? record['label'] : `Series ${index + 1}`,
        values,
      };
    });

    if (series.length === 0) throw badRequest('"series" must contain at least one series');

    const config: ChartConfig = {
      type: type as ChartType,
      title: typeof body['title'] === 'string' ? body['title'].slice(0, 200) : 'Chart',
      labels: labels.length > 0 ? labels : series[0]?.values.map((_value: number, index: number) => String(index + 1)) ?? [],
      series,
    };

    const png = chartToPng(config);
    res.json({
      config,
      svg: chartToSvg(config),
      png: png.toString('base64'),
      pngMimeType: 'image/png',
    });
  } catch (error) {
    next(error);
  }
});

dataAnalysisRouter.post('/export', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const body = bodyOf(req);
    const format = typeof body['format'] === 'string' ? body['format'].toLowerCase() : 'csv';
    if (!['csv', 'xlsx', 'json'].includes(format)) {
      throw badRequest('"format" must be "csv", "xlsx" or "json"');
    }

    const parsed = parseTable({
      ...(typeof body['csv'] === 'string' ? { csv: body['csv'] } : {}),
      ...(typeof body['file'] === 'string' ? { base64: body['file'] } : {}),
      ...(typeof body['filename'] === 'string' ? { filename: body['filename'] } : {}),
    });
    if (!parsed.ok) throw badRequest(parsed.error);

    const operations = (
      typeof body['operations'] === 'object' && body['operations'] !== null
        ? body['operations']
        : {}
    ) as AnalysisOperations;
    const { table } = applyOperations(parsed.table, operations);
    const safeTitle = (typeof body['title'] === 'string' ? body['title'] : 'dataset')
      .replace(/[^a-z0-9]+/gi, '-')
      .replace(/^-|-$/g, '') || 'dataset';

    if (format === 'json') {
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${safeTitle}.json"`);
      res.send(tableToJson(table));
      return;
    }
    if (format === 'xlsx') {
      const workbook = buildXlsx({ name: 'Analysis', headers: table.headers, rows: table.rows as CellValue[][] });
      res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
      res.setHeader('Content-Disposition', `attachment; filename="${safeTitle}.xlsx"`);
      res.send(workbook);
      return;
    }

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${safeTitle}.csv"`);
    res.send(tableToCsv(table));
    void userId;
  } catch (error) {
    next(error);
  }
});

/**
 * POST /api/data-analysis/report
 *
 * Runs the same analysis and renders a downloadable Markdown/HTML/PDF report.
 * Every figure is derived from the uploaded table.
 */
dataAnalysisRouter.post('/report', LIMITER, (req, res, next) => {
  try {
    const userId = requireUser(req);
    const body = bodyOf(req);
    const csv = typeof body['csv'] === 'string' ? body['csv'] : '';
    const file = typeof body['file'] === 'string' ? body['file'] : '';
    const rows = body['rows'];
    if (csv.trim() === '' && file.trim() === '' && !Array.isArray(rows)) {
      throw badRequest('Provide "csv" text, a base64 "file", or a "rows" table.');
    }

    const formatRaw = typeof body['format'] === 'string' ? body['format'].toLowerCase() : 'markdown';
    if (!['markdown', 'html', 'pdf'].includes(formatRaw)) {
      throw badRequest('"format" must be "markdown", "html" or "pdf"');
    }

    const analysis = analyseData({
      ...(csv !== '' ? { csv } : {}),
      ...(file !== '' ? { file } : {}),
      ...(typeof body['filename'] === 'string' ? { filename: body['filename'] } : {}),
      ...(Array.isArray(rows) ? { rows } : {}),
      operations:
        typeof body['operations'] === 'object' && body['operations'] !== null ? body['operations'] : {},
      charts: chartTypes(body['charts']),
      title: typeof body['title'] === 'string' ? body['title'] : 'Data analysis report',
      ...(typeof body['trendColumn'] === 'string' ? { trendColumn: body['trendColumn'] } : {}),
      ...(typeof body['compareBy'] === 'string' ? { compareBy: body['compareBy'] } : {}),
      ...(typeof body['forecastPeriods'] === 'number' ? { forecastPeriods: body['forecastPeriods'] } : {}),
    });
    if (analysis === undefined) {
      throw badRequest('The table could not be read. Check that it is CSV or XLSX.');
    }

    const report = buildAnalyticalReport({
      analysis,
      title: typeof body['title'] === 'string' ? body['title'] : 'Data analysis report',
      format: formatRaw as ReportFormat,
    });

    recordActivity({
      userId,
      type: 'export_complete',
      title: `Generated a ${formatRaw} analytical report`,
      entityType: 'dataset',
      actionUrl: '/assistants',
      metadata: { rows: analysis.profile.rows, format: formatRaw },
    });

    res.setHeader('Cache-Control', 'private, no-store');
    res.status(201).json({ report });
  } catch (error) {
    next(error);
  }
});

/** File analysis shares the parser; kept as its own route for the File tool. */
dataAnalysisRouter.post('/file-summary', LIMITER, (req, res, next) => {
  try {
    requireUser(req);
    const body = bodyOf(req);
    const text = typeof body['text'] === 'string' ? body['text'] : '';
    if (text.trim() === '') throw badRequest('Provide the extracted "text" of the file.');
    res.json({ analysis: analyseFile({ text, filename: body['filename'] }) });
  } catch (error) {
    next(error);
  }
});

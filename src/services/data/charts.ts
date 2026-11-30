/**
 * Chart configurations, SVG renders and PNG rasters (Section 13.3).
 *
 * The same `ChartConfig` drives all three outputs: the browser can redraw it
 * interactively from the config, the SVG is what an inline preview embeds, and
 * the PNG is the downloadable image. No dependency is used, which keeps a chart
 * request from pulling a headless browser into the deployment.
 */

import { deflateSync } from 'node:zlib';

export const CHART_TYPES = ['bar', 'line', 'pie', 'scatter', 'histogram', 'area', 'heatmap'] as const;
export type ChartType = (typeof CHART_TYPES)[number];

export interface ChartSeries {
  key: string;
  label: string;
  values: number[];
}

export interface ChartConfig {
  type: ChartType;
  title: string;
  labels: string[];
  series: ChartSeries[];
}

const PALETTE = ['#3b82f6', '#ef4444', '#22a060', '#f59e0b', '#8b5cf6', '#ec4899', '#14b8a6', '#64748b'];

function escapeXml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function bounds(config: ChartConfig): { min: number; max: number } {
  const values = config.series.flatMap((series) => series.values).filter((value) => Number.isFinite(value));
  if (values.length === 0) return { min: 0, max: 1 };
  const min = Math.min(0, ...values);
  const max = Math.max(...values);
  return { min, max: max === min ? min + 1 : max };
}

function histograms(config: ChartConfig, bins = 10): { labels: string[]; counts: number[] } {
  const values = config.series.flatMap((series) => series.values).filter((value) => Number.isFinite(value));
  if (values.length === 0) return { labels: [], counts: [] };
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max === min ? 1 : max - min;
  const counts = new Array<number>(bins).fill(0);
  for (const value of values) {
    const index = Math.min(bins - 1, Math.floor(((value - min) / span) * bins));
    counts[index] = (counts[index] ?? 0) + 1;
  }
  const labels = counts.map((_unused, index) => {
    const from = min + (span * index) / bins;
    const to = min + (span * (index + 1)) / bins;
    return `${from.toFixed(1)}–${to.toFixed(1)}`;
  });
  return { labels, counts };
}

interface Geometry {
  width: number;
  height: number;
  left: number;
  right: number;
  top: number;
  bottom: number;
  plotWidth: number;
  plotHeight: number;
}

function geometry(width: number, height: number): Geometry {
  const left = 56;
  const right = width - 20;
  const top = 42;
  const bottom = height - 46;
  return {
    width,
    height,
    left,
    right,
    top,
    bottom,
    plotWidth: right - left,
    plotHeight: bottom - top,
  };
}

function xAt(geometryValue: Geometry, index: number, count: number): number {
  if (count <= 1) return geometryValue.left + geometryValue.plotWidth / 2;
  return geometryValue.left + (index / (count - 1)) * geometryValue.plotWidth;
}

function yAt(geometryValue: Geometry, value: number, min: number, max: number): number {
  const ratio = (value - min) / (max - min || 1);
  return geometryValue.bottom - ratio * geometryValue.plotHeight;
}

/** Renders the chart as a standalone SVG document. */
export function chartToSvg(config: ChartConfig): string {
  const width = 640;
  const height = 360;
  const geometryValue = geometry(width, height);
  const { min, max } = bounds(config);
  const parts: string[] = [];

  const axis = (): string =>
    `<line x1="${geometryValue.left}" y1="${geometryValue.top}" x2="${geometryValue.left}" y2="${geometryValue.bottom}" stroke="#cbd5e1"/>` +
    `<line x1="${geometryValue.left}" y1="${geometryValue.bottom}" x2="${geometryValue.right}" y2="${geometryValue.bottom}" stroke="#cbd5e1"/>`;

  const type = config.type;

  if (type === 'pie') {
    const values = config.series[0]?.values ?? [];
    const total = values.reduce((sum, value) => sum + Math.max(0, value), 0) || 1;
    const cx = width / 2;
    const cy = height / 2 + 8;
    const radius = 112;
    let angle = -Math.PI / 2;
    values.forEach((value, index) => {
      const slice = (Math.max(0, value) / total) * Math.PI * 2;
      const end = angle + slice;
      const large = slice > Math.PI ? 1 : 0;
      const x1 = cx + radius * Math.cos(angle);
      const y1 = cy + radius * Math.sin(angle);
      const x2 = cx + radius * Math.cos(end);
      const y2 = cy + radius * Math.sin(end);
      parts.push(
        `<path d="M ${cx} ${cy} L ${x1.toFixed(1)} ${y1.toFixed(1)} A ${radius} ${radius} 0 ${large} 1 ${x2.toFixed(1)} ${y2.toFixed(1)} Z" fill="${PALETTE[index % PALETTE.length]}"/>`,
      );
      angle = end;
    });
  } else if (type === 'heatmap') {
    const values = config.series.flatMap((series) => series.values);
    const low = Math.min(...values, 0);
    const high = Math.max(...values, 1);
    const columns = Math.max(1, config.series.length);
    const rows = Math.max(1, config.labels.length);
    const cellWidth = geometryValue.plotWidth / columns;
    const cellHeight = geometryValue.plotHeight / rows;
    config.labels.forEach((_label, rowIndex) => {
      config.series.forEach((series, columnIndex) => {
        const value = series.values[rowIndex] ?? low;
        const ratio = (value - low) / (high - low || 1);
        const hue = Math.round(220 - ratio * 220);
        parts.push(
          `<rect x="${(geometryValue.left + columnIndex * cellWidth).toFixed(1)}" y="${(geometryValue.top + rowIndex * cellHeight).toFixed(1)}" width="${cellWidth.toFixed(1)}" height="${cellHeight.toFixed(1)}" fill="hsl(${hue}, 80%, 60%)" stroke="#fff" stroke-width="1"/>`,
        );
      });
    });
  } else if (type === 'histogram') {
    const histogram = histograms(config, 10);
    const maxCount = Math.max(...histogram.counts, 1);
    const slot = geometryValue.plotWidth / Math.max(histogram.counts.length, 1);
    histogram.counts.forEach((count, index) => {
      const barHeight = (count / maxCount) * geometryValue.plotHeight;
      parts.push(
        `<rect x="${(geometryValue.left + index * slot + 3).toFixed(1)}" y="${(geometryValue.bottom - barHeight).toFixed(1)}" width="${Math.max(1, slot - 6).toFixed(1)}" height="${barHeight.toFixed(1)}" fill="${PALETTE[0]}"/>`,
      );
    });
  } else if (type === 'bar') {
    const seriesCount = Math.max(1, config.series.length);
    const slot = geometryValue.plotWidth / Math.max(config.labels.length, 1);
    const barWidth = Math.max(2, (slot - 8) / seriesCount);
    config.series.forEach((series, seriesIndex) => {
      series.values.forEach((value, index) => {
        const x = geometryValue.left + index * slot + 4 + seriesIndex * barWidth;
        const y = yAt(geometryValue, value, min, max);
        parts.push(
          `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${barWidth.toFixed(1)}" height="${(geometryValue.bottom - y).toFixed(1)}" fill="${PALETTE[seriesIndex % PALETTE.length]}"/>`,
        );
      });
    });
  } else if (type === 'scatter') {
    config.series.forEach((series, seriesIndex) => {
      series.values.forEach((value, index) => {
        const x = xAt(geometryValue, index, series.values.length);
        const y = yAt(geometryValue, value, min, max);
        parts.push(
          `<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="4" fill="${PALETTE[seriesIndex % PALETTE.length]}"/>`,
        );
      });
    });
  } else {
    config.series.forEach((series, seriesIndex) => {
      const points = series.values
        .map((value, index) => {
          const x = xAt(geometryValue, index, series.values.length);
          const y = yAt(geometryValue, value, min, max);
          return `${x.toFixed(1)},${y.toFixed(1)}`;
        })
        .join(' ');
      if (type === 'area') {
        const first = xAt(geometryValue, 0, series.values.length);
        const last = xAt(geometryValue, series.values.length - 1, series.values.length);
        parts.push(
          `<polygon points="${first.toFixed(1)},${geometryValue.bottom} ${points} ${last.toFixed(1)},${geometryValue.bottom}" fill="${PALETTE[seriesIndex % PALETTE.length]}33" stroke="none"/>`,
        );
      }
      parts.push(
        `<polyline points="${points}" fill="none" stroke="${PALETTE[seriesIndex % PALETTE.length]}" stroke-width="2"/>`,
      );
    });
  }

  const legend = config.series
    .map(
      (series, index) =>
        `<rect x="${geometryValue.left + index * 130}" y="18" width="10" height="10" fill="${PALETTE[index % PALETTE.length]}"/>` +
        `<text x="${geometryValue.left + index * 130 + 16}" y="27" font-size="11" fill="#334155">${escapeXml(series.label)}</text>`,
    )
    .join('');

  return (
    `<?xml version="1.0" encoding="UTF-8"?>\n` +
    `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${escapeXml(config.title)}">` +
    `<rect width="${width}" height="${height}" fill="#ffffff"/>` +
    `<text x="${geometryValue.left}" y="16" font-size="13" font-weight="600" fill="#0f172a">${escapeXml(config.title)}</text>` +
    legend +
    axis() +
    parts.join('') +
    `</svg>`
  );
}

// ---------------------------------------------------------------------------
// PNG raster
// ---------------------------------------------------------------------------

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let index = 0; index < 256; index += 1) {
    let value = index;
    for (let bit = 0; bit < 8; bit += 1) {
      value = (value & 1) !== 0 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
    }
    table[index] = value >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of bytes) crc = (CRC_TABLE[(crc ^ byte) & 0xff] ?? 0) ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const name = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([name, data])), 0);
  return Buffer.concat([length, name, data, crc]);
}

/** Encodes an RGB pixel buffer as a PNG at 8 bits per channel. */
export function rasterToPng(width: number, height: number, rgb: Uint8Array): Buffer {
  const stride = width * 3;
  const raw = Buffer.alloc((stride + 1) * height);
  for (let row = 0; row < height; row += 1) {
    raw[row * (stride + 1)] = 0; // filter: none
    Buffer.from(rgb.subarray(row * stride, (row + 1) * stride)).copy(
      raw,
      row * (stride + 1) + 1,
    );
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  header[8] = 8;
  header[9] = 2; // truecolour
  header[10] = 0;
  header[11] = 0;
  header[12] = 0;
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

interface Canvas {
  width: number;
  height: number;
  pixels: Uint8Array;
}

function createCanvas(width: number, height: number): Canvas {
  const pixels = new Uint8Array(width * height * 3).fill(255);
  return { width, height, pixels };
}

function setPixel(canvas: Canvas, x: number, y: number, color: [number, number, number]): void {
  const px = Math.round(x);
  const py = Math.round(y);
  if (px < 0 || py < 0 || px >= canvas.width || py >= canvas.height) return;
  const at = (py * canvas.width + px) * 3;
  canvas.pixels[at] = color[0];
  canvas.pixels[at + 1] = color[1];
  canvas.pixels[at + 2] = color[2];
}

function fillRect(
  canvas: Canvas,
  x: number,
  y: number,
  width: number,
  height: number,
  color: [number, number, number],
): void {
  for (let py = Math.round(y); py < Math.round(y + height); py += 1) {
    for (let px = Math.round(x); px < Math.round(x + width); px += 1) setPixel(canvas, px, py, color);
  }
}

function drawLine(
  canvas: Canvas,
  x1: number,
  y1: number,
  x2: number,
  y2: number,
  color: [number, number, number],
  thickness = 2,
): void {
  const steps = Math.max(Math.abs(x2 - x1), Math.abs(y2 - y1), 1);
  for (let step = 0; step <= steps; step += 1) {
    const x = x1 + ((x2 - x1) * step) / steps;
    const y = y1 + ((y2 - y1) * step) / steps;
    for (let ox = 0; ox < thickness; ox += 1) {
      for (let oy = 0; oy < thickness; oy += 1) setPixel(canvas, x + ox, y + oy, color);
    }
  }
}

function hexToRgb(hex: string): [number, number, number] {
  const value = hex.replace('#', '');
  return [
    Number.parseInt(value.slice(0, 2), 16),
    Number.parseInt(value.slice(2, 4), 16),
    Number.parseInt(value.slice(4, 6), 16),
  ];
}

/** Renders the chart geometry as a PNG. Text is omitted (no font renderer). */
export function chartToPng(config: ChartConfig, width = 640, height = 360): Buffer {
  const canvas = createCanvas(width, height);
  const geometryValue = geometry(width, height);
  const { min, max } = bounds(config);
  const axisColor: [number, number, number] = [203, 213, 225];

  drawLine(canvas, geometryValue.left, geometryValue.top, geometryValue.left, geometryValue.bottom, axisColor, 1);
  drawLine(canvas, geometryValue.left, geometryValue.bottom, geometryValue.right, geometryValue.bottom, axisColor, 1);

  if (config.type === 'pie') {
    const values = config.series[0]?.values ?? [];
    const total = values.reduce((sum, value) => sum + Math.max(0, value), 0) || 1;
    const cx = width / 2;
    const cy = height / 2;
    const radius = 110;
    let angle = -Math.PI / 2;
    const slices = values.map((value, index) => {
      const slice = (Math.max(0, value) / total) * Math.PI * 2;
      const entry = { start: angle, end: angle + slice, color: hexToRgb(PALETTE[index % PALETTE.length] ?? '#3b82f6') };
      angle += slice;
      return entry;
    });
    for (let y = Math.round(cy - radius); y < cy + radius; y += 1) {
      for (let x = Math.round(cx - radius); x < cx + radius; x += 1) {
        const dx = x - cx;
        const dy = y - cy;
        if (dx * dx + dy * dy > radius * radius) continue;
        let theta = Math.atan2(dy, dx);
        if (theta < -Math.PI / 2) theta += Math.PI * 2;
        const slice = slices.find((entry) => theta >= entry.start && theta < entry.end) ?? slices[0];
        if (slice) setPixel(canvas, x, y, slice.color);
      }
    }
  } else if (config.type === 'heatmap') {
    const values = config.series.flatMap((series) => series.values);
    const low = Math.min(...values, 0);
    const high = Math.max(...values, 1);
    const columns = Math.max(1, config.series.length);
    const rows = Math.max(1, config.labels.length);
    const cellWidth = geometryValue.plotWidth / columns;
    const cellHeight = geometryValue.plotHeight / rows;
    config.series.forEach((series, columnIndex) => {
      series.values.forEach((value, rowIndex) => {
        const ratio = (value - low) / (high - low || 1);
        fillRect(
          canvas,
          geometryValue.left + columnIndex * cellWidth,
          geometryValue.top + rowIndex * cellHeight,
          cellWidth,
          cellHeight,
          [Math.round(220 - ratio * 220), Math.round(120 + ratio * 40), 200],
        );
      });
    });
  } else if (config.type === 'histogram') {
    const histogram = histograms(config, 10);
    const maxCount = Math.max(...histogram.counts, 1);
    const slot = geometryValue.plotWidth / Math.max(histogram.counts.length, 1);
    histogram.counts.forEach((count, index) => {
      const barHeight = (count / maxCount) * geometryValue.plotHeight;
      fillRect(
        canvas,
        geometryValue.left + index * slot + 3,
        geometryValue.bottom - barHeight,
        Math.max(1, slot - 6),
        barHeight,
        hexToRgb(PALETTE[0] ?? '#3b82f6'),
      );
    });
  } else if (config.type === 'bar') {
    const seriesCount = Math.max(1, config.series.length);
    const slot = geometryValue.plotWidth / Math.max(config.labels.length, 1);
    const barWidth = Math.max(2, (slot - 8) / seriesCount);
    config.series.forEach((series, seriesIndex) => {
      series.values.forEach((value, index) => {
        const y = yAt(geometryValue, value, min, max);
        fillRect(
          canvas,
          geometryValue.left + index * slot + 4 + seriesIndex * barWidth,
          y,
          barWidth,
          geometryValue.bottom - y,
          hexToRgb(PALETTE[seriesIndex % PALETTE.length] ?? '#3b82f6'),
        );
      });
    });
  } else if (config.type === 'scatter') {
    config.series.forEach((series, seriesIndex) => {
      const color = hexToRgb(PALETTE[seriesIndex % PALETTE.length] ?? '#3b82f6');
      series.values.forEach((value, index) => {
        const x = xAt(geometryValue, index, series.values.length);
        const y = yAt(geometryValue, value, min, max);
        fillRect(canvas, x - 3, y - 3, 6, 6, color);
      });
    });
  } else {
    config.series.forEach((series, seriesIndex) => {
      const color = hexToRgb(PALETTE[seriesIndex % PALETTE.length] ?? '#3b82f6');
      let previous: { x: number; y: number } | undefined;
      series.values.forEach((value, index) => {
        const point = {
          x: xAt(geometryValue, index, series.values.length),
          y: yAt(geometryValue, value, min, max),
        };
        if (previous !== undefined) drawLine(canvas, previous.x, previous.y, point.x, point.y, color, 2);
        if (config.type === 'area') {
          fillRect(canvas, point.x, point.y, 1, geometryValue.bottom - point.y, color);
        }
        previous = point;
      });
    });
  }

  return rasterToPng(width, height, canvas.pixels);
}

/** One chart per requested type, all sharing the same first numeric series. */
export function buildDefaultCharts(
  table: { headers: string[]; rows: Array<Array<string | number | null>> },
  types: readonly ChartType[],
  title: string,
): Array<{ config: ChartConfig; svg: string }> {
  const numericIndexes = table.headers
    .map((_header, index) => index)
    .filter((index) =>
      table.rows.every((row) => {
        const value = row[index];
        return value === null || value === '' || Number.isFinite(Number(value));
      }),
    );
  const labelIndex = table.headers.findIndex((_header, index) => !numericIndexes.includes(index));
  const metricIndex = numericIndexes[0] ?? 1;

  const labels = table.rows.slice(0, 24).map((row, index) =>
    labelIndex === -1 ? `Row ${index + 1}` : String(row[labelIndex] ?? `Row ${index + 1}`),
  );
  const values = table.rows.slice(0, 24).map((row) => {
    const value = row[metricIndex];
    return Number.isFinite(Number(value)) ? Number(value) : 0;
  });

  const config: ChartConfig = {
    type: types[0] ?? 'bar',
    title,
    labels,
    series: [{ key: table.headers[metricIndex] ?? 'value', label: table.headers[metricIndex] ?? 'value', values }],
  };

  return types.map((type) => {
    const typed: ChartConfig = { ...config, type };
    return { config: typed, svg: chartToSvg(typed) };
  });
}

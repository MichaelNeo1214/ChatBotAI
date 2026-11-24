/**
 * Deterministic synthetic renderer.
 *
 * The app ships a documented offline mode (`AI_PROVIDER=mock`) where chat returns
 * canned replies instead of calling a vendor. Image generation needs the same
 * thing: without it, the whole slice — generate, persist, browse the library,
 * edit a version — would be untestable offline and unusable on a fresh clone.
 *
 * The output is real PNG pixels derived from the prompt text, so every flow
 * downstream (storage, thumbnail, download, crop, version history) exercises the
 * production code path. It is labelled `provider: "demo"` everywhere it surfaces;
 * it is never presented as a model's work.
 */

import { encodePng } from './png.ts';

export interface SyntheticImage {
  bytes: Uint8Array;
  width: number;
  height: number;
}

/** FNV-1a, so the same prompt always paints the same picture. */
function hashOf(value: string): number {
  let hash = 0x81_1c_9d_c5;
  for (let i = 0; i < value.length; i += 1) {
    hash ^= value.charCodeAt(i);
    hash = Math.imul(hash, 0x01_00_01_93);
  }
  return hash >>> 0;
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hp = (((h % 360) + 360) % 360) / 60;
  const x = c * (1 - Math.abs((hp % 2) - 1));
  const [r1, g1, b1] =
    hp < 1 ? [c, x, 0]
    : hp < 2 ? [x, c, 0]
    : hp < 3 ? [0, c, x]
    : hp < 4 ? [0, x, c]
    : hp < 5 ? [x, 0, c]
    : [c, 0, x];
  const m = l - c / 2;
  return [
    Math.round((r1 + m) * 255),
    Math.round((g1 + m) * 255),
    Math.round((b1 + m) * 255),
  ];
}

const clampByte = (value: number): number => Math.max(0, Math.min(255, Math.round(value)));

/**
 * Paints a placeholder for a prompt.
 *
 * The result is a soft two-tone gradient with a lit subject, a horizon band and
 * a vignette — deliberately abstract, because pretending to be a real render of
 * the prompt would be misleading.
 */
export function syntheticImage(options: {
  prompt: string;
  width: number;
  height: number;
  seed?: string;
}): SyntheticImage {
  const width = Math.max(8, Math.min(2048, Math.round(options.width)));
  const height = Math.max(8, Math.min(2048, Math.round(options.height)));
  const hash = hashOf(`${options.seed ?? ''}|${options.prompt}|${width}x${height}`);

  const baseHue = hash % 360;
  const accentHue = (baseHue + 40 + ((hash >>> 8) % 120)) % 360;
  const dark = hslToRgb(baseHue, 0.45, 0.22);
  const light = hslToRgb(accentHue, 0.55, 0.72);
  const accent = hslToRgb((accentHue + 180) % 360, 0.7, 0.6);

  const horizon = 0.55 + (((hash >>> 12) % 20) - 10) / 100;
  const centreX = width * (0.35 + ((hash >>> 16) % 30) / 100);
  const centreY = height * (horizon - 0.12);
  const radius = Math.min(width, height) * (0.16 + ((hash >>> 20) % 12) / 100);

  const data = new Uint8Array(width * height * 4);

  for (let y = 0; y < height; y += 1) {
    const v = y / Math.max(1, height - 1);
    const band = Math.abs(v - horizon) < 0.008 ? 0.18 : 0;

    for (let x = 0; x < width; x += 1) {
      const u = x / Math.max(1, width - 1);
      const mix = Math.min(1, Math.max(0, v * 0.85 + u * 0.15));

      let r = dark[0] + (light[0] - dark[0]) * mix;
      let g = dark[1] + (light[1] - dark[1]) * mix;
      let b = dark[2] + (light[2] - dark[2]) * mix;

      // A lit subject, so crops and resizes have an edge to preserve.
      const dx = (x - centreX) / radius;
      const dy = (y - centreY) / radius;
      const distance = Math.sqrt(dx * dx + dy * dy);
      if (distance < 1) {
        const falloff = (1 - distance) ** 2;
        r += (accent[0] - r) * falloff * 0.85;
        g += (accent[1] - g) * falloff * 0.85;
        b += (accent[2] - b) * falloff * 0.85;
      }

      if (band > 0) {
        r += (255 - r) * band;
        g += (255 - g) * band;
        b += (255 - b) * band;
      }

      // Vignette keeps the corners visibly darker than the centre.
      const cx = (u - 0.5) * 2;
      const cy = (v - 0.5) * 2;
      const vignette = 1 - Math.min(0.45, (cx * cx + cy * cy) * 0.18);
      const index = (y * width + x) * 4;
      data[index] = clampByte(r * vignette);
      data[index + 1] = clampByte(g * vignette);
      data[index + 2] = clampByte(b * vignette);
      data[index + 3] = 255;
    }
  }

  return { bytes: encodePng({ width, height, data }), width, height };
}

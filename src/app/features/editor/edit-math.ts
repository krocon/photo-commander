/**
 * Pure TypeScript reference implementation of the Photo Commander non-destructive edit engine
 * (`A52`, `A54`, Design §4). Replicates `src-tauri/src/image/edit/` bit-for-bit to `<= 1/255`
 * across all 25 golden vectors in `tests/edit-vectors.json`. Zero DOM dependencies.
 */
import type { EditOp } from '../../core/sidecar/sidecar.models';

export const LUMA_R = 0.2126;
export const LUMA_G = 0.7152;
export const LUMA_B = 0.0722;

export const WB_TEMP_COEFF = 0.006;
export const WB_TINT_RB_COEFF = 0.002;
export const WB_TINT_G_COEFF = -0.004;

export const BRIGHTNESS_BELL = 0.25;
export const BRIGHTNESS_SHIFT = 0.15;
export const CONTRAST_SCALE = 0.85;

export const HIGHLIGHTS_LO = 0.45;
export const HIGHLIGHTS_HI = 1.0;
export const HIGHLIGHTS_EV_PER_UNIT = 0.015;

export const SHADOWS_LO = 0.0;
export const SHADOWS_HI = 0.55;
export const SHADOWS_EV_PER_UNIT = 0.015;

export const WHITES_LO = 0.65;
export const WHITES_HI = 1.0;
export const WHITES_EV_PER_UNIT = 0.008;

export const BLACKS_LO = 0.0;
export const BLACKS_HI = 0.35;
export const BLACKS_SHIFT = 0.15;

export const VIBRANCE_SKIN_EDGE = 0.15;
export const VIBRANCE_SKIN_PROTECT = 0.55;

export const DEFAULT_MONO_RED = 0.3;
export const DEFAULT_MONO_GREEN = 0.59;
export const DEFAULT_MONO_BLUE = 0.11;

export const CURVE_LUT_LEN = 1024;
const CURVE_LAST_IDX = CURVE_LUT_LEN - 1;

export const SHARPEN_REF_SIDE = 2000;
export const SHARPEN_MIN_SIGMA = 0.5;
export const SHARPEN_MAX_SIGMA = 16.0;
export const SHARPEN_MAX_STRENGTH = 1.5;

export type RenderQuality = 'fast' | 'high';

export type CurvePoint = readonly [number, number];

export interface WorkingRgb {
  width: number;
  height: number;
  /** Packed linear-light RGB (`length === width * height * 3`). */
  data: Float32Array;
}

export function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

export function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = clamp((x - edge0) / (edge1 - edge0), 0, 1);
  return t * t * (3 - 2 * t);
}

export function luma(r: number, g: number, b: number): number {
  return LUMA_R * r + LUMA_G * g + LUMA_B * b;
}

export function srgbToLinear(v: number): number {
  if (!Number.isFinite(v) || v <= 0) return 0;
  if (v <= 0.04045) return v / 12.92;
  return Math.pow((v + 0.055) / 1.055, 2.4);
}

export function linearToSrgb(c: number): number {
  if (!Number.isFinite(c) || c <= 0) return 0;
  if (c >= 1) return 1;
  if (c <= 0.0031308) return c * 12.92;
  return 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
}

export function linearToSrgbU8(c: number): number {
  return Math.min(255, Math.max(0, Math.floor(linearToSrgb(c) * 255 + 0.5)));
}

const SRGB_U8_LUT = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  SRGB_U8_LUT[i] = srgbToLinear(i / 255);
}

export function workingFromRgba8(
  width: number,
  height: number,
  rgba: Uint8ClampedArray | Uint8Array,
): WorkingRgb {
  const n = width * height;
  const data = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const si = i * 4;
    const di = i * 3;
    data[di] = SRGB_U8_LUT[rgba[si]];
    data[di + 1] = SRGB_U8_LUT[rgba[si + 1]];
    data[di + 2] = SRGB_U8_LUT[rgba[si + 2]];
  }
  return { width, height, data };
}

export function workingFromRgbTriplets(
  width: number,
  height: number,
  pixels: readonly (readonly [number, number, number])[],
): WorkingRgb {
  const data = new Float32Array(width * height * 3);
  for (let i = 0; i < pixels.length; i++) {
    const [r, g, b] = pixels[i];
    const di = i * 3;
    data[di] = SRGB_U8_LUT[r];
    data[di + 1] = SRGB_U8_LUT[g];
    data[di + 2] = SRGB_U8_LUT[b];
  }
  return { width, height, data };
}

export function workingToRgba8(img: WorkingRgb): Uint8ClampedArray {
  const n = img.width * img.height;
  const out = new Uint8ClampedArray(n * 4);
  const src = img.data;
  for (let i = 0; i < n; i++) {
    const si = i * 3;
    const di = i * 4;
    out[di] = linearToSrgbU8(src[si]);
    out[di + 1] = linearToSrgbU8(src[si + 1]);
    out[di + 2] = linearToSrgbU8(src[si + 2]);
    out[di + 3] = 255;
  }
  return out;
}

export function workingToRgbTriplets(img: WorkingRgb): [number, number, number][] {
  const n = img.width * img.height;
  const out: [number, number, number][] = new Array(n);
  const src = img.data;
  for (let i = 0; i < n; i++) {
    const si = i * 3;
    out[i] = [linearToSrgbU8(src[si]), linearToSrgbU8(src[si + 1]), linearToSrgbU8(src[si + 2])];
  }
  return out;
}

// ---- Fritsch-Carlson monotone cubic Hermite LUT (1024 entries) -----------------------------

export function isIdentityCurve(points: readonly CurvePoint[] | undefined): boolean {
  if (!points || points.length < 2) return true;
  if (points[0][0] !== 0 || points[points.length - 1][0] !== 1) return false;
  return points.every(([x, y]) => Math.abs(x - y) < 1e-6);
}

export function buildCurveLut(points: readonly CurvePoint[]): Float32Array {
  const n = points.length;
  const h = new Float32Array(n - 1);
  const delta = new Float32Array(n - 1);
  for (let k = 0; k < n - 1; k++) {
    const dx = Math.max(points[k + 1][0] - points[k][0], 1e-7);
    const dy = points[k + 1][1] - points[k][1];
    h[k] = dx;
    delta[k] = dy / dx;
  }

  const m = new Float32Array(n);
  m[0] = delta[0];
  m[n - 1] = delta[n - 2];
  for (let k = 1; k < n - 1; k++) {
    m[k] = delta[k - 1] * delta[k] <= 0 ? 0 : 0.5 * (delta[k - 1] + delta[k]);
  }

  for (let k = 0; k < n - 1; k++) {
    if (Math.abs(delta[k]) < 1e-12) {
      m[k] = 0;
      m[k + 1] = 0;
    } else {
      const alpha = Math.max(m[k] / delta[k], 0);
      const beta = Math.max(m[k + 1] / delta[k], 0);
      const normSq = alpha * alpha + beta * beta;
      if (normSq > 9) {
        const tau = 3 / Math.sqrt(normSq);
        m[k] = tau * alpha * delta[k];
        m[k + 1] = tau * beta * delta[k];
      }
    }
  }

  const samples = new Float32Array(CURVE_LUT_LEN);
  let seg = 0;
  for (let i = 0; i < CURVE_LUT_LEN; i++) {
    const x = i / CURVE_LAST_IDX;
    if (x <= points[0][0]) {
      samples[i] = clamp(points[0][1], 0, 1);
      continue;
    }
    if (x >= points[n - 1][0]) {
      samples[i] = clamp(points[n - 1][1], 0, 1);
      continue;
    }
    while (seg + 1 < n - 1 && x > points[seg + 1][0]) {
      seg++;
    }
    const t = clamp((x - points[seg][0]) / h[seg], 0, 1);
    const t2 = t * t;
    const t3 = t2 * t;
    const h00 = 2 * t3 - 3 * t2 + 1;
    const h10 = t3 - 2 * t2 + t;
    const h01 = -2 * t3 + 3 * t2;
    const h11 = t3 - t2;
    const y =
      h00 * points[seg][1] +
      h10 * h[seg] * m[seg] +
      h01 * points[seg + 1][1] +
      h11 * h[seg] * m[seg + 1];
    samples[i] = clamp(y, 0, 1);
  }
  return samples;
}

export function sampleCurveLut(lut: Float32Array, v: number): number {
  const pos = clamp(v, 0, 1) * CURVE_LAST_IDX;
  const idx = Math.min(Math.floor(pos), CURVE_LUT_LEN - 2);
  const frac = pos - idx;
  return lut[idx] + (lut[idx + 1] - lut[idx]) * frac;
}

/** Builds a combined `[master, red, green, blue]` RGBA8 1024×1 LUT for WebGL2 `curves`. */
export function buildCombinedCurveTexture(params: Record<string, unknown>): Uint8Array | null {
  const masterPts = parseCurveChannel(params['master']);
  const redPts = parseCurveChannel(params['red']);
  const greenPts = parseCurveChannel(params['green']);
  const bluePts = parseCurveChannel(params['blue']);
  const mLut = masterPts && !isIdentityCurve(masterPts) ? buildCurveLut(masterPts) : null;
  const rLut = redPts && !isIdentityCurve(redPts) ? buildCurveLut(redPts) : null;
  const gLut = greenPts && !isIdentityCurve(greenPts) ? buildCurveLut(greenPts) : null;
  const bLut = bluePts && !isIdentityCurve(bluePts) ? buildCurveLut(bluePts) : null;
  if (!mLut && !rLut && !gLut && !bLut) return null;
  const tex = new Uint8Array(CURVE_LUT_LEN * 4);
  for (let i = 0; i < CURVE_LUT_LEN; i++) {
    const v = i / CURVE_LAST_IDX;
    const mv = mLut ? mLut[i] : v;
    const rv = rLut ? sampleCurveLut(rLut, mv) : mv;
    const gv = gLut ? sampleCurveLut(gLut, mv) : mv;
    const bv = bLut ? sampleCurveLut(bLut, mv) : mv;
    tex[i * 4] = Math.min(255, Math.max(0, Math.round(rv * 255)));
    tex[i * 4 + 1] = Math.min(255, Math.max(0, Math.round(gv * 255)));
    tex[i * 4 + 2] = Math.min(255, Math.max(0, Math.round(bv * 255)));
    tex[i * 4 + 3] = 255;
  }
  return tex;
}

/** Same as `buildCombinedCurveTexture`, in `Float32Array` (RGB32F/RGBA32F or float lookup). */
export function buildCombinedCurveFloatLut(params: Record<string, unknown>): Float32Array | null {
  const masterPts = parseCurveChannel(params['master']);
  const redPts = parseCurveChannel(params['red']);
  const greenPts = parseCurveChannel(params['green']);
  const bluePts = parseCurveChannel(params['blue']);
  const mLut = masterPts && !isIdentityCurve(masterPts) ? buildCurveLut(masterPts) : null;
  const rLut = redPts && !isIdentityCurve(redPts) ? buildCurveLut(redPts) : null;
  const gLut = greenPts && !isIdentityCurve(greenPts) ? buildCurveLut(greenPts) : null;
  const bLut = bluePts && !isIdentityCurve(bluePts) ? buildCurveLut(bluePts) : null;
  if (!mLut && !rLut && !gLut && !bLut) return null;
  const lut = new Float32Array(CURVE_LUT_LEN * 4);
  for (let i = 0; i < CURVE_LUT_LEN; i++) {
    const v = i / CURVE_LAST_IDX;
    const mv = mLut ? mLut[i] : v;
    lut[i * 4] = rLut ? sampleCurveLut(rLut, mv) : mv;
    lut[i * 4 + 1] = gLut ? sampleCurveLut(gLut, mv) : mv;
    lut[i * 4 + 2] = bLut ? sampleCurveLut(bLut, mv) : mv;
    lut[i * 4 + 3] = 1;
  }
  return lut;
}

export function parseCurveChannel(value: unknown): CurvePoint[] | undefined {
  if (!Array.isArray(value) || value.length < 2) return undefined;
  const pts: CurvePoint[] = [];
  for (const item of value) {
    if (
      !Array.isArray(item) ||
      item.length !== 2 ||
      typeof item[0] !== 'number' ||
      typeof item[1] !== 'number'
    ) {
      return undefined;
    }
    pts.push([item[0], item[1]]);
  }
  return pts;
}

// ---- White balance gains helper (shared with WebGL2 uniforms) ------------------------------

export function whiteBalanceGains(temperature: number, tint: number): [number, number, number] {
  const kr = Math.pow(2, WB_TEMP_COEFF * temperature + WB_TINT_RB_COEFF * tint);
  const kg = Math.pow(2, WB_TINT_G_COEFF * tint);
  const kb = Math.pow(2, -WB_TEMP_COEFF * temperature + WB_TINT_RB_COEFF * tint);
  const norm = Math.max(LUMA_R * kr + LUMA_G * kg + LUMA_B * kb, 1e-6);
  return [kr / norm, kg / norm, kb / norm];
}

// ---- Gaussian sharpen helpers (shared with WebGL2) -----------------------------------------

export function effectiveSharpenSigma(radius: number, width: number, height: number): number {
  const longSide = Math.max(width, height);
  return clamp(radius * (longSide / SHARPEN_REF_SIDE), SHARPEN_MIN_SIGMA, SHARPEN_MAX_SIGMA);
}

export function gaussianHalfKernel(sigma: number): Float32Array {
  const half = Math.ceil(sigma * 3);
  const invTwoSigmaSq = 1 / (2 * sigma * sigma);
  const weights = new Float32Array(half + 1);
  let sum = 0;
  for (let k = 0; k <= half; k++) {
    const w = Math.exp(-(k * k) * invTwoSigmaSq);
    weights[k] = w;
    sum += k === 0 ? w : 2 * w;
  }
  const invSum = 1 / sum;
  for (let k = 0; k <= half; k++) {
    weights[k] *= invSum;
  }
  return weights;
}

// ---- Crop pixel bounds (shared with WebGL2) ------------------------------------------------

export interface CropBounds {
  readonly x0: number;
  readonly y0: number;
  readonly width: number;
  readonly height: number;
}

export function computeCropBounds(
  imgW: number,
  imgH: number,
  x: number,
  y: number,
  width: number,
  height: number,
): CropBounds {
  const x0 = Math.min(Math.round(x * imgW), Math.max(0, imgW - 1));
  const y0 = Math.min(Math.round(y * imgH), Math.max(0, imgH - 1));
  const x1 = clamp(Math.round((x + width) * imgW), x0 + 1, imgW);
  const y1 = clamp(Math.round((y + height) * imgH), y0 + 1, imgH);
  return { x0, y0, width: x1 - x0, height: y1 - y0 };
}

// ---- Point-wise op preparation & execution -------------------------------------------------

type PointFn = (data: Float32Array) => void;

function num(params: Record<string, unknown>, key: string, fallback = 0): number {
  const v = params[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

function makePointOp(op: EditOp): PointFn | 'spatial' | null {
  const p = op.params ?? {};
  switch (op.op) {
    case 'whiteBalance': {
      const t = num(p, 'temperature');
      const m = num(p, 'tint');
      if (t === 0 && m === 0) return null;
      const [gr, gg, gb] = whiteBalanceGains(t, m);
      return (data) => {
        for (let i = 0; i < data.length; i += 3) {
          data[i] = Math.max(data[i] * gr, 0);
          data[i + 1] = Math.max(data[i + 1] * gg, 0);
          data[i + 2] = Math.max(data[i + 2] * gb, 0);
        }
      };
    }
    case 'exposure': {
      const ev = num(p, 'ev');
      if (ev === 0) return null;
      const mult = Math.pow(2, ev);
      return (data) => {
        for (let i = 0; i < data.length; i++) {
          data[i] = Math.max(data[i] * mult, 0);
        }
      };
    }
    case 'brightness': {
      const val = num(p, 'value');
      if (val === 0) return null;
      const t = val / 100;
      return (data) => {
        for (let i = 0; i < data.length; i++) {
          const v = linearToSrgb(data[i]);
          const u = 2 * v - 1;
          const bell = 1 - u * u;
          data[i] = srgbToLinear(
            clamp(v + BRIGHTNESS_BELL * t * bell + BRIGHTNESS_SHIFT * t, 0, 1),
          );
        }
      };
    }
    case 'contrast': {
      const val = num(p, 'value');
      if (val === 0) return null;
      const k = Math.tan((Math.PI / 4) * (1 + CONTRAST_SCALE * (val / 100)));
      return (data) => {
        for (let i = 0; i < data.length; i++) {
          const v = linearToSrgb(data[i]);
          data[i] = srgbToLinear(clamp((v - 0.5) * k + 0.5, 0, 1));
        }
      };
    }
    case 'highlights': {
      const val = num(p, 'value');
      if (val === 0) return null;
      const evScale = val * HIGHLIGHTS_EV_PER_UNIT;
      return (data) => {
        for (let i = 0; i < data.length; i += 3) {
          const yp = linearToSrgb(luma(data[i], data[i + 1], data[i + 2]));
          const w = smoothstep(HIGHLIGHTS_LO, HIGHLIGHTS_HI, yp);
          if (w === 0) continue;
          const mult = Math.pow(2, w * evScale);
          data[i] = Math.max(data[i] * mult, 0);
          data[i + 1] = Math.max(data[i + 1] * mult, 0);
          data[i + 2] = Math.max(data[i + 2] * mult, 0);
        }
      };
    }
    case 'shadows': {
      const val = num(p, 'value');
      if (val === 0) return null;
      const evScale = val * SHADOWS_EV_PER_UNIT;
      return (data) => {
        for (let i = 0; i < data.length; i += 3) {
          const yp = linearToSrgb(luma(data[i], data[i + 1], data[i + 2]));
          const w = 1 - smoothstep(SHADOWS_LO, SHADOWS_HI, yp);
          if (w === 0) continue;
          const mult = Math.pow(2, w * evScale);
          data[i] = Math.max(data[i] * mult, 0);
          data[i + 1] = Math.max(data[i + 1] * mult, 0);
          data[i + 2] = Math.max(data[i + 2] * mult, 0);
        }
      };
    }
    case 'whites': {
      const val = num(p, 'value');
      if (val === 0) return null;
      const evScale = val * WHITES_EV_PER_UNIT;
      return (data) => {
        for (let i = 0; i < data.length; i += 3) {
          const yp = linearToSrgb(luma(data[i], data[i + 1], data[i + 2]));
          const w = smoothstep(WHITES_LO, WHITES_HI, yp);
          if (w === 0) continue;
          const mult = Math.pow(2, w * evScale);
          data[i] = Math.max(data[i] * mult, 0);
          data[i + 1] = Math.max(data[i + 1] * mult, 0);
          data[i + 2] = Math.max(data[i + 2] * mult, 0);
        }
      };
    }
    case 'blacks': {
      const val = num(p, 'value');
      if (val === 0) return null;
      const maxShift = (val / 100) * BLACKS_SHIFT;
      return (data) => {
        for (let i = 0; i < data.length; i += 3) {
          const yp = linearToSrgb(luma(data[i], data[i + 1], data[i + 2]));
          const w = 1 - smoothstep(BLACKS_LO, BLACKS_HI, yp);
          if (w === 0) continue;
          const shift = w * maxShift;
          for (let c = 0; c < 3; c++) {
            const ch = data[i + c];
            if (ch <= 1) {
              data[i + c] = srgbToLinear(clamp(linearToSrgb(ch) + shift, 0, 1));
            }
          }
        }
      };
    }
    case 'curves': {
      const masterPts = parseCurveChannel(p['master']);
      const redPts = parseCurveChannel(p['red']);
      const greenPts = parseCurveChannel(p['green']);
      const bluePts = parseCurveChannel(p['blue']);
      const mLut = masterPts && !isIdentityCurve(masterPts) ? buildCurveLut(masterPts) : null;
      const rLut = redPts && !isIdentityCurve(redPts) ? buildCurveLut(redPts) : null;
      const gLut = greenPts && !isIdentityCurve(greenPts) ? buildCurveLut(greenPts) : null;
      const bLut = bluePts && !isIdentityCurve(bluePts) ? buildCurveLut(bluePts) : null;
      if (!mLut && !rLut && !gLut && !bLut) return null;
      return (data) => {
        for (let i = 0; i < data.length; i += 3) {
          let sr = linearToSrgb(data[i]);
          let sg = linearToSrgb(data[i + 1]);
          let sb = linearToSrgb(data[i + 2]);
          if (mLut) {
            sr = sampleCurveLut(mLut, sr);
            sg = sampleCurveLut(mLut, sg);
            sb = sampleCurveLut(mLut, sb);
          }
          if (rLut) sr = sampleCurveLut(rLut, sr);
          if (gLut) sg = sampleCurveLut(gLut, sg);
          if (bLut) sb = sampleCurveLut(bLut, sb);
          data[i] = srgbToLinear(sr);
          data[i + 1] = srgbToLinear(sg);
          data[i + 2] = srgbToLinear(sb);
        }
      };
    }
    case 'saturation': {
      const val = num(p, 'value');
      if (val === 0) return null;
      const factor = 1 + val / 100;
      return (data) => {
        for (let i = 0; i < data.length; i += 3) {
          const r = data[i];
          const g = data[i + 1];
          const b = data[i + 2];
          const y = luma(r, g, b);
          data[i] = Math.max(y + (r - y) * factor, 0);
          data[i + 1] = Math.max(y + (g - y) * factor, 0);
          data[i + 2] = Math.max(y + (b - y) * factor, 0);
        }
      };
    }
    case 'vibrance': {
      const val = num(p, 'value');
      if (val === 0) return null;
      const amount = val / 100;
      return (data) => {
        for (let i = 0; i < data.length; i += 3) {
          const r = data[i];
          const g = data[i + 1];
          const b = data[i + 2];
          const sr = linearToSrgb(r);
          const sg = linearToSrgb(g);
          const sb = linearToSrgb(b);
          const maxC = Math.max(sr, sg, sb);
          const minC = Math.min(sr, sg, sb);
          const sat = maxC > 1e-6 ? (maxC - minC) / maxC : 0;
          const skin =
            smoothstep(0, VIBRANCE_SKIN_EDGE, sr - sg) * smoothstep(0, VIBRANCE_SKIN_EDGE, sg - sb);
          const skinFactor = amount > 0 ? 1 - VIBRANCE_SKIN_PROTECT * skin : 1;
          const factor = Math.max(1 + amount * (1 - sat) * skinFactor, 0);
          const y = luma(r, g, b);
          data[i] = Math.max(y + (r - y) * factor, 0);
          data[i + 1] = Math.max(y + (g - y) * factor, 0);
          data[i + 2] = Math.max(y + (b - y) * factor, 0);
        }
      };
    }
    case 'monochrome': {
      const r = num(p, 'red', DEFAULT_MONO_RED);
      const g = num(p, 'green', DEFAULT_MONO_GREEN);
      const b = num(p, 'blue', DEFAULT_MONO_BLUE);
      const sum = r + g + b;
      if (!Number.isFinite(sum) || sum <= 0) return null;
      const rw = r / sum;
      const gw = g / sum;
      const bw = b / sum;
      return (data) => {
        for (let i = 0; i < data.length; i += 3) {
          const sr = linearToSrgb(data[i]);
          const sg = linearToSrgb(data[i + 1]);
          const sb = linearToSrgb(data[i + 2]);
          const lin = srgbToLinear(clamp(rw * sr + gw * sg + bw * sb, 0, 1));
          data[i] = lin;
          data[i + 1] = lin;
          data[i + 2] = lin;
        }
      };
    }
    case 'rotate':
    case 'flip':
    case 'crop':
    case 'sharpen':
      return 'spatial';
    default:
      return null;
  }
}

// ---- Geometric & spatial ops ---------------------------------------------------------------

function applyRotate(img: WorkingRgb, degrees: number): WorkingRgb {
  const { width: w, height: h, data: src } = img;
  if (degrees !== 90 && degrees !== 180 && degrees !== 270) return img;
  const outW = degrees === 180 ? w : h;
  const outH = degrees === 180 ? h : w;
  const out = new Float32Array(outW * outH * 3);
  for (let dy = 0; dy < outH; dy++) {
    for (let dx = 0; dx < outW; dx++) {
      let sx: number;
      let sy: number;
      if (degrees === 90) {
        sx = dy;
        sy = h - 1 - dx;
      } else if (degrees === 180) {
        sx = w - 1 - dx;
        sy = h - 1 - dy;
      } else {
        sx = w - 1 - dy;
        sy = dx;
      }
      const si = (sy * w + sx) * 3;
      const di = (dy * outW + dx) * 3;
      out[di] = src[si];
      out[di + 1] = src[si + 1];
      out[di + 2] = src[si + 2];
    }
  }
  return { width: outW, height: outH, data: out };
}

function applyFlip(img: WorkingRgb, horizontal: boolean, vertical: boolean): WorkingRgb {
  if (!horizontal && !vertical) return img;
  const { width: w, height: h, data: src } = img;
  const out = new Float32Array(w * h * 3);
  for (let dy = 0; dy < h; dy++) {
    const sy = vertical ? h - 1 - dy : dy;
    for (let dx = 0; dx < w; dx++) {
      const sx = horizontal ? w - 1 - dx : dx;
      const si = (sy * w + sx) * 3;
      const di = (dy * w + dx) * 3;
      out[di] = src[si];
      out[di + 1] = src[si + 1];
      out[di + 2] = src[si + 2];
    }
  }
  return { width: w, height: h, data: out };
}

function catmullRom(x: number): number {
  const ax = Math.abs(x);
  if (ax < 1) return (1.5 * ax - 2.5) * ax * ax + 1;
  if (ax < 2) return ((-0.5 * ax + 2.5) * ax - 4) * ax + 2;
  return 0;
}

function applyCrop(
  img: WorkingRgb,
  x: number,
  y: number,
  width: number,
  height: number,
  angle: number,
  quality: RenderQuality,
): WorkingRgb {
  const { width: w, height: h, data: src } = img;
  if (w === 0 || h === 0) return img;
  const bounds = computeCropBounds(w, h, x, y, width, height);
  const { x0, y0, width: outW, height: outH } = bounds;

  if (Math.abs(angle) < 1e-6) {
    if (x0 === 0 && y0 === 0 && outW === w && outH === h) return img;
    const out = new Float32Array(outW * outH * 3);
    for (let row = 0; row < outH; row++) {
      const srcStart = ((y0 + row) * w + x0) * 3;
      out.set(src.subarray(srcStart, srcStart + outW * 3), row * outW * 3);
    }
    return { width: outW, height: outH, data: out };
  }

  const cx = w * 0.5;
  const cy = h * 0.5;
  const theta = (angle * Math.PI) / 180;
  const sinT = Math.sin(theta);
  const cosT = Math.cos(theta);
  const out = new Float32Array(outW * outH * 3);

  const sampleAt = (ix: number, iy: number): number =>
    (clamp(iy, 0, h - 1) * w + clamp(ix, 0, w - 1)) * 3;

  for (let oy = 0; oy < outH; oy++) {
    const uy = y0 + oy + 0.5 - cy;
    for (let ox = 0; ox < outW; ox++) {
      const ux = x0 + ox + 0.5 - cx;
      const sx = cx + cosT * ux + sinT * uy - 0.5;
      const sy = cy - sinT * ux + cosT * uy - 0.5;
      const di = (oy * outW + ox) * 3;

      if (quality === 'fast') {
        const ix = Math.floor(sx);
        const iy = Math.floor(sy);
        const fx = sx - ix;
        const fy = sy - iy;
        const i00 = sampleAt(ix, iy);
        const i10 = sampleAt(ix + 1, iy);
        const i01 = sampleAt(ix, iy + 1);
        const i11 = sampleAt(ix + 1, iy + 1);
        const w00 = (1 - fx) * (1 - fy);
        const w10 = fx * (1 - fy);
        const w01 = (1 - fx) * fy;
        const w11 = fx * fy;
        out[di] = Math.max(src[i00] * w00 + src[i10] * w10 + src[i01] * w01 + src[i11] * w11, 0);
        out[di + 1] = Math.max(
          src[i00 + 1] * w00 + src[i10 + 1] * w10 + src[i01 + 1] * w01 + src[i11 + 1] * w11,
          0,
        );
        out[di + 2] = Math.max(
          src[i00 + 2] * w00 + src[i10 + 2] * w10 + src[i01 + 2] * w01 + src[i11 + 2] * w11,
          0,
        );
      } else {
        const ix = Math.floor(sx);
        const iy = Math.floor(sy);
        const tx = sx - ix;
        const ty = sy - iy;
        const wx0 = catmullRom(-1 - tx);
        const wx1 = catmullRom(-tx);
        const wx2 = catmullRom(1 - tx);
        const wx3 = catmullRom(2 - tx);
        const wy = [catmullRom(-1 - ty), catmullRom(-ty), catmullRom(1 - ty), catmullRom(2 - ty)];
        let sr = 0;
        let sg = 0;
        let sb = 0;
        for (let j = 0; j < 4; j++) {
          const ry = iy + j - 1;
          const p0 = sampleAt(ix - 1, ry);
          const p1 = sampleAt(ix, ry);
          const p2 = sampleAt(ix + 1, ry);
          const p3 = sampleAt(ix + 2, ry);
          const wj = wy[j];
          sr += (src[p0] * wx0 + src[p1] * wx1 + src[p2] * wx2 + src[p3] * wx3) * wj;
          sg +=
            (src[p0 + 1] * wx0 + src[p1 + 1] * wx1 + src[p2 + 1] * wx2 + src[p3 + 1] * wx3) * wj;
          sb +=
            (src[p0 + 2] * wx0 + src[p1 + 2] * wx1 + src[p2 + 2] * wx2 + src[p3 + 2] * wx3) * wj;
        }
        out[di] = Math.max(sr, 0);
        out[di + 1] = Math.max(sg, 0);
        out[di + 2] = Math.max(sb, 0);
      }
    }
  }
  return { width: outW, height: outH, data: out };
}

function applySharpen(img: WorkingRgb, amount: number, radius: number): WorkingRgb {
  if (amount <= 0 || img.width === 0 || img.height === 0) return img;
  const { width: w, height: h, data } = img;
  const n = w * h;
  const sigma = effectiveSharpenSigma(radius, w, h);
  const kernel = gaussianHalfKernel(sigma);
  const half = kernel.length - 1;
  const strength = (amount / 100) * SHARPEN_MAX_STRENGTH;

  const yPlane = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const si = i * 3;
    yPlane[i] = luma(data[si], data[si + 1], data[si + 2]);
  }

  const horiz = new Float32Array(n);
  const maxX = w - 1;
  for (let y = 0; y < h; y++) {
    const rowOff = y * w;
    for (let x = 0; x < w; x++) {
      let acc = yPlane[rowOff + x] * kernel[0];
      for (let k = 1; k <= half; k++) {
        const left = x - k < 0 ? 0 : x - k;
        const right = x + k > maxX ? maxX : x + k;
        acc += (yPlane[rowOff + left] + yPlane[rowOff + right]) * kernel[k];
      }
      horiz[rowOff + x] = acc;
    }
  }

  const maxY = h - 1;
  for (let y = 0; y < h; y++) {
    const rowOff = y * w;
    for (let x = 0; x < w; x++) {
      let blurred = horiz[rowOff + x] * kernel[0];
      for (let k = 1; k <= half; k++) {
        const up = y - k < 0 ? 0 : y - k;
        const down = y + k > maxY ? maxY : y + k;
        blurred += (horiz[up * w + x] + horiz[down * w + x]) * kernel[k];
      }
      const delta = (yPlane[rowOff + x] - blurred) * strength;
      const di = (rowOff + x) * 3;
      data[di] = Math.max(data[di] + delta, 0);
      data[di + 1] = Math.max(data[di + 1] + delta, 0);
      data[di + 2] = Math.max(data[di + 2] + delta, 0);
    }
  }
  return img;
}

/**
 * Executes active (`enabled: true`) operations in strict array order (`A52`).
 * Unknown ops are safely skipped.
 */
export function applyOps(
  input: WorkingRgb,
  ops: readonly EditOp[],
  quality: RenderQuality = 'high',
): WorkingRgb {
  let img: WorkingRgb = {
    width: input.width,
    height: input.height,
    data: new Float32Array(input.data),
  };
  if (img.width === 0 || img.height === 0 || ops.length === 0) return img;

  for (const op of ops) {
    if (!op.enabled) continue;
    const prepared = makePointOp(op);
    if (prepared === null) continue;
    if (typeof prepared === 'function') {
      prepared(img.data);
      continue;
    }
    const p = op.params ?? {};
    switch (op.op) {
      case 'rotate':
        img = applyRotate(img, num(p, 'degrees'));
        break;
      case 'flip':
        img = applyFlip(img, Boolean(p['horizontal']), Boolean(p['vertical']));
        break;
      case 'crop':
        img = applyCrop(
          img,
          num(p, 'x', 0),
          num(p, 'y', 0),
          num(p, 'width', 1),
          num(p, 'height', 1),
          num(p, 'angle', 0),
          quality,
        );
        break;
      case 'sharpen':
        img = applySharpen(img, num(p, 'amount', 0), num(p, 'radius', 1));
        break;
    }
  }
  return img;
}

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

export const NEUTRALIZE_YELLOW_SCALE = 0.85;
export const NEUTRALIZE_RED_SCALE = 0.7;
export const NEUTRALIZE_LIFT_SCALE = 0.12;
export const NEUTRALIZE_LO_0 = 0.05;
export const NEUTRALIZE_LO_1 = 0.25;
export const NEUTRALIZE_HI_0 = 0.76;
export const NEUTRALIZE_HI_1 = 0.96;
export const DEFAULT_NEUTRALIZE_WARMTH_PRESERVE = 40;

export const DEFAULT_POLYGON_FEATHER = 0.004;
export const DEFAULT_BRUSH_SOFTNESS = 0.5;
export const DEFAULT_RADIAL_FEATHER = 0.5;
export const DEFAULT_RANGE_FEATHER = 0.05;

export const SPOT_RING_SAMPLES = 16;
export const SPOT_RING_RADIUS_SCALE = 1.05;
export const DEFAULT_SPOT_FEATHER = 0.35;
export const DEFAULT_SPOT_OPACITY = 100;

export const LINE_FLANK_PAIRS = 8;
export const LINE_FLANK_SAMPLES = LINE_FLANK_PAIRS * 2;
export const LINE_FLANK_DIST_SCALE = 1.25;
export const LINE_AUTO_OFFSET_SCALE = 2.2;
export const DEFAULT_LINE_HEAL_FEATHER = 0.4;
export const DEFAULT_LINE_HEAL_OPACITY = 100;

export const DEFAULT_AUTO_MASK_TOLERANCE = 0.14;

export const DEFAULT_SKIN_TONE_TARGET_HUE_RAD = 0.78;
export const DEFAULT_SKIN_TONE_TARGET_CHROMA = 0.085;

export const DEFAULT_COLOR_GRADING_BLENDING = 50;
export const COLOR_GRADING_CHROMA_SCALE = 0.1;
export const COLOR_GRADING_LUMA_SCALE = 0.15;
export const COLOR_GRADING_ROLLOFF_LO = 0.08;
export const COLOR_GRADING_ROLLOFF_HI = 0.92;
export const SKIN_TONE_UNIFORMITY_SCALE = 0.65;
export const SKIN_TONE_REDNESS_SCALE = 0.6;
export const SKIN_SECTOR_THETA_LO_0 = 0.05;
export const SKIN_SECTOR_THETA_LO_1 = 0.2;
export const SKIN_SECTOR_THETA_HI_0 = 1.3;
export const SKIN_SECTOR_THETA_HI_1 = 1.5;
export const SKIN_SECTOR_CHROMA_LO_0 = 0.01;
export const SKIN_SECTOR_CHROMA_LO_1 = 0.025;
export const SKIN_SECTOR_CHROMA_HI_0 = 0.18;
export const SKIN_SECTOR_CHROMA_HI_1 = 0.25;
export const SKIN_SECTOR_LUMA_LO_0 = 0.08;
export const SKIN_SECTOR_LUMA_LO_1 = 0.16;
export const SKIN_SECTOR_LUMA_HI_0 = 0.9;
export const SKIN_SECTOR_LUMA_HI_1 = 0.97;
export const SKIN_LIP_PROTECT_LO = 0.09;
export const SKIN_LIP_PROTECT_HI = 0.16;

export const SKIN_REF_SIDE = 2000;
export const SKIN_MIN_SIGMA = 0.8;
export const SKIN_MAX_SIGMA = 24.0;
export const SKIN_FINE_RATIO = 0.25;
export const SKIN_MIN_FINE_SIGMA = 0.5;
export const SKIN_RANGE_LO = 0.22;
export const SKIN_RANGE_HI = 0.045;
export const SKIN_SHINE_LO = 0.72;
export const SKIN_SHINE_HI = 0.9;
export const SKIN_SHINE_MAX = 0.65;
export const BILATERAL_RADIUS_MULT = 2.5;
export const MAX_BILATERAL_HALF = 60;
export const DEFAULT_SKIN_TEXTURE_PRESERVE = 65;
export const DEFAULT_SKIN_RADIUS = 1.5;
export const DEFAULT_SKIN_EDGE_PROTECT = 60;

export const DEFAULT_WRINKLE_RADIUS = 1.8;
export const DEFAULT_WRINKLE_DEPTH_PROTECT = 65;
export const DEFAULT_WRINKLE_TEXTURE_PRESERVE = 75;
export const DEFAULT_WRINKLE_COLOR_EVEN = 25;
export const WRINKLE_EDGE_PROTECT = 65;
export const WRINKLE_LIFT_MAX = 0.75;
export const WRINKLE_DEPTH_LO = 0.28;
export const WRINKLE_DEPTH_HI = 0.08;
export const WRINKLE_VALLEY_SCALE = 0.08;

export const MAX_CONTOUR_FACES = 16;
export const MAX_CONTOUR_KERNELS_PER_FACE = 24;
export const CONTOUR_MAX_PUSH_RATIO = 0.35;
export const CONTOUR_MAX_SCALE_K = 0.25;

export type RenderQuality = 'fast' | 'high';
export type MaskOverlayStyle = 'red' | 'cyan' | 'alpha';

export interface MaskOverlayOptions {
  readonly opId: string;
  readonly style: MaskOverlayStyle;
}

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

// ---- Linear sRGB <-> Oklab (Design 009 §4.1 & §4.4) ----------------------------------------

export function linearRgbToOklab(r: number, g: number, b: number): [number, number, number] {
  const rp = r > 0 ? r : 0;
  const gp = g > 0 ? g : 0;
  const bp = b > 0 ? b : 0;

  const l = 0.4122214708 * rp + 0.5363325363 * gp + 0.0514459929 * bp;
  const m = 0.2119034982 * rp + 0.6806995451 * gp + 0.1073969566 * bp;
  const s = 0.0883024619 * rp + 0.2817188376 * gp + 0.6299787005 * bp;

  const lp = Math.cbrt(l > 0 ? l : 0);
  const mp = Math.cbrt(m > 0 ? m : 0);
  const sp = Math.cbrt(s > 0 ? s : 0);

  return [
    0.2104542553 * lp + 0.793617785 * mp - 0.0040720468 * sp,
    1.9779984951 * lp - 2.428592205 * mp + 0.4505937099 * sp,
    0.0259040371 * lp + 0.7827717662 * mp - 0.808675766 * sp,
  ];
}

export function oklabToLinearRgb(L: number, a: number, b: number): [number, number, number] {
  const lp = L + 0.3963377774 * a + 0.2158037573 * b;
  const mp = L - 0.1055613458 * a - 0.0638541728 * b;
  const sp = L - 0.0894841775 * a - 1.291485548 * b;

  const l = lp * lp * lp;
  const m = mp * mp * mp;
  const s = sp * sp * sp;

  return [
    Math.max(4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s, 0),
    Math.max(-1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s, 0),
    Math.max(-0.0041960863 * l - 0.7034186147 * m + 1.707614701 * s, 0),
  ];
}

export function applyNeutralizePixel(
  r: number,
  g: number,
  b: number,
  yellowFactor: number,
  redFactor: number,
  bTarget: number,
  liftFactor: number,
): [number, number, number] {
  const [okL, okA, okB] = linearRgbToOklab(r, g, b);
  const bOut = okB - Math.max(okB - bTarget, 0) * yellowFactor;
  const aOut = okA - Math.max(okA, 0) * redFactor;
  const wLo = smoothstep(NEUTRALIZE_LO_0, NEUTRALIZE_LO_1, okL);
  const wHi = 1 - smoothstep(NEUTRALIZE_HI_0, NEUTRALIZE_HI_1, okL);
  const lOut = Math.max(okL + liftFactor * wLo * wHi * (1 - Math.min(okL, 1)), 0);
  return oklabToLinearRgb(lOut, aOut, bOut);
}

export function applySkinTonePixel(
  r: number,
  g: number,
  b: number,
  uniformityFactor: number,
  rednessFactor: number,
  thetaStar: number,
  aRef: number,
  protectLips: boolean,
): [number, number, number] {
  const [okL, okA, okB] = linearRgbToOklab(r, g, b);
  const chroma = Math.hypot(okA, okB);
  if (chroma <= 1e-6) return [r, g, b];

  const theta = Math.atan2(okB, okA);
  const wTheta =
    smoothstep(SKIN_SECTOR_THETA_LO_0, SKIN_SECTOR_THETA_LO_1, theta) *
    (1 - smoothstep(SKIN_SECTOR_THETA_HI_0, SKIN_SECTOR_THETA_HI_1, theta));
  const wChroma =
    smoothstep(SKIN_SECTOR_CHROMA_LO_0, SKIN_SECTOR_CHROMA_LO_1, chroma) *
    (1 - smoothstep(SKIN_SECTOR_CHROMA_HI_0, SKIN_SECTOR_CHROMA_HI_1, chroma));
  const wLuma =
    smoothstep(SKIN_SECTOR_LUMA_LO_0, SKIN_SECTOR_LUMA_LO_1, okL) *
    (1 - smoothstep(SKIN_SECTOR_LUMA_HI_0, SKIN_SECTOR_LUMA_HI_1, okL));
  const wSkin = wTheta * wChroma * wLuma;
  if (wSkin <= 0) return [r, g, b];

  const wLip = protectLips ? 1 - smoothstep(SKIN_LIP_PROTECT_LO, SKIN_LIP_PROTECT_HI, okA) : 1;
  const w = wSkin * wLip;
  if (w <= 0) return [r, g, b];

  const tau = Math.PI * 2;
  const rawD = thetaStar - theta;
  const dTheta = rawD - tau * Math.floor((rawD + Math.PI) / tau);
  const thetaP = theta + uniformityFactor * w * dTheta;
  const aP = chroma * Math.cos(thetaP);
  const bP = chroma * Math.sin(thetaP);
  const excessA = Math.max(aP - aRef, 0);
  const aOut = aP - rednessFactor * w * excessA;
  return oklabToLinearRgb(okL, aOut, bP);
}

export interface PreparedColorGrading {
  readonly aS: number;
  readonly bS: number;
  readonly dlS: number;
  readonly aM: number;
  readonly bM: number;
  readonly dlM: number;
  readonly aH: number;
  readonly bH: number;
  readonly dlH: number;
  readonly sLo: number;
  readonly mid: number;
  readonly hHi: number;
}

function readGradeZone(raw: unknown): { hue: number; sat: number; lum: number } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { hue: 0, sat: 0, lum: 0 };
  }
  const o = raw as Record<string, unknown>;
  return {
    hue: clamp(num(o, 'hue', 0), 0, 360),
    sat: clamp(num(o, 'sat', 0), 0, 100),
    lum: clamp(num(o, 'lum', 0), -100, 100),
  };
}

/** Precomputes 3-way Color Grading parameters (`A85`, Design 011 §4.4); returns `null` when neutral. */
export function prepareColorGrading(params: Record<string, unknown>): PreparedColorGrading | null {
  const s = readGradeZone(params['shadows']);
  const m = readGradeZone(params['midtones']);
  const h = readGradeZone(params['highlights']);
  if (s.sat === 0 && s.lum === 0 && m.sat === 0 && m.lum === 0 && h.sat === 0 && h.lum === 0) {
    return null;
  }
  const zoneVec = (z: { hue: number; sat: number; lum: number }): [number, number, number] => {
    const rad = (z.hue * Math.PI) / 180;
    const amp = (z.sat / 100) * COLOR_GRADING_CHROMA_SCALE;
    const dl = (z.lum / 100) * COLOR_GRADING_LUMA_SCALE;
    return [Math.cos(rad) * amp, Math.sin(rad) * amp, dl];
  };
  const [aS, bS, dlS] = zoneVec(s);
  const [aM, bM, dlM] = zoneVec(m);
  const [aH, bH, dlH] = zoneVec(h);
  const balance = clamp(num(params, 'balance', 0), -100, 100) / 100;
  const blending = clamp(num(params, 'blending', DEFAULT_COLOR_GRADING_BLENDING), 0, 100) / 100;
  const mid = 0.5 - 0.25 * balance;
  const bw = 0.15 + 0.35 * blending;
  return {
    aS,
    bS,
    dlS,
    aM,
    bM,
    dlM,
    aH,
    bH,
    dlH,
    sLo: Math.max(mid - bw, 0),
    mid,
    hHi: Math.min(mid + bw, 1),
  };
}

export function applyColorGradingPixel(
  r: number,
  g: number,
  b: number,
  cg: PreparedColorGrading,
): [number, number, number] {
  const y = clamp(luma(r, g, b), 0, 1);
  const wS = 1 - smoothstep(cg.sLo, cg.mid, y);
  const wH = smoothstep(cg.mid, cg.hHi, y);
  const wM = Math.max(1 - wS - wH, 0);

  const [okL, okA, okB] = linearRgbToOklab(r, g, b);
  const rolloff =
    smoothstep(0, COLOR_GRADING_ROLLOFF_LO, okL) *
    (1 - smoothstep(COLOR_GRADING_ROLLOFF_HI, 1, okL));
  if (rolloff <= 0) return [r, g, b];

  const da = (wS * cg.aS + wM * cg.aM + wH * cg.aH) * rolloff;
  const db = (wS * cg.bS + wM * cg.bM + wH * cg.bH) * rolloff;
  const dl = (wS * cg.dlS + wM * cg.dlM + wH * cg.dlH) * rolloff;
  return oklabToLinearRgb(Math.max(okL + dl, 0), okA + da, okB + db);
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
    case 'neutralize': {
      const yellowReduce = num(p, 'yellowReduce', 0);
      const redReduce = num(p, 'redReduce', 0);
      const floorB = num(p, 'floorB', 0);
      const warmthPreserve = num(p, 'warmthPreserve', DEFAULT_NEUTRALIZE_WARMTH_PRESERVE);
      const lift = num(p, 'lift', 0);
      if (yellowReduce === 0 && redReduce === 0 && lift === 0) return null;
      const yellowFactor = (yellowReduce / 100) * NEUTRALIZE_YELLOW_SCALE;
      const redFactor = (redReduce / 100) * NEUTRALIZE_RED_SCALE;
      const bTarget = floorB * (warmthPreserve / 100);
      const liftFactor = (lift / 100) * NEUTRALIZE_LIFT_SCALE;
      return (data) => {
        for (let i = 0; i < data.length; i += 3) {
          const [nr, ng, nb] = applyNeutralizePixel(
            data[i],
            data[i + 1],
            data[i + 2],
            yellowFactor,
            redFactor,
            bTarget,
            liftFactor,
          );
          data[i] = nr;
          data[i + 1] = ng;
          data[i + 2] = nb;
        }
      };
    }
    case 'colorGrading': {
      const cg = prepareColorGrading(p);
      if (!cg) return null;
      return (data) => {
        for (let i = 0; i < data.length; i += 3) {
          const [nr, ng, nb] = applyColorGradingPixel(data[i], data[i + 1], data[i + 2], cg);
          data[i] = nr;
          data[i + 1] = ng;
          data[i + 2] = nb;
        }
      };
    }
    case 'skinTone': {
      const uniformity = clamp(num(p, 'uniformity', 0), 0, 100);
      const rednessReduce = clamp(num(p, 'rednessReduce', 0), 0, 100);
      if (uniformity === 0 && rednessReduce === 0) return null;
      const targetHueRad = clamp(
        num(p, 'targetHueRad', DEFAULT_SKIN_TONE_TARGET_HUE_RAD),
        -3.1416,
        3.1416,
      );
      const targetChroma = clamp(num(p, 'targetChroma', DEFAULT_SKIN_TONE_TARGET_CHROMA), 0, 0.25);
      const hueShift = clamp(num(p, 'hueShift', 0), -30, 30);
      const protectLips = p['protectLips'] !== false;
      const uniformityFactor = (uniformity / 100) * SKIN_TONE_UNIFORMITY_SCALE;
      const rednessFactor = (rednessReduce / 100) * SKIN_TONE_REDNESS_SCALE;
      const thetaStar = targetHueRad + (hueShift * Math.PI) / 180;
      const aRef = targetChroma * Math.cos(thetaStar);
      return (data) => {
        for (let i = 0; i < data.length; i += 3) {
          const [nr, ng, nb] = applySkinTonePixel(
            data[i],
            data[i + 1],
            data[i + 2],
            uniformityFactor,
            rednessFactor,
            thetaStar,
            aRef,
            protectLips,
          );
          data[i] = nr;
          data[i + 1] = ng;
          data[i + 2] = nb;
        }
      };
    }
    case 'rotate':
    case 'flip':
    case 'crop':
    case 'sharpen':
    case 'spotHeal':
    case 'lineHeal':
    case 'skinSmooth':
    case 'wrinkleReduce':
    case 'faceContour':
    case 'portraitBokeh':
    case 'masked':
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

function applySharpen(
  img: WorkingRgb,
  amount: number,
  radius: number,
  refW = img.width,
  refH = img.height,
): WorkingRgb {
  if (amount <= 0 || img.width === 0 || img.height === 0) return img;
  const { width: w, height: h, data } = img;
  const n = w * h;
  const sigma = effectiveSharpenSigma(radius, refW, refH);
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

// ---- Analytical SDF masks & Oklab range gating (Design 009 §4.2–§4.3) ----------------------

export interface ParsedMaskRangeBand {
  readonly min: number | null;
  readonly max: number | null;
  readonly feather: number;
}

export interface ParsedMaskRange {
  readonly l: ParsedMaskRangeBand | null;
  readonly a: ParsedMaskRangeBand | null;
  readonly b: ParsedMaskRangeBand | null;
}

export interface ParsedBrushAutoMask {
  readonly strength: number;
  readonly refLab: readonly [number, number, number];
  readonly tolerance: number;
}

export type ParsedMaskShape =
  | {
      readonly kind: 'polygon';
      readonly mode: 'add' | 'subtract' | 'intersect';
      readonly strength: number;
      readonly points: readonly (readonly [number, number])[];
      readonly feather: number;
    }
  | {
      readonly kind: 'brush';
      readonly mode: 'add' | 'subtract' | 'intersect';
      readonly strength: number;
      readonly points: readonly (readonly [number, number])[];
      readonly radius: number;
      readonly softness: number;
      readonly autoMask?: ParsedBrushAutoMask | null;
    }
  | {
      readonly kind: 'radial';
      readonly mode: 'add' | 'subtract' | 'intersect';
      readonly strength: number;
      readonly cx: number;
      readonly cy: number;
      readonly rx: number;
      readonly ry: number;
      readonly angle: number;
      readonly feather: number;
    }
  | {
      readonly kind: 'linear';
      readonly mode: 'add' | 'subtract' | 'intersect';
      readonly strength: number;
      readonly x0: number;
      readonly y0: number;
      readonly x1: number;
      readonly y1: number;
    };

export interface ParsedMaskSpec {
  readonly opacity: number;
  readonly invert: boolean;
  readonly shapes: readonly ParsedMaskShape[];
  readonly range: ParsedMaskRange | null;
  readonly subOps: readonly EditOp[];
}

function optNumOrNull(obj: Record<string, unknown>, key: string): number | null {
  const v = obj[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : null;
}

function parseRangeBand(raw: unknown): ParsedMaskRangeBand | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const min = optNumOrNull(obj, 'min');
  const max = optNumOrNull(obj, 'max');
  if (min === null && max === null) return null;
  const feather = clamp(num(obj, 'feather', DEFAULT_RANGE_FEATHER), 0, 1);
  return { min, max, feather };
}

function parseMaskRange(raw: unknown): ParsedMaskRange | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const l = parseRangeBand(obj['l']);
  const a = parseRangeBand(obj['a']);
  const b = parseRangeBand(obj['b']);
  if (!l && !a && !b) return null;
  return { l, a, b };
}

function parsePointPairs(raw: unknown): [number, number][] {
  if (!Array.isArray(raw)) return [];
  const pts: [number, number][] = [];
  for (const item of raw) {
    if (
      Array.isArray(item) &&
      item.length === 2 &&
      typeof item[0] === 'number' &&
      Number.isFinite(item[0]) &&
      typeof item[1] === 'number' &&
      Number.isFinite(item[1])
    ) {
      pts.push([item[0], item[1]]);
    }
  }
  return pts;
}

/** Parses a `masked` op's `params` into normalized active shapes, range gate, and allowed sub-ops. */
export function parseMaskSpec(params: Record<string, unknown>): ParsedMaskSpec | null {
  const opacity = clamp(num(params, 'opacity', 100), 0, 100);
  const invert = Boolean(params['invert']);
  const rawMask = params['mask'];
  if (!rawMask || typeof rawMask !== 'object' || Array.isArray(rawMask)) return null;
  const maskObj = rawMask as Record<string, unknown>;
  const rawShapes = Array.isArray(maskObj['shapes']) ? maskObj['shapes'] : [];

  const shapes: ParsedMaskShape[] = [];
  for (const rawShape of rawShapes) {
    if (!rawShape || typeof rawShape !== 'object' || Array.isArray(rawShape)) continue;
    const s = rawShape as Record<string, unknown>;
    if (s['enabled'] === false) continue;
    const modeRaw = s['mode'];
    const mode: 'add' | 'subtract' | 'intersect' =
      modeRaw === 'subtract' || modeRaw === 'intersect' ? modeRaw : 'add';
    const strength = clamp(num(s, 'strength', 1), 0, 1);
    const kind = s['kind'];
    if (kind === 'polygon') {
      const points = parsePointPairs(s['points']);
      if (points.length < 3) continue;
      shapes.push({
        kind: 'polygon',
        mode,
        strength,
        points,
        feather: clamp(num(s, 'feather', DEFAULT_POLYGON_FEATHER), 0, 0.25),
      });
    } else if (kind === 'brush') {
      const points = parsePointPairs(s['points']);
      const radius = num(s, 'radius', 0);
      if (points.length < 1 || radius <= 0) continue;
      let autoMask: ParsedBrushAutoMask | null = null;
      const rawAm = s['autoMask'];
      if (rawAm && typeof rawAm === 'object' && !Array.isArray(rawAm)) {
        const amObj = rawAm as Record<string, unknown>;
        const amStrength = clamp(num(amObj, 'strength', 0), 0, 100);
        const refLabRaw = amObj['refLab'];
        if (
          amStrength > 0 &&
          Array.isArray(refLabRaw) &&
          refLabRaw.length === 3 &&
          typeof refLabRaw[0] === 'number' &&
          Number.isFinite(refLabRaw[0]) &&
          typeof refLabRaw[1] === 'number' &&
          Number.isFinite(refLabRaw[1]) &&
          typeof refLabRaw[2] === 'number' &&
          Number.isFinite(refLabRaw[2])
        ) {
          autoMask = {
            strength: amStrength,
            refLab: [refLabRaw[0], refLabRaw[1], refLabRaw[2]],
            tolerance: clamp(num(amObj, 'tolerance', DEFAULT_AUTO_MASK_TOLERANCE), 0.04, 0.35),
          };
        }
      }
      shapes.push({
        kind: 'brush',
        mode,
        strength,
        points,
        radius,
        softness: clamp(num(s, 'softness', DEFAULT_BRUSH_SOFTNESS), 0, 1),
        ...(autoMask ? { autoMask } : {}),
      });
    } else if (kind === 'radial') {
      const rx = num(s, 'rx', 0);
      const ry = num(s, 'ry', 0);
      if (rx <= 0 || ry <= 0) continue;
      shapes.push({
        kind: 'radial',
        mode,
        strength,
        cx: num(s, 'cx', 0.5),
        cy: num(s, 'cy', 0.5),
        rx,
        ry,
        angle: num(s, 'angle', 0),
        feather: clamp(num(s, 'feather', DEFAULT_RADIAL_FEATHER), 0, 1),
      });
    } else if (kind === 'linear') {
      const x0 = num(s, 'x0', 0);
      const y0 = num(s, 'y0', 0);
      const x1 = num(s, 'x1', 0);
      const y1 = num(s, 'y1', 0);
      if (Math.hypot(x1 - x0, y1 - y0) < 1e-4) continue;
      shapes.push({ kind: 'linear', mode, strength, x0, y0, x1, y1 });
    }
  }

  const range = parseMaskRange(maskObj['range']);
  const rawOps = Array.isArray(params['ops']) ? (params['ops'] as EditOp[]) : [];
  const subOps = rawOps.filter(
    (sub) =>
      sub &&
      typeof sub === 'object' &&
      sub.enabled &&
      sub.op !== 'crop' &&
      sub.op !== 'rotate' &&
      sub.op !== 'flip' &&
      sub.op !== 'spotHeal' &&
      sub.op !== 'lineHeal' &&
      sub.op !== 'faceContour' &&
      sub.op !== 'portraitBokeh' &&
      sub.op !== 'masked',
  );

  return { opacity, invert, shapes, range, subOps };
}

function evalPolygonSdf(
  points: readonly (readonly [number, number])[],
  sx: number,
  sy: number,
  feather: number,
  px: number,
  py: number,
): number {
  const n = points.length;
  let dSq = Infinity;
  let inside = false;
  let j = n - 1;
  for (let i = 0; i < n; i++) {
    const qix = points[i][0] * sx;
    const qiy = points[i][1] * sy;
    const qjx = points[j][0] * sx;
    const qjy = points[j][1] * sy;
    const ex = qix - qjx;
    const ey = qiy - qjy;
    const wx = px - qjx;
    const wy = py - qjy;
    const denom = ex * ex + ey * ey;
    const t = denom > 1e-12 ? clamp((wx * ex + wy * ey) / denom, 0, 1) : 0;
    const bx = wx - ex * t;
    const by = wy - ey * t;
    const segSq = bx * bx + by * by;
    if (segSq < dSq) dSq = segSq;
    const condA = py >= qjy;
    const condB = py < qiy;
    const condC = ex * wy > ey * wx;
    if ((condA && condB && condC) || (!condA && !condB && !condC)) {
      inside = !inside;
    }
    j = i;
  }
  const d = inside ? -Math.sqrt(dSq) : Math.sqrt(dSq);
  if (feather <= 1e-6) return d <= 0 ? 1 : 0;
  return 1 - smoothstep(-feather, feather, d);
}

function evalBrushSdf(
  points: readonly (readonly [number, number])[],
  sx: number,
  sy: number,
  radius: number,
  softness: number,
  px: number,
  py: number,
): number {
  const n = points.length;
  let dSq = Infinity;
  if (n === 1) {
    const dx = px - points[0][0] * sx;
    const dy = py - points[0][1] * sy;
    dSq = dx * dx + dy * dy;
  } else {
    for (let i = 0; i < n - 1; i++) {
      const ax = points[i][0] * sx;
      const ay = points[i][1] * sy;
      const bx = points[i + 1][0] * sx;
      const by = points[i + 1][1] * sy;
      const ex = bx - ax;
      const ey = by - ay;
      const wx = px - ax;
      const wy = py - ay;
      const denom = ex * ex + ey * ey;
      const t = denom > 1e-12 ? clamp((wx * ex + wy * ey) / denom, 0, 1) : 0;
      const dx = wx - ex * t;
      const dy = wy - ey * t;
      const segSq = dx * dx + dy * dy;
      if (segSq < dSq) dSq = segSq;
    }
  }
  const d = Math.sqrt(dSq);
  const rIn = radius * (1 - softness);
  if (radius - rIn <= 1e-6) return d <= radius ? 1 : 0;
  return 1 - smoothstep(rIn, radius, d);
}

function evalGeoMaskAt(
  spec: ParsedMaskSpec,
  width: number,
  height: number,
  x: number,
  y: number,
  pixelLab: readonly [number, number, number] | null,
): number {
  const longSide = Math.max(width, height);
  const sx = width / longSide;
  const sy = height / longSide;
  const px = (x + 0.5) / longSide;
  const py = (y + 0.5) / longSide;

  let m = spec.shapes.length === 0 ? 1 : 0;
  for (const shape of spec.shapes) {
    let s: number;
    if (shape.kind === 'polygon') {
      s = evalPolygonSdf(shape.points, sx, sy, shape.feather, px, py);
    } else if (shape.kind === 'brush') {
      s = evalBrushSdf(shape.points, sx, sy, shape.radius, shape.softness, px, py);
      if (s > 0 && shape.autoMask && shape.autoMask.strength > 0 && pixelLab) {
        const dl = pixelLab[0] - shape.autoMask.refLab[0];
        const da = pixelLab[1] - shape.autoMask.refLab[1];
        const db = pixelLab[2] - shape.autoMask.refLab[2];
        const tol = shape.autoMask.tolerance;
        const edgeW = Math.exp(-(dl * dl + da * da + db * db) / (2 * tol * tol));
        const t = shape.autoMask.strength / 100;
        s *= 1 + (edgeW - 1) * t;
      }
    } else if (shape.kind === 'radial') {
      const dx = px - shape.cx * sx;
      const dy = py - shape.cy * sy;
      const theta = (shape.angle * Math.PI) / 180;
      const cosT = Math.cos(theta);
      const sinT = Math.sin(theta);
      const vx = cosT * dx + sinT * dy;
      const vy = -sinT * dx + cosT * dy;
      const ax = Math.max(shape.rx * sx, 1e-6);
      const ay = Math.max(shape.ry * sy, 1e-6);
      const e = Math.hypot(vx / ax, vy / ay);
      s = shape.feather <= 1e-6 ? (e <= 1 ? 1 : 0) : 1 - smoothstep(1 - shape.feather, 1, e);
    } else {
      const ax = shape.x0 * sx;
      const ay = shape.y0 * sy;
      const abx = (shape.x1 - shape.x0) * sx;
      const aby = (shape.y1 - shape.y0) * sy;
      const lenSq = Math.max(abx * abx + aby * aby, 1e-12);
      const t = ((px - ax) * abx + (py - ay) * aby) / lenSq;
      s = 1 - smoothstep(0, 1, t);
    }
    const v = clamp(s * shape.strength, 0, 1);
    if (shape.mode === 'add') {
      if (v > m) m = v;
    } else if (shape.mode === 'subtract') {
      m *= 1 - v;
    } else {
      m *= v;
    }
  }
  return spec.invert ? 1 - m : m;
}

function evalRangeBand(x: number, band: ParsedMaskRangeBand): number {
  const f = Math.max(band.feather, 1e-5);
  let w = 1;
  if (band.min !== null) w *= smoothstep(band.min - f, band.min + f, x);
  if (band.max !== null) w *= 1 - smoothstep(band.max - f, band.max + f, x);
  return w;
}

export function evalOklabRange(r: number, g: number, b: number, range: ParsedMaskRange): number {
  const [okL, okA, okB] = linearRgbToOklab(r, g, b);
  let w = 1;
  if (range.l) w *= evalRangeBand(okL, range.l);
  if (range.a) w *= evalRangeBand(okA, range.a);
  if (range.b) w *= evalRangeBand(okB, range.b);
  return w;
}

/** Evaluates effective mask weights `w_eff` in `[0, 1]` for every pixel of `img`. */
export function evaluateEffectiveMaskPlane(
  img: WorkingRgb,
  params: Record<string, unknown>,
): Float32Array {
  const { width: w, height: h, data } = img;
  const plane = new Float32Array(w * h);
  const spec = parseMaskSpec(params);
  if (!spec || spec.opacity <= 0 || (spec.shapes.length === 0 && !spec.range)) {
    return plane;
  }
  const opacityScale = spec.opacity / 100;
  const hasAutoMask = spec.shapes.some(
    (s) => s.kind === 'brush' && s.autoMask && s.autoMask.strength > 0,
  );
  for (let y = 0; y < h; y++) {
    const rowOff = y * w;
    for (let x = 0; x < w; x++) {
      const pi = (rowOff + x) * 3;
      const pixelLab = hasAutoMask ? linearRgbToOklab(data[pi], data[pi + 1], data[pi + 2]) : null;
      const m = evalGeoMaskAt(spec, w, h, x, y, pixelLab);
      if (m <= 0) continue;
      const wRange = spec.range
        ? evalOklabRange(data[pi], data[pi + 1], data[pi + 2], spec.range)
        : 1;
      plane[rowOff + x] = m * wRange * opacityScale;
    }
  }
  return plane;
}

function applyMasked(
  img: WorkingRgb,
  params: Record<string, unknown>,
  quality: RenderQuality,
): WorkingRgb {
  const spec = parseMaskSpec(params);
  if (!spec || spec.opacity <= 0 || spec.subOps.length === 0) return img;
  if (spec.shapes.length === 0 && !spec.range) return img;

  const { width: w, height: h, data } = img;
  const weights = evaluateEffectiveMaskPlane(img, params);

  let inner: WorkingRgb = { width: w, height: h, data: new Float32Array(data) };
  for (const sub of spec.subOps) {
    const prepared = makePointOp(sub);
    if (prepared === null) continue;
    if (typeof prepared === 'function') {
      prepared(inner.data);
      continue;
    }
    if (sub.op === 'sharpen') {
      const sp = sub.params ?? {};
      inner = applySharpen(inner, num(sp, 'amount', 0), num(sp, 'radius', 1), w, h);
    } else if (sub.op === 'skinSmooth') {
      inner = applySkinSmooth(inner, sub.params ?? {}, w, h);
    } else if (sub.op === 'wrinkleReduce') {
      inner = applyWrinkleReduce(inner, sub.params ?? {}, w, h);
    }
  }

  const innerData = inner.data;
  const n = w * h;
  for (let i = 0; i < n; i++) {
    const wEff = weights[i];
    if (wEff <= 0) continue;
    const pi = i * 3;
    const inv = 1 - wEff;
    data[pi] = data[pi] * inv + innerData[pi] * wEff;
    data[pi + 1] = data[pi + 1] * inv + innerData[pi + 1] * wEff;
    data[pi + 2] = data[pi + 2] * inv + innerData[pi + 2] * wEff;
  }
  void quality;
  return img;
}

function transformMaskPlaneGeom(
  plane: Float32Array,
  w: number,
  h: number,
  op: EditOp,
  quality: RenderQuality,
): { plane: Float32Array; width: number; height: number } {
  const rgb: WorkingRgb = { width: w, height: h, data: new Float32Array(w * h * 3) };
  for (let i = 0; i < w * h; i++) {
    const v = plane[i];
    rgb.data[i * 3] = v;
    rgb.data[i * 3 + 1] = v;
    rgb.data[i * 3 + 2] = v;
  }
  const p = op.params ?? {};
  let out = rgb;
  if (op.op === 'rotate') out = applyRotate(rgb, num(p, 'degrees'));
  else if (op.op === 'flip') out = applyFlip(rgb, Boolean(p['horizontal']), Boolean(p['vertical']));
  else if (op.op === 'crop') {
    out = applyCrop(
      rgb,
      num(p, 'x', 0),
      num(p, 'y', 0),
      num(p, 'width', 1),
      num(p, 'height', 1),
      num(p, 'angle', 0),
      quality,
    );
  } else if (op.op === 'faceContour') {
    out = applyFaceContour(rgb, p, quality);
  }
  const next = new Float32Array(out.width * out.height);
  for (let i = 0; i < next.length; i++) {
    next[i] = clamp(out.data[i * 3], 0, 1);
  }
  return { plane: next, width: out.width, height: out.height };
}

// ---- Illumination-matched Spot Heal & Clone (Design 010 §4.1, A72) -------------------------

export interface ParsedSpotHealEntry {
  readonly mode: 'heal' | 'clone';
  readonly target: readonly [number, number];
  readonly source: readonly [number, number];
  readonly radius: number;
  readonly feather: number;
  readonly opacity: number;
}

/** Parses active spots from a `spotHeal` op's `params` (shared with WebGL2). */
export function parseSpotHealEntries(params: Record<string, unknown>): ParsedSpotHealEntry[] {
  const raw = params['spots'];
  if (!Array.isArray(raw)) return [];
  const out: ParsedSpotHealEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const s = item as Record<string, unknown>;
    if (s['enabled'] === false) continue;
    const t = s['target'];
    const src = s['source'];
    if (
      !Array.isArray(t) ||
      t.length !== 2 ||
      typeof t[0] !== 'number' ||
      !Number.isFinite(t[0]) ||
      typeof t[1] !== 'number' ||
      !Number.isFinite(t[1]) ||
      !Array.isArray(src) ||
      src.length !== 2 ||
      typeof src[0] !== 'number' ||
      !Number.isFinite(src[0]) ||
      typeof src[1] !== 'number' ||
      !Number.isFinite(src[1])
    ) {
      continue;
    }
    const radius = num(s, 'radius', 0);
    const opacity = clamp(num(s, 'opacity', DEFAULT_SPOT_OPACITY), 0, 100);
    if (radius <= 0 || opacity <= 0) continue;
    const mode = s['mode'] === 'clone' ? 'clone' : 'heal';
    const feather = clamp(num(s, 'feather', DEFAULT_SPOT_FEATHER), 0, 1);
    out.push({
      mode,
      target: [t[0], t[1]],
      source: [src[0], src[1]],
      radius,
      feather,
      opacity,
    });
  }
  return out;
}

export function sampleLinearBilinearUv(
  data: Float32Array,
  w: number,
  h: number,
  u: number,
  v: number,
): [number, number, number] {
  const uc = clamp(u, 0, 1);
  const vc = clamp(v, 0, 1);
  const fx = uc * w - 0.5;
  const fy = vc * h - 0.5;
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const tx = fx - x0;
  const ty = fy - y0;
  const maxX = w - 1;
  const maxY = h - 1;
  const ix0 = clamp(x0, 0, maxX);
  const ix1 = clamp(x0 + 1, 0, maxX);
  const iy0 = clamp(y0, 0, maxY);
  const iy1 = clamp(y0 + 1, 0, maxY);

  const i00 = (iy0 * w + ix0) * 3;
  const i10 = (iy0 * w + ix1) * 3;
  const i01 = (iy1 * w + ix0) * 3;
  const i11 = (iy1 * w + ix1) * 3;

  const w00 = (1 - tx) * (1 - ty);
  const w10 = tx * (1 - ty);
  const w01 = (1 - tx) * ty;
  const w11 = tx * ty;

  return [
    Math.max(data[i00] * w00 + data[i10] * w10 + data[i01] * w01 + data[i11] * w11, 0),
    Math.max(
      data[i00 + 1] * w00 + data[i10 + 1] * w10 + data[i01 + 1] * w01 + data[i11 + 1] * w11,
      0,
    ),
    Math.max(
      data[i00 + 2] * w00 + data[i10 + 2] * w10 + data[i01 + 2] * w01 + data[i11 + 2] * w11,
      0,
    ),
  ];
}

const SPOT_RING_COS = new Float32Array(SPOT_RING_SAMPLES);
const SPOT_RING_SIN = new Float32Array(SPOT_RING_SAMPLES);
for (let k = 0; k < SPOT_RING_SAMPLES; k++) {
  const theta = (k * Math.PI * 2) / SPOT_RING_SAMPLES;
  SPOT_RING_COS[k] = Math.cos(theta);
  SPOT_RING_SIN[k] = Math.sin(theta);
}

function applySpotHeal(img: WorkingRgb, params: Record<string, unknown>): WorkingRgb {
  const spots = parseSpotHealEntries(params);
  if (spots.length === 0 || img.width === 0 || img.height === 0) return img;
  const { width: w, height: h, data } = img;
  const longSide = Math.max(w, h);
  const invLong = 1 / longSide;
  const sx = w * invLong;
  const sy = h * invLong;
  const invSx = 1 / sx;
  const invSy = 1 / sy;

  for (const spot of spots) {
    const tx = spot.target[0] * sx;
    const ty = spot.target[1] * sy;
    const srcX = spot.source[0] * sx;
    const srcY = spot.source[1] * sy;
    const r = spot.radius;

    const x0 = Math.max(0, Math.floor((tx - r) * longSide));
    const y0 = Math.max(0, Math.floor((ty - r) * longSide));
    const x1 = Math.min(w, Math.ceil((tx + r) * longSide) + 1);
    const y1 = Math.min(h, Math.ceil((ty + r) * longSide) + 1);
    if (x0 >= x1 || y0 >= y1) continue;

    let c0L = 0;
    let c0a = 0;
    let c0b = 0;
    let cxL = 0;
    let cxa = 0;
    let cxb = 0;
    let cyL = 0;
    let cya = 0;
    let cyb = 0;

    if (spot.mode === 'heal') {
      const ringR = SPOT_RING_RADIUS_SCALE * r;
      for (let k = 0; k < SPOT_RING_SAMPLES; k++) {
        const cosK = SPOT_RING_COS[k];
        const sinK = SPOT_RING_SIN[k];
        const ox = ringR * cosK;
        const oy = ringR * sinK;
        const tRgb = sampleLinearBilinearUv(data, w, h, (tx + ox) * invSx, (ty + oy) * invSy);
        const sRgb = sampleLinearBilinearUv(data, w, h, (srcX + ox) * invSx, (srcY + oy) * invSy);
        const tLab = linearRgbToOklab(tRgb[0], tRgb[1], tRgb[2]);
        const sLab = linearRgbToOklab(sRgb[0], sRgb[1], sRgb[2]);
        const dL = tLab[0] - sLab[0];
        const da = tLab[1] - sLab[1];
        const db = tLab[2] - sLab[2];
        c0L += dL;
        c0a += da;
        c0b += db;
        cxL += dL * cosK;
        cxa += da * cosK;
        cxb += db * cosK;
        cyL += dL * sinK;
        cya += da * sinK;
        cyb += db * sinK;
      }
      const invN = 1 / SPOT_RING_SAMPLES;
      const gradScale = 2 / (SPOT_RING_SAMPLES * ringR);
      c0L *= invN;
      c0a *= invN;
      c0b *= invN;
      cxL *= gradScale;
      cxa *= gradScale;
      cxb *= gradScale;
      cyL *= gradScale;
      cya *= gradScale;
      cyb *= gradScale;
    }

    const bw = x1 - x0;
    const bh = y1 - y0;
    const roi = new Float32Array(bw * bh * 3);
    const opScale = spot.opacity / 100;
    const f = spot.feather;
    const rInner = r * (1 - f);

    for (let dy = 0; dy < bh; dy++) {
      const y = y0 + dy;
      const py = (y + 0.5) * invLong;
      const dpy = py - ty;
      for (let dx = 0; dx < bw; dx++) {
        const x = x0 + dx;
        const si = (y * w + x) * 3;
        const di = (dy * bw + dx) * 3;
        const origR = data[si];
        const origG = data[si + 1];
        const origB = data[si + 2];

        const px = (x + 0.5) * invLong;
        const dpx = px - tx;
        const dist = Math.hypot(dpx, dpy);
        if (dist >= r) {
          roi[di] = origR;
          roi[di + 1] = origG;
          roi[di + 2] = origB;
          continue;
        }

        const srcRgb = sampleLinearBilinearUv(
          data,
          w,
          h,
          (srcX + dpx) * invSx,
          (srcY + dpy) * invSy,
        );
        let pR = srcRgb[0];
        let pG = srcRgb[1];
        let pB = srcRgb[2];
        if (spot.mode === 'heal') {
          const sLab = linearRgbToOklab(pR, pG, pB);
          const lOut = Math.max(sLab[0] + c0L + cxL * dpx + cyL * dpy, 0);
          const aOut = sLab[1] + c0a + cxa * dpx + cya * dpy;
          const bOut = sLab[2] + c0b + cxb * dpx + cyb * dpy;
          [pR, pG, pB] = oklabToLinearRgb(lOut, aOut, bOut);
        }

        const falloff = f <= 1e-6 ? 1 : 1 - smoothstep(rInner, r, dist);
        const wEff = clamp(falloff * opScale, 0, 1);
        const invW = 1 - wEff;
        roi[di] = Math.max(origR * invW + pR * wEff, 0);
        roi[di + 1] = Math.max(origG * invW + pG * wEff, 0);
        roi[di + 2] = Math.max(origB * invW + pB * wEff, 0);
      }
    }

    for (let dy = 0; dy < bh; dy++) {
      const dstStart = ((y0 + dy) * w + x0) * 3;
      const roiStart = dy * bw * 3;
      data.set(roi.subarray(roiStart, roiStart + bw * 3), dstStart);
    }
  }

  return img;
}

// ---- Strip/Polyline Patch Healing & Cloning (Design 011 §3.1 & §4.2, A80) ------------------

export interface ParsedLineHealStroke {
  readonly mode: 'heal' | 'clone';
  readonly points: readonly (readonly [number, number])[];
  readonly offset: readonly [number, number];
  readonly width: number;
  readonly feather: number;
  readonly opacity: number;
}

export interface FlankGeometry {
  readonly flankPts: Float32Array;
  readonly refCenter: readonly [number, number];
  readonly invMat: readonly [number, number, number];
}

/** Parses active strokes from a `lineHeal` op's `params` (shared with WebGL2). */
export function parseLineHealStrokes(params: Record<string, unknown>): ParsedLineHealStroke[] {
  const raw = params['strokes'];
  if (!Array.isArray(raw)) return [];
  const out: ParsedLineHealStroke[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const s = item as Record<string, unknown>;
    if (s['enabled'] === false) continue;
    const points = parsePointPairs(s['points']);
    const offRaw = s['offset'];
    if (
      points.length < 2 ||
      !Array.isArray(offRaw) ||
      offRaw.length !== 2 ||
      typeof offRaw[0] !== 'number' ||
      !Number.isFinite(offRaw[0]) ||
      typeof offRaw[1] !== 'number' ||
      !Number.isFinite(offRaw[1])
    ) {
      continue;
    }
    const width = num(s, 'width', 0);
    const opacity = clamp(num(s, 'opacity', DEFAULT_LINE_HEAL_OPACITY), 0, 100);
    if (width <= 0 || opacity <= 0) continue;
    const mode = s['mode'] === 'clone' ? 'clone' : 'heal';
    const feather = clamp(num(s, 'feather', DEFAULT_LINE_HEAL_FEATHER), 0, 1);
    out.push({
      mode,
      points,
      offset: [offRaw[0], offRaw[1]],
      width,
      feather,
      opacity,
    });
  }
  return out;
}

/** Computes the 16 deterministic flank sample positions in aspect space and 2×2 inverse covariance matrix. */
export function computeLineFlankGeometry(
  aspectPts: readonly (readonly [number, number])[],
  width: number,
): FlankGeometry {
  const n = aspectPts.length;
  const segLens: number[] = [];
  let totalLen = 0;
  for (let i = 0; i < n - 1; i++) {
    const l = Math.hypot(
      aspectPts[i + 1][0] - aspectPts[i][0],
      aspectPts[i + 1][1] - aspectPts[i][1],
    );
    segLens.push(l);
    totalLen += l;
  }

  const flankDist = LINE_FLANK_DIST_SCALE * width;
  const flankPts = new Float32Array(LINE_FLANK_SAMPLES * 2);
  let sumX = 0;
  let sumY = 0;

  for (let j = 0; j < LINE_FLANK_PAIRS; j++) {
    let cx = aspectPts[0][0];
    let cy = aspectPts[0][1];
    let tx = 1;
    let ty = 0;
    if (totalLen > 1e-6 && segLens.length > 0) {
      const targetS = ((j + 0.5) / LINE_FLANK_PAIRS) * totalLen;
      let acc = 0;
      let segIdx = segLens.length - 1;
      for (let i = 0; i < segLens.length; i++) {
        if (acc + segLens[i] >= targetS || i === segLens.length - 1) {
          segIdx = i;
          break;
        }
        acc += segLens[i];
      }
      const l = segLens[segIdx];
      const a = aspectPts[segIdx];
      const b = aspectPts[segIdx + 1];
      const localT = l > 1e-7 ? clamp((targetS - acc) / l, 0, 1) : 0;
      cx = a[0] + (b[0] - a[0]) * localT;
      cy = a[1] + (b[1] - a[1]) * localT;
      if (l > 1e-7) {
        tx = (b[0] - a[0]) / l;
        ty = (b[1] - a[1]) / l;
      }
    }
    const nx = -ty;
    const ny = tx;
    const px0 = cx + nx * flankDist;
    const py0 = cy + ny * flankDist;
    const px1 = cx - nx * flankDist;
    const py1 = cy - ny * flankDist;
    flankPts[j * 4] = px0;
    flankPts[j * 4 + 1] = py0;
    flankPts[j * 4 + 2] = px1;
    flankPts[j * 4 + 3] = py1;
    sumX += px0 + px1;
    sumY += py0 + py1;
  }

  const invN = 1 / LINE_FLANK_SAMPLES;
  const refX = sumX * invN;
  const refY = sumY * invN;

  let sXx = 0;
  let sXy = 0;
  let sYy = 0;
  for (let k = 0; k < LINE_FLANK_SAMPLES; k++) {
    const rx = flankPts[k * 2] - refX;
    const ry = flankPts[k * 2 + 1] - refY;
    sXx += rx * rx;
    sXy += rx * ry;
    sYy += ry * ry;
  }
  const det = sXx * sYy - sXy * sXy;
  const trace = sXx + sYy;
  const invMat: [number, number, number] =
    det > 1e-10 * trace * trace + 1e-12 ? [sYy / det, -sXy / det, sXx / det] : [0, 0, 0];

  return { flankPts, refCenter: [refX, refY], invMat };
}

function polylineDistAspect(
  pts: readonly (readonly [number, number])[],
  px: number,
  py: number,
): number {
  let bestSq = Infinity;
  for (let i = 0; i < pts.length - 1; i++) {
    const ax = pts[i][0];
    const ay = pts[i][1];
    const ex = pts[i + 1][0] - ax;
    const ey = pts[i + 1][1] - ay;
    const wx = px - ax;
    const wy = py - ay;
    const denom = ex * ex + ey * ey;
    const t = denom > 1e-12 ? clamp((wx * ex + wy * ey) / denom, 0, 1) : 0;
    const dx = wx - ex * t;
    const dy = wy - ey * t;
    const dSq = dx * dx + dy * dy;
    if (dSq < bestSq) bestSq = dSq;
  }
  return Math.sqrt(bestSq);
}

/** Suggests the cleaner perpendicular parallel source offset (`2.2 * width`) for a line-heal polyline. */
export function suggestLineHealOffset(
  points: readonly (readonly [number, number])[],
  width: number,
  imgW: number,
  imgH: number,
  sampleLab?: ((nx: number, ny: number) => readonly [number, number, number] | null) | null,
): [number, number] {
  if (points.length < 2 || width <= 0 || imgW <= 0 || imgH <= 0) return [0, 0];
  const longSide = Math.max(imgW, imgH);
  const sx = imgW / longSide;
  const sy = imgH / longSide;

  let tx = 0;
  let ty = 0;
  for (let i = 0; i < points.length - 1; i++) {
    tx += (points[i + 1][0] - points[i][0]) * sx;
    ty += (points[i + 1][1] - points[i][1]) * sy;
  }
  const tLen = Math.hypot(tx, ty);
  const nx = tLen > 1e-6 ? -ty / tLen : 0;
  const ny = tLen > 1e-6 ? tx / tLen : 1;

  const dist = LINE_AUTO_OFFSET_SCALE * width;
  const candPos: [number, number] = [
    clamp((nx * dist) / sx, -0.5, 0.5),
    clamp((ny * dist) / sy, -0.5, 0.5),
  ];
  const candNeg: [number, number] = [-candPos[0], -candPos[1]];

  const scoreSide = (off: readonly [number, number]): number => {
    const labs: (readonly [number, number, number])[] = [];
    let oob = 0;
    const last = points.length - 1;
    for (let j = 0; j < LINE_FLANK_PAIRS; j++) {
      const idx = Math.floor((j * last) / Math.max(1, LINE_FLANK_PAIRS - 1));
      const u = points[idx][0] + off[0];
      const v = points[idx][1] + off[1];
      if (u < 0.02 || u > 0.98 || v < 0.02 || v > 0.98) oob += 1;
      const lab = sampleLab?.(clamp(u, 0, 1), clamp(v, 0, 1));
      if (lab) labs.push(lab);
    }
    if (labs.length < 2) return oob;
    const inv = 1 / labs.length;
    let mL = 0;
    let ma = 0;
    let mb = 0;
    for (const [l, a, b] of labs) {
      mL += l * inv;
      ma += a * inv;
      mb += b * inv;
    }
    let vSum = 0;
    for (const [l, a, b] of labs) {
      const dl = l - mL;
      const da = a - ma;
      const db = b - mb;
      vSum += dl * dl + da * da + db * db;
    }
    return vSum * inv + oob;
  };

  return scoreSide(candPos) <= scoreSide(candNeg) ? candPos : candNeg;
}

function applyLineHeal(img: WorkingRgb, params: Record<string, unknown>): WorkingRgb {
  const strokes = parseLineHealStrokes(params);
  if (strokes.length === 0 || img.width === 0 || img.height === 0) return img;
  const { width: w, height: h, data } = img;
  const longSide = Math.max(w, h);
  const invLong = 1 / longSide;
  const sx = w * invLong;
  const sy = h * invLong;
  const invSx = 1 / sx;
  const invSy = 1 / sy;

  for (const stroke of strokes) {
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    const q: [number, number][] = stroke.points.map(([x, y]) => {
      const ax = x * sx;
      const ay = y * sy;
      if (ax < minX) minX = ax;
      if (ax > maxX) maxX = ax;
      if (ay < minY) minY = ay;
      if (ay > maxY) maxY = ay;
      return [ax, ay];
    });

    const width = stroke.width;
    const x0 = Math.max(0, Math.floor((minX - width) * longSide));
    const y0 = Math.max(0, Math.floor((minY - width) * longSide));
    const x1 = Math.min(w, Math.ceil((maxX + width) * longSide) + 1);
    const y1 = Math.min(h, Math.ceil((maxY + width) * longSide) + 1);
    if (x0 >= x1 || y0 >= y1) continue;

    const offAx = stroke.offset[0] * sx;
    const offAy = stroke.offset[1] * sy;

    let c0L = 0;
    let c0a = 0;
    let c0b = 0;
    let cxL = 0;
    let cxa = 0;
    let cxb = 0;
    let cyL = 0;
    let cya = 0;
    let cyb = 0;
    let refX = 0;
    let refY = 0;

    if (stroke.mode === 'heal') {
      const geom = computeLineFlankGeometry(q, width);
      [refX, refY] = geom.refCenter;
      let sumDL = 0;
      let sumDa = 0;
      let sumDb = 0;
      let rhsXL = 0;
      let rhsXa = 0;
      let rhsXb = 0;
      let rhsYL = 0;
      let rhsYa = 0;
      let rhsYb = 0;
      for (let k = 0; k < LINE_FLANK_SAMPLES; k++) {
        const fx = geom.flankPts[k * 2];
        const fy = geom.flankPts[k * 2 + 1];
        const tRgb = sampleLinearBilinearUv(data, w, h, fx * invSx, fy * invSy);
        const sRgb = sampleLinearBilinearUv(data, w, h, (fx + offAx) * invSx, (fy + offAy) * invSy);
        const tLab = linearRgbToOklab(tRgb[0], tRgb[1], tRgb[2]);
        const sLab = linearRgbToOklab(sRgb[0], sRgb[1], sRgb[2]);
        const rx = fx - refX;
        const ry = fy - refY;
        const dL = tLab[0] - sLab[0];
        const da = tLab[1] - sLab[1];
        const db = tLab[2] - sLab[2];
        sumDL += dL;
        sumDa += da;
        sumDb += db;
        rhsXL += dL * rx;
        rhsXa += da * rx;
        rhsXb += db * rx;
        rhsYL += dL * ry;
        rhsYa += da * ry;
        rhsYb += db * ry;
      }
      const invN = 1 / LINE_FLANK_SAMPLES;
      const [invXx, invXy, invYy] = geom.invMat;
      c0L = sumDL * invN;
      c0a = sumDa * invN;
      c0b = sumDb * invN;
      cxL = invXx * rhsXL + invXy * rhsYL;
      cxa = invXx * rhsXa + invXy * rhsYa;
      cxb = invXx * rhsXb + invXy * rhsYb;
      cyL = invXy * rhsXL + invYy * rhsYL;
      cya = invXy * rhsXa + invYy * rhsYa;
      cyb = invXy * rhsXb + invYy * rhsYb;
    }

    const bw = x1 - x0;
    const bh = y1 - y0;
    const roi = new Float32Array(bw * bh * 3);
    const opScale = stroke.opacity / 100;
    const f = stroke.feather;
    const wInner = width * (1 - f);

    for (let dy = 0; dy < bh; dy++) {
      const y = y0 + dy;
      const py = (y + 0.5) * invLong;
      for (let dx = 0; dx < bw; dx++) {
        const x = x0 + dx;
        const si = (y * w + x) * 3;
        const di = (dy * bw + dx) * 3;
        const origR = data[si];
        const origG = data[si + 1];
        const origB = data[si + 2];

        const px = (x + 0.5) * invLong;
        const dist = polylineDistAspect(q, px, py);
        if (dist >= width) {
          roi[di] = origR;
          roi[di + 1] = origG;
          roi[di + 2] = origB;
          continue;
        }

        const srcRgb = sampleLinearBilinearUv(
          data,
          w,
          h,
          (px + offAx) * invSx,
          (py + offAy) * invSy,
        );
        let pR = srcRgb[0];
        let pG = srcRgb[1];
        let pB = srcRgb[2];
        if (stroke.mode === 'heal') {
          const sLab = linearRgbToOklab(pR, pG, pB);
          const rx = px - refX;
          const ry = py - refY;
          const lOut = Math.max(sLab[0] + c0L + cxL * rx + cyL * ry, 0);
          const aOut = sLab[1] + c0a + cxa * rx + cya * ry;
          const bOut = sLab[2] + c0b + cxb * rx + cyb * ry;
          [pR, pG, pB] = oklabToLinearRgb(lOut, aOut, bOut);
        }

        const falloff = f <= 1e-6 ? 1 : 1 - smoothstep(wInner, width, dist);
        const wEff = clamp(falloff * opScale, 0, 1);
        const invW = 1 - wEff;
        roi[di] = Math.max(origR * invW + pR * wEff, 0);
        roi[di + 1] = Math.max(origG * invW + pG * wEff, 0);
        roi[di + 2] = Math.max(origB * invW + pB * wEff, 0);
      }
    }

    for (let dy = 0; dy < bh; dy++) {
      const dstStart = ((y0 + dy) * w + x0) * 3;
      const roiStart = dy * bw * 3;
      data.set(roi.subarray(roiStart, roiStart + bw * 3), dstStart);
    }
  }

  return img;
}

// ---- 2-Band Oklab Cross-Bilateral Skin Smoothing (Design 010 §4.2, A73) --------------------

export function bilateralSigmas(
  radius: number,
  refW: number,
  refH: number,
): readonly [number, number] {
  const longSide = Math.max(refW, refH);
  const sigmaC = clamp(radius * 3 * (longSide / SKIN_REF_SIDE), SKIN_MIN_SIGMA, SKIN_MAX_SIGMA);
  const sigmaF = Math.max(SKIN_MIN_FINE_SIGMA, SKIN_FINE_RATIO * sigmaC);
  return [sigmaC, sigmaF];
}

export function bilateralRangeSigma(edgeProtect: number): number {
  const t = clamp(edgeProtect / 100, 0, 1);
  return SKIN_RANGE_LO + (SKIN_RANGE_HI - SKIN_RANGE_LO) * t;
}

export function bilateralHalfWidth(sigma: number): number {
  return clamp(Math.ceil(sigma * BILATERAL_RADIUS_MULT), 1, MAX_BILATERAL_HALF);
}

function bilateralSpatialWeights(sigma: number): Float32Array {
  const half = bilateralHalfWidth(sigma);
  const inv2s2 = 1 / (2 * sigma * sigma);
  const w = new Float32Array(half + 1);
  for (let k = 0; k <= half; k++) {
    w[k] = Math.exp(-(k * k) * inv2s2);
  }
  return w;
}

/**
 * Separable cross-bilateral filter in Oklab returning packed `[L_c, a_c, b_c, L_f]` per pixel
 * (shared by `skinSmooth` and `wrinkleReduce`, `A73`, `A74`, `A76`).
 */
export function crossBilateralPairOklab(
  guideLab: Float32Array,
  w: number,
  h: number,
  sigmaC: number,
  sigmaF: number,
  sigmaR: number,
): Float32Array {
  const n = w * h;
  const wc = bilateralSpatialWeights(sigmaC);
  const wf = bilateralSpatialWeights(sigmaF);
  const halfC = wc.length - 1;
  const halfF = wf.length - 1;
  const inv2sr2 = 1 / (2 * sigmaR * sigmaR);

  const horiz = new Float32Array(n * 4);
  const maxX = w - 1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const gIdx = (row + x) * 3;
      const g0L = guideLab[gIdx];
      const g0a = guideLab[gIdx + 1];
      const g0b = guideLab[gIdx + 2];

      let scL = g0L;
      let sca = g0a;
      let scb = g0b;
      let wsumC = 1;
      let sfL = g0L;
      let wsumF = 1;

      for (let k = 1; k <= halfC; k++) {
        const xl = x - k < 0 ? 0 : x - k;
        const xr = x + k > maxX ? maxX : x + k;
        const li = (row + xl) * 3;
        const ri = (row + xr) * 3;

        const glL = guideLab[li];
        const gla = guideLab[li + 1];
        const glb = guideLab[li + 2];
        const grL = guideLab[ri];
        const gra = guideLab[ri + 1];
        const grb = guideLab[ri + 2];

        const dlL = glL - g0L;
        const dla = gla - g0a;
        const dlb = glb - g0b;
        const wrL = Math.exp(-(dlL * dlL + dla * dla + dlb * dlb) * inv2sr2);

        const drL = grL - g0L;
        const dra = gra - g0a;
        const drb = grb - g0b;
        const wrR = Math.exp(-(drL * drL + dra * dra + drb * drb) * inv2sr2);

        const wskC = wc[k];
        const wlC = wskC * wrL;
        const wrC = wskC * wrR;
        scL += glL * wlC + grL * wrC;
        sca += gla * wlC + gra * wrC;
        scb += glb * wlC + grb * wrC;
        wsumC += wlC + wrC;

        if (k <= halfF) {
          const wskF = wf[k];
          const wlF = wskF * wrL;
          const wrF = wskF * wrR;
          sfL += glL * wlF + grL * wrF;
          wsumF += wlF + wrF;
        }
      }

      const outIdx = (row + x) * 4;
      const invC = 1 / wsumC;
      horiz[outIdx] = scL * invC;
      horiz[outIdx + 1] = sca * invC;
      horiz[outIdx + 2] = scb * invC;
      horiz[outIdx + 3] = sfL / wsumF;
    }
  }

  const vert = new Float32Array(n * 4);
  const maxY = h - 1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const gIdx = (row + x) * 3;
      const g0L = guideLab[gIdx];
      const g0a = guideLab[gIdx + 1];
      const g0b = guideLab[gIdx + 2];

      const h0Idx = (row + x) * 4;
      let scL = horiz[h0Idx];
      let sca = horiz[h0Idx + 1];
      let scb = horiz[h0Idx + 2];
      let wsumC = 1;
      let sfL = horiz[h0Idx + 3];
      let wsumF = 1;

      for (let k = 1; k <= halfC; k++) {
        const yu = y - k < 0 ? 0 : y - k;
        const yd = y + k > maxY ? maxY : y + k;
        const guIdx = (yu * w + x) * 3;
        const gdIdx = (yd * w + x) * 3;
        const huIdx = (yu * w + x) * 4;
        const hdIdx = (yd * w + x) * 4;

        const duL = guideLab[guIdx] - g0L;
        const dua = guideLab[guIdx + 1] - g0a;
        const dub = guideLab[guIdx + 2] - g0b;
        const wrU = Math.exp(-(duL * duL + dua * dua + dub * dub) * inv2sr2);

        const ddL = guideLab[gdIdx] - g0L;
        const dda = guideLab[gdIdx + 1] - g0a;
        const ddb = guideLab[gdIdx + 2] - g0b;
        const wrD = Math.exp(-(ddL * ddL + dda * dda + ddb * ddb) * inv2sr2);

        const wskC = wc[k];
        const wuC = wskC * wrU;
        const wdC = wskC * wrD;
        scL += horiz[huIdx] * wuC + horiz[hdIdx] * wdC;
        sca += horiz[huIdx + 1] * wuC + horiz[hdIdx + 1] * wdC;
        scb += horiz[huIdx + 2] * wuC + horiz[hdIdx + 2] * wdC;
        wsumC += wuC + wdC;

        if (k <= halfF) {
          const wskF = wf[k];
          const wuF = wskF * wrU;
          const wdF = wskF * wrD;
          sfL += horiz[huIdx + 3] * wuF + horiz[hdIdx + 3] * wdF;
          wsumF += wuF + wdF;
        }
      }

      const outIdx = (row + x) * 4;
      const invC = 1 / wsumC;
      vert[outIdx] = scL * invC;
      vert[outIdx + 1] = sca * invC;
      vert[outIdx + 2] = scb * invC;
      vert[outIdx + 3] = sfL / wsumF;
    }
  }
  return vert;
}

function applySkinSmooth(
  img: WorkingRgb,
  params: Record<string, unknown>,
  refW = img.width,
  refH = img.height,
): WorkingRgb {
  const smoothness = clamp(num(params, 'smoothness', 0), 0, 100);
  const texturePreserve = clamp(
    num(params, 'texturePreserve', DEFAULT_SKIN_TEXTURE_PRESERVE),
    0,
    100,
  );
  const colorEvenness = clamp(num(params, 'colorEvenness', 0), 0, 100);
  const shineReduce = clamp(num(params, 'shineReduce', 0), 0, 100);
  const radius = clamp(num(params, 'radius', DEFAULT_SKIN_RADIUS), 0.5, 4);
  const edgeProtect = clamp(num(params, 'edgeProtect', DEFAULT_SKIN_EDGE_PROTECT), 0, 100);

  if (
    (smoothness === 0 && colorEvenness === 0 && shineReduce === 0) ||
    img.width === 0 ||
    img.height === 0
  ) {
    return img;
  }

  const { width: w, height: h, data } = img;
  const n = w * h;
  const guideLab = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const pi = i * 3;
    const [l, a, b] = linearRgbToOklab(data[pi], data[pi + 1], data[pi + 2]);
    guideLab[pi] = l;
    guideLab[pi + 1] = a;
    guideLab[pi + 2] = b;
  }

  const [sigmaC, sigmaF] = bilateralSigmas(radius, refW, refH);
  const sigmaR = bilateralRangeSigma(edgeProtect);
  const filtered = crossBilateralPairOklab(guideLab, w, h, sigmaC, sigmaF, sigmaR);

  const smoothT = smoothness / 100;
  const texT = texturePreserve / 100;
  const shineT = (shineReduce / 100) * SKIN_SHINE_MAX;
  const chromaT = Math.max(smoothness, colorEvenness) / 100;

  for (let i = 0; i < n; i++) {
    const gi = i * 3;
    const fi = i * 4;
    const lIn = guideLab[gi];
    const aIn = guideLab[gi + 1];
    const bIn = guideLab[gi + 2];

    const lC = filtered[fi];
    const aC = filtered[fi + 1];
    const bC = filtered[fi + 2];
    const lF = filtered[fi + 3];

    const hL = lIn - lF;
    const lSmooth = lC + texT * hL;
    const l1 = lIn + (lSmooth - lIn) * smoothT;

    const wShine = smoothstep(SKIN_SHINE_LO, SKIN_SHINE_HI, lIn) * shineT;
    const lOut = Math.max(l1 + (Math.min(l1, lC) - l1) * wShine, 0);

    const aOut = aIn + (aC - aIn) * chromaT;
    const bOut = bIn + (bC - bIn) * chromaT;
    const [r, g, b] = oklabToLinearRgb(lOut, aOut, bOut);
    data[gi] = r;
    data[gi + 1] = g;
    data[gi + 2] = b;
  }
  return img;
}

function applyWrinkleReduce(
  img: WorkingRgb,
  params: Record<string, unknown>,
  refW = img.width,
  refH = img.height,
): WorkingRgb {
  const strength = clamp(num(params, 'strength', 0), 0, 100);
  const radius = clamp(num(params, 'radius', DEFAULT_WRINKLE_RADIUS), 0.8, 3.5);
  const depthProtect = clamp(num(params, 'depthProtect', DEFAULT_WRINKLE_DEPTH_PROTECT), 0, 100);
  const texturePreserve = clamp(
    num(params, 'texturePreserve', DEFAULT_WRINKLE_TEXTURE_PRESERVE),
    0,
    100,
  );
  const colorEven = clamp(num(params, 'colorEven', DEFAULT_WRINKLE_COLOR_EVEN), 0, 100);

  if (strength === 0 || img.width === 0 || img.height === 0) return img;

  const { width: w, height: h, data } = img;
  const n = w * h;
  const guideLab = new Float32Array(n * 3);
  for (let i = 0; i < n; i++) {
    const pi = i * 3;
    const [l, a, b] = linearRgbToOklab(data[pi], data[pi + 1], data[pi + 2]);
    guideLab[pi] = l;
    guideLab[pi + 1] = a;
    guideLab[pi + 2] = b;
  }

  const [sigmaC, sigmaF] = bilateralSigmas(radius, refW, refH);
  const sigmaR = bilateralRangeSigma(WRINKLE_EDGE_PROTECT);
  const filtered = crossBilateralPairOklab(guideLab, w, h, sigmaC, sigmaF, sigmaR);

  const strengthT = strength / 100;
  const depthT = depthProtect / 100;
  const texT = texturePreserve / 100;
  const colorT = colorEven / 100;
  const tHi = WRINKLE_DEPTH_LO + (WRINKLE_DEPTH_HI - WRINKLE_DEPTH_LO) * depthT;
  const tLo = 0.5 * tHi;

  for (let i = 0; i < n; i++) {
    const gi = i * 3;
    const fi = i * 4;
    const lIn = guideLab[gi];
    const aIn = guideLab[gi + 1];
    const bIn = guideLab[gi + 2];

    const lC = filtered[fi];
    const aC = filtered[fi + 1];
    const bC = filtered[fi + 2];
    const lF = filtered[fi + 3];

    const v = Math.max(lC - lF, 0);
    if (v <= 0) continue;

    const wStruct = 1 - smoothstep(tLo, tHi, v);
    const lLift = v * wStruct * strengthT * WRINKLE_LIFT_MAX;

    const wValley = clamp(v / WRINKLE_VALLEY_SCALE, 0, 1) * wStruct;
    const hL = lIn - lF;
    const texDamp = (1 - texT) * wValley * strengthT;
    const lOut = Math.max(lIn + lLift - texDamp * hL, 0);

    const wC = wValley * colorT;
    const aOut = aIn + (aC - aIn) * wC;
    const bOut = bIn + (bC - bIn) * wC;
    const [r, g, b] = oklabToLinearRgb(lOut, aOut, bOut);
    data[gi] = r;
    data[gi + 1] = g;
    data[gi + 2] = b;
  }
  return img;
}

// ---- Diffeomorphic C² Facial Contouring (Design 010 §3.5 & §4.4, A75) ----------------------

export interface WarpKernel {
  readonly cx: number;
  readonly cy: number;
  readonly radius: number;
  readonly invRadius: number;
  readonly isScale: boolean;
  readonly dx: number;
  readonly dy: number;
  readonly k: number;
}

function pushKernel(
  cx: number,
  cy: number,
  radius: number,
  dx: number,
  dy: number,
): WarpKernel | null {
  const r = Math.max(radius, 1e-4);
  const maxD = CONTOUR_MAX_PUSH_RATIO * r;
  const len = Math.hypot(dx, dy);
  if (len < 1e-7) return null;
  let ndx = dx;
  let ndy = dy;
  if (len > maxD) {
    const s = maxD / len;
    ndx *= s;
    ndy *= s;
  }
  return { cx, cy, radius: r, invRadius: 1 / r, isScale: false, dx: ndx, dy: ndy, k: 0 };
}

function scaleKernel(cx: number, cy: number, radius: number, k: number): WarpKernel | null {
  const r = Math.max(radius, 1e-4);
  const kc = clamp(k, -CONTOUR_MAX_SCALE_K, CONTOUR_MAX_SCALE_K);
  if (Math.abs(kc) < 1e-6) return null;
  return { cx, cy, radius: r, invRadius: 1 / r, isScale: true, dx: 0, dy: 0, k: kc };
}

function readPair(obj: Record<string, unknown>, key: string): readonly [number, number] | null {
  const v = obj[key];
  if (
    !Array.isArray(v) ||
    v.length !== 2 ||
    typeof v[0] !== 'number' ||
    !Number.isFinite(v[0]) ||
    typeof v[1] !== 'number' ||
    !Number.isFinite(v[1])
  ) {
    return null;
  }
  return [v[0], v[1]];
}

/**
 * Compiles every active face in a `faceContour` op into per-face arrays of compactly-supported
 * $C^2$ warp kernels in aspect-corrected coordinates (`sx = w / long`, `sy = h / long`).
 * Shared identically by Canvas2D and WebGL2 (`A54`, `A75`).
 */
export function compileContourFaceKernels(
  params: Record<string, unknown>,
  w: number,
  h: number,
): WarpKernel[][] {
  const rawFaces = params['faces'];
  if (!Array.isArray(rawFaces) || rawFaces.length === 0 || w <= 0 || h <= 0) return [];
  const longSide = Math.max(w, h);
  const sx = w / longSide;
  const sy = h / longSide;

  const perFace: WarpKernel[][] = [];
  for (const raw of rawFaces.slice(0, MAX_CONTOUR_FACES)) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
    const f = raw as Record<string, unknown>;
    if (f['enabled'] === false) continue;
    const aObj = f['anchors'];
    if (!aObj || typeof aObj !== 'object' || Array.isArray(aObj)) continue;
    const a = aObj as Record<string, unknown>;
    const sObj = f['sliders'];
    const s: Record<string, unknown> =
      sObj && typeof sObj === 'object' && !Array.isArray(sObj)
        ? (sObj as Record<string, unknown>)
        : {};

    const foreheadP = readPair(a, 'foreheadTop');
    const chinP = readPair(a, 'chinTip');
    const jawLP = readPair(a, 'jawLeft');
    const jawRP = readPair(a, 'jawRight');
    const cheekLP = readPair(a, 'cheekLeft');
    const cheekRP = readPair(a, 'cheekRight');
    const eyeLP = readPair(a, 'eyeLeft');
    const eyeRP = readPair(a, 'eyeRight');
    const eyeLOP = readPair(a, 'eyeLeftOuter');
    const eyeROP = readPair(a, 'eyeRightOuter');
    const noseBrP = readPair(a, 'noseBridge');
    const noseTipP = readPair(a, 'noseTip');
    const noseLP = readPair(a, 'noseLeft');
    const noseRP = readPair(a, 'noseRight');
    const mouthLP = readPair(a, 'mouthLeft');
    const mouthRP = readPair(a, 'mouthRight');
    if (
      !foreheadP ||
      !chinP ||
      !jawLP ||
      !jawRP ||
      !cheekLP ||
      !cheekRP ||
      !eyeLP ||
      !eyeRP ||
      !eyeLOP ||
      !eyeROP ||
      !noseBrP ||
      !noseTipP ||
      !noseLP ||
      !noseRP ||
      !mouthLP ||
      !mouthRP
    ) {
      continue;
    }

    const fw = clamp(num(a, 'faceWidth', 0.25), 0.02, 2);
    const roll = num(a, 'rollRad', 0);
    const cosR = Math.cos(roll);
    const sinR = Math.sin(roll);
    const ex0 = cosR;
    const ex1 = sinR;
    const ey0 = -sinR;
    const ey1 = cosR;

    const pt = (p: readonly [number, number]): readonly [number, number] => [p[0] * sx, p[1] * sy];
    const forehead = pt(foreheadP);
    const chin = pt(chinP);
    const jawL = pt(jawLP);
    const jawR = pt(jawRP);
    const cheekL = pt(cheekLP);
    const cheekR = pt(cheekRP);
    const eyeL = pt(eyeLP);
    const eyeR = pt(eyeRP);
    const eyeLOut = pt(eyeLOP);
    const eyeROut = pt(eyeROP);
    const noseBr = pt(noseBrP);
    const noseTip = pt(noseTipP);
    const noseL = pt(noseLP);
    const noseR = pt(noseRP);
    const mouthL = pt(mouthLP);
    const mouthR = pt(mouthRP);
    const mouthC: readonly [number, number] = [
      0.5 * (mouthL[0] + mouthR[0]),
      0.5 * (mouthL[1] + mouthR[1]),
    ];

    const kernels: WarpKernel[] = [];
    const emit = (k: WarpKernel | null) => {
      if (k) kernels.push(k);
    };
    const sl = (key: string) => clamp(num(s, key, 0), -100, 100);

    const jawSlim = sl('jawSlim');
    if (Math.abs(jawSlim) >= 1e-4) {
      const sv = jawSlim / 100;
      const r = 0.42 * fw;
      const mag = 0.095 * fw * sv;
      emit(pushKernel(jawL[0], jawL[1], r, ex0 * -mag, ex1 * -mag));
      emit(pushKernel(jawR[0], jawR[1], r, ex0 * mag, ex1 * mag));
    }
    const cheekWidth = sl('cheekWidth');
    if (Math.abs(cheekWidth) >= 1e-4) {
      const sv = cheekWidth / 100;
      const r = 0.4 * fw;
      const mag = 0.085 * fw * sv;
      emit(pushKernel(cheekL[0], cheekL[1], r, ex0 * mag, ex1 * mag));
      emit(pushKernel(cheekR[0], cheekR[1], r, ex0 * -mag, ex1 * -mag));
    }
    const chinLength = sl('chinLength');
    if (Math.abs(chinLength) >= 1e-4) {
      const sv = chinLength / 100;
      const mag = 0.09 * fw * sv;
      emit(pushKernel(chin[0], chin[1], 0.4 * fw, ey0 * mag, ey1 * mag));
    }
    const chinWidth = sl('chinWidth');
    if (Math.abs(chinWidth) >= 1e-4) {
      const sv = chinWidth / 100;
      const r = 0.3 * fw;
      const mag = 0.065 * fw * sv;
      const up0 = ey0 * (-0.04 * fw);
      const up1 = ey1 * (-0.04 * fw);
      emit(
        pushKernel(
          chin[0] + ex0 * (0.14 * fw) + up0,
          chin[1] + ex1 * (0.14 * fw) + up1,
          r,
          ex0 * mag,
          ex1 * mag,
        ),
      );
      emit(
        pushKernel(
          chin[0] - ex0 * (0.14 * fw) + up0,
          chin[1] - ex1 * (0.14 * fw) + up1,
          r,
          ex0 * -mag,
          ex1 * -mag,
        ),
      );
    }
    const foreheadHeight = sl('foreheadHeight');
    if (Math.abs(foreheadHeight) >= 1e-4) {
      const sv = foreheadHeight / 100;
      const mag = -0.095 * fw * sv;
      emit(pushKernel(forehead[0], forehead[1], 0.46 * fw, ey0 * mag, ey1 * mag));
    }

    const eyeSize = sl('eyeSize');
    if (Math.abs(eyeSize) >= 1e-4) {
      const sv = eyeSize / 100;
      const r = 0.24 * fw;
      const k = 0.18 * sv;
      emit(scaleKernel(eyeL[0], eyeL[1], r, k));
      emit(scaleKernel(eyeR[0], eyeR[1], r, k));
    }
    const eyeSpacing = sl('eyeSpacing');
    if (Math.abs(eyeSpacing) >= 1e-4) {
      const sv = eyeSpacing / 100;
      const r = 0.26 * fw;
      const mag = 0.045 * fw * sv;
      emit(pushKernel(eyeL[0], eyeL[1], r, ex0 * mag, ex1 * mag));
      emit(pushKernel(eyeR[0], eyeR[1], r, ex0 * -mag, ex1 * -mag));
    }
    const eyeTilt = sl('eyeTilt');
    if (Math.abs(eyeTilt) >= 1e-4) {
      const sv = eyeTilt / 100;
      const r = 0.2 * fw;
      const mag = -0.042 * fw * sv;
      emit(pushKernel(eyeLOut[0], eyeLOut[1], r, ey0 * mag, ey1 * mag));
      emit(pushKernel(eyeROut[0], eyeROut[1], r, ey0 * mag, ey1 * mag));
    }

    const noseWidth = sl('noseWidth');
    if (Math.abs(noseWidth) >= 1e-4) {
      const sv = noseWidth / 100;
      const r = 0.22 * fw;
      const mag = 0.045 * fw * sv;
      emit(pushKernel(noseL[0], noseL[1], r, ex0 * mag, ex1 * mag));
      emit(pushKernel(noseR[0], noseR[1], r, ex0 * -mag, ex1 * -mag));
    }
    const noseBridge = sl('noseBridge');
    if (Math.abs(noseBridge) >= 1e-4) {
      const sv = noseBridge / 100;
      const r = 0.2 * fw;
      const mag = 0.036 * fw * sv;
      emit(
        pushKernel(
          noseBr[0] + ex0 * (0.06 * fw),
          noseBr[1] + ex1 * (0.06 * fw),
          r,
          ex0 * mag,
          ex1 * mag,
        ),
      );
      emit(
        pushKernel(
          noseBr[0] - ex0 * (0.06 * fw),
          noseBr[1] - ex1 * (0.06 * fw),
          r,
          ex0 * -mag,
          ex1 * -mag,
        ),
      );
    }
    const noseLift = sl('noseLift');
    if (Math.abs(noseLift) >= 1e-4) {
      const sv = noseLift / 100;
      const mag = -0.052 * fw * sv;
      emit(pushKernel(noseTip[0], noseTip[1], 0.24 * fw, ey0 * mag, ey1 * mag));
    }

    const mouthWidth = sl('mouthWidth');
    if (Math.abs(mouthWidth) >= 1e-4) {
      const sv = mouthWidth / 100;
      const r = 0.24 * fw;
      const mag = 0.052 * fw * sv;
      emit(pushKernel(mouthL[0], mouthL[1], r, ex0 * mag, ex1 * mag));
      emit(pushKernel(mouthR[0], mouthR[1], r, ex0 * -mag, ex1 * -mag));
    }
    const lipFullness = sl('lipFullness');
    if (Math.abs(lipFullness) >= 1e-4) {
      const sv = lipFullness / 100;
      emit(scaleKernel(mouthC[0], mouthC[1], 0.24 * fw, 0.16 * sv));
    }
    const smile = sl('smile');
    if (Math.abs(smile) >= 1e-4) {
      const sv = smile / 100;
      const r = 0.2 * fw;
      const up0 = ey0 * (-0.048 * fw * sv);
      const up1 = ey1 * (-0.048 * fw * sv);
      const out0 = ex0 * (0.015 * fw * sv);
      const out1 = ex1 * (0.015 * fw * sv);
      emit(pushKernel(mouthL[0], mouthL[1], r, up0 + out0, up1 + out1));
      emit(pushKernel(mouthR[0], mouthR[1], r, up0 - out0, up1 - out1));
    }

    if (kernels.length > 0) perFace.push(kernels);
  }
  return perFace;
}

function applyFaceContour(
  img: WorkingRgb,
  params: Record<string, unknown>,
  quality: RenderQuality,
): WorkingRgb {
  const { width: w, height: h, data } = img;
  if (w === 0 || h === 0) return img;
  const perFace = compileContourFaceKernels(params, w, h);
  if (perFace.length === 0) return img;

  const longSide = Math.max(w, h);
  const invLong = 1 / longSide;
  const maxX = w - 1;
  const maxY = h - 1;
  const sampleAt = (x: number, y: number) => (clamp(y, 0, maxY) * w + clamp(x, 0, maxX)) * 3;

  for (const kernels of perFace) {
    let minX = Infinity;
    let maxKX = -Infinity;
    let minY = Infinity;
    let maxKY = -Infinity;
    for (const k of kernels) {
      if (k.cx - k.radius < minX) minX = k.cx - k.radius;
      if (k.cx + k.radius > maxKX) maxKX = k.cx + k.radius;
      if (k.cy - k.radius < minY) minY = k.cy - k.radius;
      if (k.cy + k.radius > maxKY) maxKY = k.cy + k.radius;
    }
    const x0 = clamp(Math.floor(minX * longSide), 0, w);
    const y0 = clamp(Math.floor(minY * longSide), 0, h);
    const x1 = clamp(Math.ceil(maxKX * longSide) + 1, 0, w);
    const y1 = clamp(Math.ceil(maxKY * longSide) + 1, 0, h);
    if (x0 >= x1 || y0 >= y1) continue;

    const bw = x1 - x0;
    const bh = y1 - y0;
    const roi = new Float32Array(bw * bh * 3);

    for (let dy = 0; dy < bh; dy++) {
      const y = y0 + dy;
      const py = (y + 0.5) * invLong;
      for (let dx = 0; dx < bw; dx++) {
        const x = x0 + dx;
        const px = (x + 0.5) * invLong;
        const di = (dy * bw + dx) * 3;

        let offX = 0;
        let offY = 0;
        let touched = false;
        for (const k of kernels) {
          const vx = px - k.cx;
          const vy = py - k.cy;
          const q2 = (vx * vx + vy * vy) * (k.invRadius * k.invRadius);
          if (q2 >= 1) continue;
          const u = 1 - q2;
          const weight = u * u * u;
          touched = true;
          if (k.isScale) {
            const s = k.k * weight;
            offX += s * vx;
            offY += s * vy;
          } else {
            offX += weight * k.dx;
            offY += weight * k.dy;
          }
        }

        if (!touched) {
          const si = (y * w + x) * 3;
          roi[di] = data[si];
          roi[di + 1] = data[si + 1];
          roi[di + 2] = data[si + 2];
          continue;
        }

        const sxPx = (px - offX) * longSide - 0.5;
        const syPx = (py - offY) * longSide - 0.5;
        if (quality === 'fast') {
          const ix = Math.floor(sxPx);
          const iy = Math.floor(syPx);
          const fx = sxPx - ix;
          const fy = syPx - iy;
          const i00 = sampleAt(ix, iy);
          const i10 = sampleAt(ix + 1, iy);
          const i01 = sampleAt(ix, iy + 1);
          const i11 = sampleAt(ix + 1, iy + 1);
          const w00 = (1 - fx) * (1 - fy);
          const w10 = fx * (1 - fy);
          const w01 = (1 - fx) * fy;
          const w11 = fx * fy;
          roi[di] = Math.max(
            data[i00] * w00 + data[i10] * w10 + data[i01] * w01 + data[i11] * w11,
            0,
          );
          roi[di + 1] = Math.max(
            data[i00 + 1] * w00 + data[i10 + 1] * w10 + data[i01 + 1] * w01 + data[i11 + 1] * w11,
            0,
          );
          roi[di + 2] = Math.max(
            data[i00 + 2] * w00 + data[i10 + 2] * w10 + data[i01 + 2] * w01 + data[i11 + 2] * w11,
            0,
          );
        } else {
          const ix = Math.floor(sxPx);
          const iy = Math.floor(syPx);
          const tx = sxPx - ix;
          const ty = syPx - iy;
          const wx0 = catmullRom(-1 - tx);
          const wx1 = catmullRom(-tx);
          const wx2 = catmullRom(1 - tx);
          const wx3 = catmullRom(2 - tx);
          const wy0 = catmullRom(-1 - ty);
          const wy1 = catmullRom(-ty);
          const wy2 = catmullRom(1 - ty);
          const wy3 = catmullRom(2 - ty);
          const wy = [wy0, wy1, wy2, wy3];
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
            sr += (data[p0] * wx0 + data[p1] * wx1 + data[p2] * wx2 + data[p3] * wx3) * wj;
            sg +=
              (data[p0 + 1] * wx0 + data[p1 + 1] * wx1 + data[p2 + 1] * wx2 + data[p3 + 1] * wx3) *
              wj;
            sb +=
              (data[p0 + 2] * wx0 + data[p1 + 2] * wx1 + data[p2 + 2] * wx2 + data[p3 + 2] * wx3) *
              wj;
          }
          roi[di] = Math.max(sr, 0);
          roi[di + 1] = Math.max(sg, 0);
          roi[di + 2] = Math.max(sb, 0);
        }
      }
    }

    for (let dy = 0; dy < bh; dy++) {
      const dstStart = ((y0 + dy) * w + x0) * 3;
      const roiStart = dy * bw * 3;
      data.set(roi.subarray(roiStart, roiStart + bw * 3), dstStart);
    }
  }

  return img;
}

export const BOKEH_REF_SIDE = 2000;
export const BOKEH_MIN_SIGMA = 0.6;
export const BOKEH_MAX_SIGMA = 24.0;
export const BOKEH_RADIUS_MULT = 2.5;
export const MAX_BOKEH_HALF = 60;
export const MIN_MATTE_SIDE = 16;
export const MAX_MATTE_SIDE = 64;
export const MAX_MATTE_BYTES = 4096;
export const DEFAULT_BOKEH_RADIUS = 3.0;
export const DEFAULT_BOKEH_EDGE_FEATHER = 0.35;

export interface ParsedPortraitBokeh {
  readonly blur: number;
  readonly radius: number;
  readonly bgExposure: number;
  readonly bgSaturation: number;
  readonly edgeFeather: number;
  readonly matteW: number;
  readonly matteH: number;
  readonly matteAlpha: Uint8Array;
  readonly matteKey: string;
}

export function bokehSigma(radius: number, width: number, height: number): number {
  const longSide = Math.max(width, height);
  return clamp(radius * 2.5 * (longSide / BOKEH_REF_SIDE), BOKEH_MIN_SIGMA, BOKEH_MAX_SIGMA);
}

export function bokehHalfWidth(sigma: number): number {
  return clamp(Math.ceil(sigma * BOKEH_RADIUS_MULT), 1, MAX_BOKEH_HALF);
}

export function shapeMatteAlpha(raw: number, edgeFeather: number): number {
  const half = 0.02 + 0.48 * clamp(edgeFeather, 0, 1);
  return smoothstep(0.5 - half, 0.5 + half, clamp(raw, 0, 1));
}

function decodeBase64Bytes(encoded: string): Uint8Array | null {
  const trimmed = encoded.trim();
  if (trimmed.length === 0 || trimmed.length % 4 !== 0) return null;
  const decodeChar = (c: number): number => {
    if (c >= 65 && c <= 90) return c - 65;
    if (c >= 97 && c <= 122) return c - 97 + 26;
    if (c >= 48 && c <= 57) return c - 48 + 52;
    if (c === 43) return 62;
    if (c === 47) return 63;
    return -1;
  };
  let pad = 0;
  if (trimmed.endsWith('==')) pad = 2;
  else if (trimmed.endsWith('=')) pad = 1;
  const out = new Uint8Array((trimmed.length / 4) * 3 - pad);
  let oi = 0;
  for (let i = 0; i < trimmed.length; i += 4) {
    const isLast = i + 4 === trimmed.length;
    const v0 = decodeChar(trimmed.charCodeAt(i));
    const v1 = decodeChar(trimmed.charCodeAt(i + 1));
    if (v0 < 0 || v1 < 0) return null;
    const c2 = trimmed.charCodeAt(i + 2);
    const c3 = trimmed.charCodeAt(i + 3);
    if (c2 === 61 && c3 === 61 && isLast) {
      out[oi++] = (v0 << 2) | (v1 >> 4);
    } else if (c3 === 61 && isLast) {
      const v2 = decodeChar(c2);
      if (v2 < 0) return null;
      out[oi++] = (v0 << 2) | (v1 >> 4);
      out[oi++] = ((v1 << 4) | (v2 >> 2)) & 0xff;
    } else {
      const v2 = decodeChar(c2);
      const v3 = decodeChar(c3);
      if (v2 < 0 || v3 < 0) return null;
      out[oi++] = (v0 << 2) | (v1 >> 4);
      out[oi++] = ((v1 << 4) | (v2 >> 2)) & 0xff;
      out[oi++] = ((v2 << 6) | v3) & 0xff;
    }
  }
  return out;
}

export function parsePortraitBokeh(params: Record<string, unknown>): ParsedPortraitBokeh | null {
  const blur = clamp(num(params, 'blur', 0), 0, 100);
  const radius = clamp(num(params, 'radius', DEFAULT_BOKEH_RADIUS), 0.5, 8.0);
  const bgExposure = clamp(num(params, 'bgExposure', 0), -2.0, 1.0);
  const bgSaturation = clamp(num(params, 'bgSaturation', 0), -100.0, 100.0);
  const edgeFeather = clamp(num(params, 'edgeFeather', DEFAULT_BOKEH_EDGE_FEATHER), 0, 1);
  if (blur <= 0 && Math.abs(bgExposure) <= 1e-4 && Math.abs(bgSaturation) <= 1e-4) {
    return null;
  }
  const matte = params['matte'];
  if (!matte || typeof matte !== 'object') return null;
  const mObj = matte as Record<string, unknown>;
  const mw = Math.round(num(mObj, 'w', 0));
  const mh = Math.round(num(mObj, 'h', 0));
  const alphaStr = typeof mObj['alpha'] === 'string' ? mObj['alpha'] : '';
  if (
    mw < MIN_MATTE_SIDE ||
    mw > MAX_MATTE_SIDE ||
    mh < MIN_MATTE_SIDE ||
    mh > MAX_MATTE_SIDE ||
    mw * mh > MAX_MATTE_BYTES
  ) {
    return null;
  }
  const bytes = decodeBase64Bytes(alphaStr);
  if (!bytes || bytes.length !== mw * mh) return null;
  return {
    blur,
    radius,
    bgExposure,
    bgSaturation,
    edgeFeather,
    matteW: mw,
    matteH: mh,
    matteAlpha: bytes,
    matteKey: `${mw}x${mh}:${alphaStr}`,
  };
}

function sampleMatteRaw(alpha: Uint8Array, mw: number, mh: number, u: number, v: number): number {
  const fx = clamp(u * mw - 0.5, 0, mw - 1);
  const fy = clamp(v * mh - 0.5, 0, mh - 1);
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  const x1 = Math.min(x0 + 1, mw - 1);
  const y1 = Math.min(y0 + 1, mh - 1);
  const tx = fx - x0;
  const ty = fy - y0;
  const a00 = alpha[y0 * mw + x0] / 255;
  const a10 = alpha[y0 * mw + x1] / 255;
  const a01 = alpha[y1 * mw + x0] / 255;
  const a11 = alpha[y1 * mw + x1] / 255;
  const top = a00 + (a10 - a00) * tx;
  const bot = a01 + (a11 - a01) * tx;
  return top + (bot - top) * ty;
}

function applyBgGrade(
  r: number,
  g: number,
  b: number,
  expMult: number,
  satFactor: number,
): [number, number, number] {
  const er = r * expMult;
  const eg = g * expMult;
  const eb = b * expMult;
  const y = LUMA_R * er + LUMA_G * eg + LUMA_B * eb;
  return [
    Math.max(y + (er - y) * satFactor, 0),
    Math.max(y + (eg - y) * satFactor, 0),
    Math.max(y + (eb - y) * satFactor, 0),
  ];
}

function applyPortraitBokeh(img: WorkingRgb, params: Record<string, unknown>): WorkingRgb {
  const parsed = parsePortraitBokeh(params);
  if (!parsed || img.width === 0 || img.height === 0) return img;
  const { width: w, height: h, data } = img;
  const n = w * h;
  const invW = 1 / w;
  const invH = 1 / h;

  const wBg = new Float32Array(n);
  for (let y = 0; y < h; y++) {
    const v = (y + 0.5) * invH;
    const rowBase = y * w;
    for (let x = 0; x < w; x++) {
      const u = (x + 0.5) * invW;
      const raw = sampleMatteRaw(parsed.matteAlpha, parsed.matteW, parsed.matteH, u, v);
      wBg[rowBase + x] = 1 - shapeMatteAlpha(raw, parsed.edgeFeather);
    }
  }

  const blurT = clamp(parsed.blur / 100, 0, 1);
  const expMult = Math.pow(2, parsed.bgExposure);
  const satFactor = Math.max(1 + parsed.bgSaturation / 100, 0);

  if (blurT <= 0) {
    for (let i = 0; i < n; i++) {
      const wb = wBg[i];
      if (wb <= 1e-6) continue;
      const pi = i * 3;
      const [br, bg, bb] = applyBgGrade(data[pi], data[pi + 1], data[pi + 2], expMult, satFactor);
      data[pi] = data[pi] + (br - data[pi]) * wb;
      data[pi + 1] = data[pi + 1] + (bg - data[pi + 1]) * wb;
      data[pi + 2] = data[pi + 2] + (bb - data[pi + 2]) * wb;
    }
    return img;
  }

  const sigma = bokehSigma(parsed.radius, w, h);
  const half = bokehHalfWidth(sigma);
  const inv2s2 = 1 / (2 * sigma * sigma);
  const weights = new Float32Array(half + 1);
  let normW = 0;
  for (let k = 0; k <= half; k++) {
    const wk = Math.exp(-(k * k) * inv2s2);
    weights[k] = wk;
    normW += k === 0 ? wk : 2 * wk;
  }
  const invNormW = 1 / normW;

  // Pass 1: Horizontal foreground-aware blur -> RGBA packed [r, g, b, sumW / normW]
  const horiz = new Float32Array(n * 4);
  const maxX = w - 1;
  for (let y = 0; y < h; y++) {
    const rowBase = y * w;
    for (let x = 0; x < w; x++) {
      const cIdx = (rowBase + x) * 3;
      const wb0 = wBg[rowBase + x];
      let sr = data[cIdx] * wb0;
      let sg = data[cIdx + 1] * wb0;
      let sb = data[cIdx + 2] * wb0;
      let sw = wb0;
      for (let k = 1; k <= half; k++) {
        const wk = weights[k];
        const xl = Math.max(x - k, 0);
        const xr = Math.min(x + k, maxX);
        const wl = wk * wBg[rowBase + xl];
        const wr = wk * wBg[rowBase + xr];
        const li = (rowBase + xl) * 3;
        const ri = (rowBase + xr) * 3;
        sr += data[li] * wl + data[ri] * wr;
        sg += data[li + 1] * wl + data[ri + 1] * wr;
        sb += data[li + 2] * wl + data[ri + 2] * wr;
        sw += wl + wr;
      }
      const hi = (rowBase + x) * 4;
      if (sw > 1e-5) {
        const invSw = 1 / sw;
        horiz[hi] = sr * invSw;
        horiz[hi + 1] = sg * invSw;
        horiz[hi + 2] = sb * invSw;
        horiz[hi + 3] = sw * invNormW;
      } else {
        horiz[hi] = data[cIdx];
        horiz[hi + 1] = data[cIdx + 1];
        horiz[hi + 2] = data[cIdx + 2];
        horiz[hi + 3] = 0;
      }
    }
  }

  // Pass 2: Vertical foreground-aware blur + exposure/saturation + exact foreground preserve
  const out = new Float32Array(n * 3);
  const maxY = h - 1;
  for (let y = 0; y < h; y++) {
    const rowBase = y * w;
    for (let x = 0; x < w; x++) {
      const idx = rowBase + x;
      const pi = idx * 3;
      const srcR = data[pi];
      const srcG = data[pi + 1];
      const srcB = data[pi + 2];
      const wb = wBg[idx];
      if (wb <= 1e-6) {
        out[pi] = srcR;
        out[pi + 1] = srcG;
        out[pi + 2] = srcB;
        continue;
      }
      const h0 = idx * 4;
      let sr = horiz[h0] * horiz[h0 + 3];
      let sg = horiz[h0 + 1] * horiz[h0 + 3];
      let sb = horiz[h0 + 2] * horiz[h0 + 3];
      let sw = horiz[h0 + 3];
      for (let k = 1; k <= half; k++) {
        const wk = weights[k];
        const yu = Math.max(y - k, 0);
        const yd = Math.min(y + k, maxY);
        const ui = (yu * w + x) * 4;
        const di = (yd * w + x) * 4;
        const wu = wk * horiz[ui + 3];
        const wd = wk * horiz[di + 3];
        sr += horiz[ui] * wu + horiz[di] * wd;
        sg += horiz[ui + 1] * wu + horiz[di + 1] * wd;
        sb += horiz[ui + 2] * wu + horiz[di + 2] * wd;
        sw += wu + wd;
      }
      let br = srcR;
      let bg = srcG;
      let bb = srcB;
      if (sw > 1e-5) {
        const invSw = 1 / sw;
        br = sr * invSw;
        bg = sg * invSw;
        bb = sb * invSw;
      }
      const mr = srcR + (br - srcR) * blurT;
      const mg = srcG + (bg - srcG) * blurT;
      const mb = srcB + (bb - srcB) * blurT;
      const [gr, gg, gb] = applyBgGrade(mr, mg, mb, expMult, satFactor);
      out[pi] = srcR + (gr - srcR) * wb;
      out[pi + 1] = srcG + (gg - srcG) * wb;
      out[pi + 2] = srcB + (gb - srcB) * wb;
    }
  }

  return { width: w, height: h, data: out };
}

/**
 * Executes active (`enabled: true`) operations in strict array order (`A52`).
 * Unknown ops are safely skipped. When `overlay` is given, composites the selected mask's
 * effective weight (`m * w_range * opacity`) onto the final sRGB output (`E37`).
 */
export function applyOps(
  input: WorkingRgb,
  ops: readonly EditOp[],
  quality: RenderQuality = 'high',
  overlay?: MaskOverlayOptions | null,
): WorkingRgb {
  let img: WorkingRgb = {
    width: input.width,
    height: input.height,
    data: new Float32Array(input.data),
  };
  if (img.width === 0 || img.height === 0 || ops.length === 0) return img;

  let overlayMask: { plane: Float32Array; width: number; height: number } | null = null;

  for (const op of ops) {
    if (overlay && op.id === overlay.opId && op.op === 'masked') {
      overlayMask = {
        plane: evaluateEffectiveMaskPlane(img, op.params ?? {}),
        width: img.width,
        height: img.height,
      };
    }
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
        if (overlayMask) {
          overlayMask = transformMaskPlaneGeom(
            overlayMask.plane,
            overlayMask.width,
            overlayMask.height,
            op,
            quality,
          );
        }
        break;
      case 'flip':
        img = applyFlip(img, Boolean(p['horizontal']), Boolean(p['vertical']));
        if (overlayMask) {
          overlayMask = transformMaskPlaneGeom(
            overlayMask.plane,
            overlayMask.width,
            overlayMask.height,
            op,
            quality,
          );
        }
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
        if (overlayMask) {
          overlayMask = transformMaskPlaneGeom(
            overlayMask.plane,
            overlayMask.width,
            overlayMask.height,
            op,
            quality,
          );
        }
        break;
      case 'sharpen':
        img = applySharpen(img, num(p, 'amount', 0), num(p, 'radius', 1));
        break;
      case 'spotHeal':
        img = applySpotHeal(img, p);
        break;
      case 'lineHeal':
        img = applyLineHeal(img, p);
        break;
      case 'skinSmooth':
        img = applySkinSmooth(img, p);
        break;
      case 'wrinkleReduce':
        img = applyWrinkleReduce(img, p);
        break;
      case 'faceContour':
        img = applyFaceContour(img, p, quality);
        if (overlayMask) {
          overlayMask = transformMaskPlaneGeom(
            overlayMask.plane,
            overlayMask.width,
            overlayMask.height,
            op,
            quality,
          );
        }
        break;
      case 'portraitBokeh':
        img = applyPortraitBokeh(img, p);
        break;
      case 'masked':
        img = applyMasked(img, p, quality);
        break;
    }
  }

  if (
    overlay &&
    overlayMask &&
    overlayMask.width === img.width &&
    overlayMask.height === img.height
  ) {
    const { data } = img;
    const plane = overlayMask.plane;
    const n = img.width * img.height;
    for (let i = 0; i < n; i++) {
      const w = clamp(plane[i], 0, 1);
      const pi = i * 3;
      if (overlay.style === 'alpha') {
        const lin = srgbToLinear(w);
        data[pi] = lin;
        data[pi + 1] = lin;
        data[pi + 2] = lin;
      } else if (w > 0) {
        const alpha = w * 0.55;
        const inv = 1 - alpha;
        const tr = overlay.style === 'red' ? 0.95 : 0.1;
        const tg = overlay.style === 'red' ? 0.15 : 0.85;
        const tb = overlay.style === 'red' ? 0.15 : 0.95;
        data[pi] = srgbToLinear(clamp(linearToSrgb(data[pi]) * inv + tr * alpha, 0, 1));
        data[pi + 1] = srgbToLinear(clamp(linearToSrgb(data[pi + 1]) * inv + tg * alpha, 0, 1));
        data[pi + 2] = srgbToLinear(clamp(linearToSrgb(data[pi + 2]) * inv + tb * alpha, 0, 1));
      }
    }
  }

  return img;
}

/**
 * WebGL2 live rendering pipeline (`A54`, `A67`): uploads the unedited working image
 * (`1600u`/`2560u`) once into a GPU texture and executes the ordered `EditOp[]` action chain
 * using ping-pong framebuffers (RGBA16F when `EXT_color_buffer_float` is available, else RGBA8),
 * multi-pass cached mask accumulation (`R16F`/`R8` FBOs in <= 64-point chunks), and live
 * effective-mask overlay rendering (`E37`).
 *
 * Formulas and constants mirror `src-tauri/src/image/edit/` and `edit-math.ts` verbatim.
 */
import type { EditOp } from '../../core/sidecar/sidecar.models';
import {
  bilateralHalfWidth,
  bilateralRangeSigma,
  bilateralSigmas,
  BLACKS_HI,
  BLACKS_LO,
  BLACKS_SHIFT,
  bokehHalfWidth,
  bokehSigma,
  BRIGHTNESS_BELL,
  BRIGHTNESS_SHIFT,
  buildCombinedCurveTexture,
  clamp,
  COLOR_GRADING_ROLLOFF_HI,
  COLOR_GRADING_ROLLOFF_LO,
  compileContourFaceKernels,
  computeCropBounds,
  computeLineFlankGeometry,
  CONTRAST_SCALE,
  CURVE_LUT_LEN,
  DEFAULT_MONO_BLUE,
  DEFAULT_MONO_GREEN,
  DEFAULT_MONO_RED,
  DEFAULT_NEUTRALIZE_WARMTH_PRESERVE,
  DEFAULT_SKIN_EDGE_PROTECT,
  DEFAULT_SKIN_RADIUS,
  DEFAULT_SKIN_TEXTURE_PRESERVE,
  DEFAULT_SKIN_TONE_TARGET_CHROMA,
  DEFAULT_SKIN_TONE_TARGET_HUE_RAD,
  DEFAULT_WRINKLE_COLOR_EVEN,
  DEFAULT_WRINKLE_DEPTH_PROTECT,
  DEFAULT_WRINKLE_RADIUS,
  DEFAULT_WRINKLE_TEXTURE_PRESERVE,
  effectiveSharpenSigma,
  gaussianHalfKernel,
  HIGHLIGHTS_EV_PER_UNIT,
  HIGHLIGHTS_HI,
  HIGHLIGHTS_LO,
  LINE_FLANK_SAMPLES,
  LUMA_B,
  LUMA_G,
  LUMA_R,
  MaskOverlayOptions,
  MAX_BILATERAL_HALF,
  MAX_BOKEH_HALF,
  MAX_CONTOUR_KERNELS_PER_FACE,
  NEUTRALIZE_HI_0,
  NEUTRALIZE_HI_1,
  NEUTRALIZE_LIFT_SCALE,
  NEUTRALIZE_LO_0,
  NEUTRALIZE_LO_1,
  NEUTRALIZE_RED_SCALE,
  NEUTRALIZE_YELLOW_SCALE,
  ParsedLineHealStroke,
  ParsedMaskRange,
  ParsedMaskShape,
  ParsedPortraitBokeh,
  ParsedSpotHealEntry,
  parseLineHealStrokes,
  parseMaskSpec,
  parsePortraitBokeh,
  parseSpotHealEntries,
  prepareColorGrading,
  SHADOWS_EV_PER_UNIT,
  SHADOWS_HI,
  SHADOWS_LO,
  SHARPEN_MAX_STRENGTH,
  SKIN_LIP_PROTECT_HI,
  SKIN_LIP_PROTECT_LO,
  SKIN_SECTOR_CHROMA_HI_0,
  SKIN_SECTOR_CHROMA_HI_1,
  SKIN_SECTOR_CHROMA_LO_0,
  SKIN_SECTOR_CHROMA_LO_1,
  SKIN_SECTOR_LUMA_HI_0,
  SKIN_SECTOR_LUMA_HI_1,
  SKIN_SECTOR_LUMA_LO_0,
  SKIN_SECTOR_LUMA_LO_1,
  SKIN_SECTOR_THETA_HI_0,
  SKIN_SECTOR_THETA_HI_1,
  SKIN_SECTOR_THETA_LO_0,
  SKIN_SECTOR_THETA_LO_1,
  SKIN_SHINE_HI,
  SKIN_SHINE_LO,
  SKIN_SHINE_MAX,
  SKIN_TONE_REDNESS_SCALE,
  SKIN_TONE_UNIFORMITY_SCALE,
  SPOT_RING_RADIUS_SCALE,
  SPOT_RING_SAMPLES,
  VIBRANCE_SKIN_EDGE,
  VIBRANCE_SKIN_PROTECT,
  WarpKernel,
  whiteBalanceGains,
  WHITES_EV_PER_UNIT,
  WHITES_HI,
  WHITES_LO,
  WRINKLE_DEPTH_HI,
  WRINKLE_DEPTH_LO,
  WRINKLE_EDGE_PROTECT,
  WRINKLE_LIFT_MAX,
  WRINKLE_VALLEY_SCALE,
} from './edit-math';

export interface RenderedSize {
  readonly width: number;
  readonly height: number;
}

const MAX_MASK_POINTS_PER_PASS = 64;
const MAX_CACHED_MASKS = 8;
const MAX_SPOTS_PER_PASS = 16;
const MAX_LINE_HEAL_SEGMENTS_PER_PASS = 16;
const MAX_LINE_HEAL_POINTS_PER_PASS = MAX_LINE_HEAL_SEGMENTS_PER_PASS + 1;

/** Formats a JS number as a valid GLSL ES 3.00 float literal (always includes a decimal point). */
export function glslFloat(n: number): string {
  const s = String(n);
  return s.includes('.') || s.includes('e') || s.includes('E') ? s : `${s}.0`;
}

/**
 * Deterministic cache key for a mask's geometry (`A67`): depends only on dimensions and active
 * shapes so dragging color/tone/opacity/range sliders reuses the cached mask texture at 60 fps.
 */
export function maskGeometryCacheKey(
  width: number,
  height: number,
  shapes: readonly ParsedMaskShape[],
): string {
  return `${width}x${height}:${JSON.stringify(shapes)}`;
}

const VERT_SRC = `#version 300 es
precision highp float;
out vec2 vUv;
void main() {
  vec2 pos = vec2((gl_VertexID == 1) ? 3.0 : -1.0, (gl_VertexID == 2) ? 3.0 : -1.0);
  vUv = pos * 0.5 + 0.5;
  gl_Position = vec4(pos, 0.0, 1.0);
}
`;

const COMMON_GLSL = `
const vec3 LUMA = vec3(${glslFloat(LUMA_R)}, ${glslFloat(LUMA_G)}, ${glslFloat(LUMA_B)});

float srgbToLinearCh(float v) {
  v = max(v, 0.0);
  return v <= 0.04045 ? v / 12.92 : pow((v + 0.055) / 1.055, 2.4);
}
vec3 srgbToLinear(vec3 c) {
  return vec3(srgbToLinearCh(c.r), srgbToLinearCh(c.g), srgbToLinearCh(c.b));
}
float linearToSrgbCh(float c) {
  c = clamp(c, 0.0, 1.0);
  return c <= 0.0031308 ? c * 12.92 : 1.055 * pow(max(c, 1e-7), 1.0 / 2.4) - 0.055;
}
vec3 linearToSrgb(vec3 c) {
  return vec3(linearToSrgbCh(c.r), linearToSrgbCh(c.g), linearToSrgbCh(c.b));
}
float luma(vec3 c) {
  return dot(c, LUMA);
}
float cbrtPos(float x) {
  return x <= 0.0 ? 0.0 : pow(x, 1.0 / 3.0);
}
vec3 linearRgbToOklab(vec3 c) {
  vec3 p = max(c, vec3(0.0));
  float l = 0.4122214708 * p.r + 0.5363325363 * p.g + 0.0514459929 * p.b;
  float m = 0.2119034982 * p.r + 0.6806995451 * p.g + 0.1073969566 * p.b;
  float s = 0.0883024619 * p.r + 0.2817188376 * p.g + 0.6299787005 * p.b;
  float lp = cbrtPos(l);
  float mp = cbrtPos(m);
  float sp = cbrtPos(s);
  return vec3(
    0.2104542553 * lp + 0.7936177850 * mp - 0.0040720468 * sp,
    1.9779984951 * lp - 2.4285922050 * mp + 0.4505937099 * sp,
    0.0259040371 * lp + 0.7827717662 * mp - 0.8086757660 * sp
  );
}
vec3 oklabToLinearRgb(vec3 lab) {
  float lp = lab.x + 0.3963377774 * lab.y + 0.2158037573 * lab.z;
  float mp = lab.x - 0.1055613458 * lab.y - 0.0638541728 * lab.z;
  float sp = lab.x - 0.0894841775 * lab.y - 1.2914855480 * lab.z;
  float l = lp * lp * lp;
  float m = mp * mp * mp;
  float s = sp * sp * sp;
  return max(vec3(
    4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s,
    -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s,
    -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s
  ), vec3(0.0));
}
float evalRangeBand(float x, vec4 band, float feather) {
  float f = max(feather, 1e-5);
  float w = 1.0;
  if (band.x > 0.5) w *= smoothstep(band.y - f, band.y + f, x);
  if (band.z > 0.5) w *= 1.0 - smoothstep(band.w - f, band.w + f, x);
  return w;
}
`;

// Point-wise single-op shader (opType dispatched by uniform, operating in linear RGB).
const POINT_FRAG_SRC = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uTex;
uniform sampler2D uCurveLut;
uniform int uInputSrgb;
uniform int uOutputSrgb;
uniform int uOp;
uniform vec4 uP0;
uniform vec4 uP1;
uniform vec4 uP2;
${COMMON_GLSL}

void main() {
  vec3 c = texture(uTex, vUv).rgb;
  if (uInputSrgb == 1) c = srgbToLinear(c);

  if (uOp == 1) {
    c = max(c * uP0.rgb, vec3(0.0));
  } else if (uOp == 2) {
    c = max(c * uP0.x, vec3(0.0));
  } else if (uOp == 3) {
    vec3 v = linearToSrgb(c);
    vec3 u = 2.0 * v - 1.0;
    vec3 bell = 1.0 - u * u;
    c = srgbToLinear(clamp(v + ${glslFloat(BRIGHTNESS_BELL)} * uP0.x * bell + ${glslFloat(BRIGHTNESS_SHIFT)} * uP0.x, 0.0, 1.0));
  } else if (uOp == 4) {
    vec3 v = linearToSrgb(c);
    c = srgbToLinear(clamp((v - 0.5) * uP0.x + 0.5, 0.0, 1.0));
  } else if (uOp == 5) {
    float yp = linearToSrgbCh(luma(c));
    float w = smoothstep(${glslFloat(HIGHLIGHTS_LO)}, ${glslFloat(HIGHLIGHTS_HI)}, yp);
    c = max(c * exp2(w * uP0.x), vec3(0.0));
  } else if (uOp == 6) {
    float yp = linearToSrgbCh(luma(c));
    float w = 1.0 - smoothstep(${glslFloat(SHADOWS_LO)}, ${glslFloat(SHADOWS_HI)}, yp);
    c = max(c * exp2(w * uP0.x), vec3(0.0));
  } else if (uOp == 7) {
    float yp = linearToSrgbCh(luma(c));
    float w = smoothstep(${glslFloat(WHITES_LO)}, ${glslFloat(WHITES_HI)}, yp);
    c = max(c * exp2(w * uP0.x), vec3(0.0));
  } else if (uOp == 8) {
    float yp = linearToSrgbCh(luma(c));
    float w = 1.0 - smoothstep(${glslFloat(BLACKS_LO)}, ${glslFloat(BLACKS_HI)}, yp);
    float shift = w * uP0.x;
    if (c.r <= 1.0) c.r = srgbToLinearCh(clamp(linearToSrgbCh(c.r) + shift, 0.0, 1.0));
    if (c.g <= 1.0) c.g = srgbToLinearCh(clamp(linearToSrgbCh(c.g) + shift, 0.0, 1.0));
    if (c.b <= 1.0) c.b = srgbToLinearCh(clamp(linearToSrgbCh(c.b) + shift, 0.0, 1.0));
  } else if (uOp == 9) {
    vec3 s = linearToSrgb(c);
    float r = texture(uCurveLut, vec2((s.r * ${glslFloat(CURVE_LUT_LEN - 1)} + 0.5) / ${glslFloat(CURVE_LUT_LEN)}, 0.5)).r;
    float g = texture(uCurveLut, vec2((s.g * ${glslFloat(CURVE_LUT_LEN - 1)} + 0.5) / ${glslFloat(CURVE_LUT_LEN)}, 0.5)).g;
    float b = texture(uCurveLut, vec2((s.b * ${glslFloat(CURVE_LUT_LEN - 1)} + 0.5) / ${glslFloat(CURVE_LUT_LEN)}, 0.5)).b;
    c = srgbToLinear(vec3(r, g, b));
  } else if (uOp == 10) {
    float y = luma(c);
    c = max(vec3(y) + (c - vec3(y)) * uP0.x, vec3(0.0));
  } else if (uOp == 11) {
    vec3 s = linearToSrgb(c);
    float maxC = max(max(s.r, s.g), s.b);
    float minC = min(min(s.r, s.g), s.b);
    float sat = maxC > 1e-6 ? (maxC - minC) / maxC : 0.0;
    float skin = smoothstep(0.0, ${glslFloat(VIBRANCE_SKIN_EDGE)}, s.r - s.g) *
                 smoothstep(0.0, ${glslFloat(VIBRANCE_SKIN_EDGE)}, s.g - s.b);
    float skinFactor = uP0.x > 0.0 ? (1.0 - ${glslFloat(VIBRANCE_SKIN_PROTECT)} * skin) : 1.0;
    float factor = max(1.0 + uP0.x * (1.0 - sat) * skinFactor, 0.0);
    float y = luma(c);
    c = max(vec3(y) + (c - vec3(y)) * factor, vec3(0.0));
  } else if (uOp == 12) {
    vec3 s = linearToSrgb(c);
    float y = clamp(dot(uP0.rgb, s), 0.0, 1.0);
    c = vec3(srgbToLinearCh(y));
  } else if (uOp == 13) {
    // neutralize: uP0 = (yellowFactor, redFactor, bTarget, liftFactor)
    vec3 lab = linearRgbToOklab(c);
    float bOut = lab.z - max(lab.z - uP0.z, 0.0) * uP0.x;
    float aOut = lab.y - max(lab.y, 0.0) * uP0.y;
    float wLo = smoothstep(${glslFloat(NEUTRALIZE_LO_0)}, ${glslFloat(NEUTRALIZE_LO_1)}, lab.x);
    float wHi = 1.0 - smoothstep(${glslFloat(NEUTRALIZE_HI_0)}, ${glslFloat(NEUTRALIZE_HI_1)}, lab.x);
    float lOut = max(lab.x + uP0.w * wLo * wHi * (1.0 - min(lab.x, 1.0)), 0.0);
    c = oklabToLinearRgb(vec3(lOut, aOut, bOut));
  } else if (uOp == 14) {
    // skinTone: uP0 = (uniformityFactor, rednessFactor, thetaStar, aRef), uP1.x = protectLips
    vec3 lab = linearRgbToOklab(c);
    float chroma = length(lab.yz);
    if (chroma > 1e-6) {
      float theta = atan(lab.z, lab.y);
      float wTheta = smoothstep(${glslFloat(SKIN_SECTOR_THETA_LO_0)}, ${glslFloat(SKIN_SECTOR_THETA_LO_1)}, theta) *
                     (1.0 - smoothstep(${glslFloat(SKIN_SECTOR_THETA_HI_0)}, ${glslFloat(SKIN_SECTOR_THETA_HI_1)}, theta));
      float wChroma = smoothstep(${glslFloat(SKIN_SECTOR_CHROMA_LO_0)}, ${glslFloat(SKIN_SECTOR_CHROMA_LO_1)}, chroma) *
                      (1.0 - smoothstep(${glslFloat(SKIN_SECTOR_CHROMA_HI_0)}, ${glslFloat(SKIN_SECTOR_CHROMA_HI_1)}, chroma));
      float wLuma = smoothstep(${glslFloat(SKIN_SECTOR_LUMA_LO_0)}, ${glslFloat(SKIN_SECTOR_LUMA_LO_1)}, lab.x) *
                    (1.0 - smoothstep(${glslFloat(SKIN_SECTOR_LUMA_HI_0)}, ${glslFloat(SKIN_SECTOR_LUMA_HI_1)}, lab.x));
      float wSkin = wTheta * wChroma * wLuma;
      float wLip = uP1.x > 0.5 ? (1.0 - smoothstep(${glslFloat(SKIN_LIP_PROTECT_LO)}, ${glslFloat(SKIN_LIP_PROTECT_HI)}, lab.y)) : 1.0;
      float w = wSkin * wLip;
      if (w > 0.0) {
        float tau = ${glslFloat(Math.PI * 2)};
        float pi = ${glslFloat(Math.PI)};
        float rawD = uP0.z - theta;
        float dTheta = rawD - tau * floor((rawD + pi) / tau);
        float thetaP = theta + uP0.x * w * dTheta;
        float aP = chroma * cos(thetaP);
        float bP = chroma * sin(thetaP);
        float excessA = max(aP - uP0.w, 0.0);
        float aOut = aP - uP0.y * w * excessA;
        c = oklabToLinearRgb(vec3(lab.x, aOut, bP));
      }
    }
  } else if (uOp == 15) {
    // colorGrading: uP0=(aS,bS,dlS,aM), uP1=(bM,dlM,aH,bH), uP2=(dlH,sLo,mid,hHi)
    float y = clamp(luma(c), 0.0, 1.0);
    float wS = 1.0 - smoothstep(uP2.y, uP2.z, y);
    float wH = smoothstep(uP2.z, uP2.w, y);
    float wM = max(1.0 - wS - wH, 0.0);
    vec3 lab = linearRgbToOklab(c);
    float rolloff = smoothstep(0.0, ${glslFloat(COLOR_GRADING_ROLLOFF_LO)}, lab.x) *
                    (1.0 - smoothstep(${glslFloat(COLOR_GRADING_ROLLOFF_HI)}, 1.0, lab.x));
    if (rolloff > 0.0) {
      float da = (wS * uP0.x + wM * uP0.w + wH * uP1.z) * rolloff;
      float db = (wS * uP0.y + wM * uP1.x + wH * uP1.w) * rolloff;
      float dl = (wS * uP0.z + wM * uP1.y + wH * uP2.x) * rolloff;
      c = oklabToLinearRgb(vec3(max(lab.x + dl, 0.0), lab.y + da, lab.z + db));
    }
  }

  if (uOutputSrgb == 1) c = linearToSrgb(c);
  outColor = vec4(c, 1.0);
}
`;

// Geometry shader: rotate (90/180/270), flip (H/V), crop + straighten angle, or final presentation blit with optional mask overlay.
const GEOM_FRAG_SRC = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uTex;
uniform sampler2D uOverlayTex;
uniform int uInputSrgb;
uniform int uOutputSrgb;
uniform int uMode; // 0=blit, 1=rot90, 2=rot180, 3=rot270, 4=flip, 5=crop
uniform vec2 uSrcSize;
uniform vec2 uDstSize;
uniform vec4 uCrop; // (x0, y0, cosT, sinT) or (flipH, flipV, 0, 0)
uniform int uFlipY; // 1 when presenting to screen (WebGL origin bottom-left vs image top-left)
uniform int uOverlayStyle; // 0=none, 1=red, 2=cyan, 3=alpha
${COMMON_GLSL}

void main() {
  vec2 uv = vUv;
  if (uFlipY == 1) uv.y = 1.0 - uv.y;
  vec2 sampleUv = uv;

  if (uMode == 1) {
    sampleUv = vec2(uv.y, 1.0 - uv.x);
  } else if (uMode == 2) {
    sampleUv = vec2(1.0 - uv.x, 1.0 - uv.y);
  } else if (uMode == 3) {
    sampleUv = vec2(1.0 - uv.y, uv.x);
  } else if (uMode == 4) {
    if (uCrop.x > 0.5) sampleUv.x = 1.0 - sampleUv.x;
    if (uCrop.y > 0.5) sampleUv.y = 1.0 - sampleUv.y;
  } else if (uMode == 5) {
    vec2 dstPx = uv * uDstSize;
    vec2 c = uSrcSize * 0.5;
    vec2 u = vec2(uCrop.x, uCrop.y) + dstPx - c;
    float cosT = uCrop.z;
    float sinT = uCrop.w;
    vec2 srcPx = vec2(c.x + cosT * u.x + sinT * u.y, c.y - sinT * u.x + cosT * u.y);
    sampleUv = srcPx / uSrcSize;
  }

  vec3 color = texture(uTex, clamp(sampleUv, vec2(0.0), vec2(1.0))).rgb;
  if (uInputSrgb == 1) color = srgbToLinear(color);
  if (uOutputSrgb == 1) color = linearToSrgb(color);

  if (uOverlayStyle > 0) {
    float w = clamp(texture(uOverlayTex, clamp(uv, vec2(0.0), vec2(1.0))).r, 0.0, 1.0);
    if (uOverlayStyle == 3) {
      color = vec3(w);
    } else if (w > 0.0) {
      vec3 tint = uOverlayStyle == 1 ? vec3(0.95, 0.15, 0.15) : vec3(0.10, 0.85, 0.95);
      color = mix(color, tint, w * 0.55);
    }
  }

  outColor = vec4(color, 1.0);
}
`;

// Separable Gaussian luminance sharpen (pass 0 = horizontal blur into .a, pass 1 = vertical + unsharp).
const SHARPEN_FRAG_SRC = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uTex;
uniform int uInputSrgb;
uniform int uOutputSrgb;
uniform int uPass;
uniform vec2 uTexel;
uniform int uHalf;
uniform float uWeights[49];
uniform float uStrength;
${COMMON_GLSL}

void main() {
  vec4 center = texture(uTex, vUv);
  vec3 c = uInputSrgb == 1 ? srgbToLinear(center.rgb) : center.rgb;
  if (uPass == 0) {
    float acc = luma(c) * uWeights[0];
    for (int k = 1; k <= 48; k++) {
      if (k > uHalf) break;
      vec2 off = vec2(float(k) * uTexel.x, 0.0);
      vec3 l = texture(uTex, clamp(vUv - off, vec2(0.0), vec2(1.0))).rgb;
      vec3 r = texture(uTex, clamp(vUv + off, vec2(0.0), vec2(1.0))).rgb;
      if (uInputSrgb == 1) { l = srgbToLinear(l); r = srgbToLinear(r); }
      acc += (luma(l) + luma(r)) * uWeights[k];
    }
    outColor = vec4(c, acc);
  } else {
    float blurred = center.a * uWeights[0];
    for (int k = 1; k <= 48; k++) {
      if (k > uHalf) break;
      vec2 off = vec2(0.0, float(k) * uTexel.y);
      float u = texture(uTex, clamp(vUv - off, vec2(0.0), vec2(1.0))).a;
      float d = texture(uTex, clamp(vUv + off, vec2(0.0), vec2(1.0))).a;
      blurred += (u + d) * uWeights[k];
    }
    float delta = (luma(c) - blurred) * uStrength;
    vec3 res = max(c + vec3(delta), vec3(0.0));
    if (uOutputSrgb == 1) res = linearToSrgb(res);
    outColor = vec4(res, 1.0);
  }
}
`;

// Multi-pass analytical SDF mask accumulation shader (R16F/R8 FBO, <= 64 points per draw call, A67, A82).
const MASK_SHAPE_FRAG_SRC = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uPrevMask;
uniform sampler2D uShapeTex;
uniform sampler2D uOrigTex;
uniform int uOrigSrgb;
uniform vec4 uAutoMask; // (strengthT, refL, refA, refB)
uniform float uAutoMaskInv2TolSq;
uniform vec2 uAspectScale;
uniform int uShapeKind; // 1=polygon, 2=brush, 3=radial, 4=linear, 5=shapeTex
uniform int uCombineMode; // 0=add, 1=subtract, 2=intersect, 3=maxRaw
uniform float uStrength;
uniform int uPointCount;
uniform vec2 uPoints[${MAX_MASK_POINTS_PER_PASS}];
uniform vec4 uP0;
uniform vec4 uP1;
${COMMON_GLSL}

float evalPolygon(vec2 p, float feather) {
  float dSq = 1e20;
  bool inside = false;
  vec2 qj = uPoints[uPointCount - 1];
  for (int i = 0; i < ${MAX_MASK_POINTS_PER_PASS}; i++) {
    if (i >= uPointCount) break;
    vec2 qi = uPoints[i];
    vec2 e = qi - qj;
    vec2 w = p - qj;
    float denom = dot(e, e);
    float t = denom > 1e-12 ? clamp(dot(w, e) / denom, 0.0, 1.0) : 0.0;
    vec2 b = w - e * t;
    dSq = min(dSq, dot(b, b));
    bvec3 c = bvec3(p.y >= qj.y, p.y < qi.y, e.x * w.y > e.y * w.x);
    if (all(c) || all(not(c))) inside = !inside;
    qj = qi;
  }
  float d = inside ? -sqrt(dSq) : sqrt(dSq);
  if (feather <= 1e-6) return d <= 0.0 ? 1.0 : 0.0;
  return 1.0 - smoothstep(-feather, feather, d);
}

float evalBrush(vec2 p, float radius, float rIn) {
  float dSq = 1e20;
  if (uPointCount == 1) {
    vec2 diff = p - uPoints[0];
    dSq = dot(diff, diff);
  } else {
    for (int i = 0; i < ${MAX_MASK_POINTS_PER_PASS - 1}; i++) {
      if (i >= uPointCount - 1) break;
      vec2 a = uPoints[i];
      vec2 b = uPoints[i + 1];
      vec2 e = b - a;
      vec2 w = p - a;
      float denom = dot(e, e);
      float t = denom > 1e-12 ? clamp(dot(w, e) / denom, 0.0, 1.0) : 0.0;
      vec2 diff = w - e * t;
      dSq = min(dSq, dot(diff, diff));
    }
  }
  float d = sqrt(dSq);
  if ((radius - rIn) <= 1e-6) return d <= radius ? 1.0 : 0.0;
  return 1.0 - smoothstep(rIn, radius, d);
}

void main() {
  float prev = texture(uPrevMask, vUv).r;
  vec2 p = vUv * uAspectScale;
  float s = 0.0;

  if (uShapeKind == 1) {
    s = evalPolygon(p, uP0.x);
  } else if (uShapeKind == 2) {
    s = evalBrush(p, uP0.x, uP0.y);
  } else if (uShapeKind == 3) {
    vec2 d = p - uP0.xy;
    float vx = uP1.x * d.x + uP1.y * d.y;
    float vy = -uP1.y * d.x + uP1.x * d.y;
    float e = length(vec2(vx * uP0.z, vy * uP0.w));
    float feather = uP1.z;
    s = feather <= 1e-6 ? (e <= 1.0 ? 1.0 : 0.0) : (1.0 - smoothstep(1.0 - feather, 1.0, e));
  } else if (uShapeKind == 4) {
    vec2 a = uP0.xy;
    vec2 ab = uP0.zw;
    float t = dot(p - a, ab) * uP1.x;
    s = 1.0 - smoothstep(0.0, 1.0, t);
  } else if (uShapeKind == 5) {
    s = texture(uShapeTex, vUv).r;
  }

  if ((uShapeKind == 2 || uShapeKind == 5) && uCombineMode != 3 && uAutoMask.x > 0.0 && s > 0.0) {
    vec3 origC = texture(uOrigTex, vUv).rgb;
    if (uOrigSrgb == 1) origC = srgbToLinear(origC);
    vec3 origLab = linearRgbToOklab(origC);
    vec3 diffLab = origLab - uAutoMask.yzw;
    float edgeW = exp(-dot(diffLab, diffLab) * uAutoMaskInv2TolSq);
    s *= mix(1.0, edgeW, uAutoMask.x);
  }

  float m = prev;
  if (uCombineMode == 3) {
    m = max(prev, s);
  } else {
    float v = clamp(s * uStrength, 0.0, 1.0);
    if (uCombineMode == 0) {
      m = max(prev, v);
    } else if (uCombineMode == 1) {
      m = prev * (1.0 - v);
    } else if (uCombineMode == 2) {
      m = prev * v;
    }
  }
  outColor = vec4(m, 0.0, 0.0, 1.0);
}
`;

// Evaluates OklabRange on original pixel, computes effective mask weight w_eff, and blends inner result (or writes w_eff for overlay).
const MASK_COMPOSITE_FRAG_SRC = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uOrigTex;
uniform sampler2D uInnerTex;
uniform sampler2D uMaskTex;
uniform int uOrigSrgb;
uniform int uInnerSrgb;
uniform int uOutputSrgb;
uniform int uHasGeoMask;
uniform int uInvertMask;
uniform float uOpacity;
uniform int uHasRange;
uniform vec4 uRangeL;
uniform vec4 uRangeA;
uniform vec4 uRangeB;
uniform vec3 uRangeFeather;
uniform int uOutputMaskOnly;
${COMMON_GLSL}

void main() {
  vec3 cIn = texture(uOrigTex, vUv).rgb;
  if (uOrigSrgb == 1) cIn = srgbToLinear(cIn);

  float m = uHasGeoMask == 1 ? texture(uMaskTex, vUv).r : 1.0;
  if (uInvertMask == 1) m = 1.0 - m;

  float wRange = 1.0;
  if (uHasRange == 1 && m > 0.0) {
    vec3 lab = linearRgbToOklab(cIn);
    wRange *= evalRangeBand(lab.x, uRangeL, uRangeFeather.x);
    wRange *= evalRangeBand(lab.y, uRangeA, uRangeFeather.y);
    wRange *= evalRangeBand(lab.z, uRangeB, uRangeFeather.z);
  }

  float wEff = clamp(m * wRange * uOpacity, 0.0, 1.0);
  if (uOutputMaskOnly == 1) {
    outColor = vec4(wEff, 0.0, 0.0, 1.0);
    return;
  }

  vec3 cInner = texture(uInnerTex, vUv).rgb;
  if (uInnerSrgb == 1) cInner = srgbToLinear(cInner);
  vec3 res = mix(cIn, cInner, wEff);
  if (uOutputSrgb == 1) res = linearToSrgb(res);
  outColor = vec4(res, 1.0);
}
`;

// Illumination-matched patch healing & cloning shader (Design 010 §4.1, A72).
const SPOT_HEAL_FRAG_SRC = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uTex;
uniform vec2 uSize;
uniform vec2 uAspectScale;
uniform int uInputSrgb;
uniform int uOutputSrgb;
uniform int uSpotCount;
uniform vec4 uSpotCoords[${MAX_SPOTS_PER_PASS}];
uniform vec4 uSpotParams[${MAX_SPOTS_PER_PASS}];
${COMMON_GLSL}

vec3 sampleLinear(sampler2D tex, vec2 uv, vec2 size, int isSrgb) {
  vec2 clamped = clamp(uv, vec2(0.0), vec2(1.0));
  if (isSrgb == 0) {
    return max(texture(tex, clamped).rgb, vec3(0.0));
  }
  vec2 coord = clamped * size - vec2(0.5);
  vec2 base = floor(coord);
  vec2 f = coord - base;
  ivec2 p0 = ivec2(base);
  ivec2 maxP = ivec2(size) - ivec2(1);
  vec3 c00 = srgbToLinear(texelFetch(tex, clamp(p0, ivec2(0), maxP), 0).rgb);
  vec3 c10 = srgbToLinear(texelFetch(tex, clamp(p0 + ivec2(1, 0), ivec2(0), maxP), 0).rgb);
  vec3 c01 = srgbToLinear(texelFetch(tex, clamp(p0 + ivec2(0, 1), ivec2(0), maxP), 0).rgb);
  vec3 c11 = srgbToLinear(texelFetch(tex, clamp(p0 + ivec2(1, 1), ivec2(0), maxP), 0).rgb);
  return max(mix(mix(c00, c10, f.x), mix(c01, c11, f.x), f.y), vec3(0.0));
}

void main() {
  vec3 c = sampleLinear(uTex, vUv, uSize, uInputSrgb);
  vec2 p = vUv * uAspectScale;
  vec2 invScale = vec2(1.0) / uAspectScale;

  for (int i = 0; i < ${MAX_SPOTS_PER_PASS}; i++) {
    if (i >= uSpotCount) break;
    vec4 sc = uSpotCoords[i];
    vec4 sp = uSpotParams[i];
    vec2 dp = p - sc.xy;
    float r = sp.x;
    float dist = length(dp);
    if (dist >= r) continue;

    vec3 srcRgb = sampleLinear(uTex, (sc.zw + dp) * invScale, uSize, uInputSrgb);
    vec3 patchRgb = srcRgb;
    if (sp.w < 0.5) {
      float ringR = ${glslFloat(SPOT_RING_RADIUS_SCALE)} * r;
      vec3 c0 = vec3(0.0);
      vec3 cx = vec3(0.0);
      vec3 cy = vec3(0.0);
      for (int k = 0; k < ${SPOT_RING_SAMPLES}; k++) {
        float theta = float(k) * ${glslFloat((Math.PI * 2) / SPOT_RING_SAMPLES)};
        float ct = cos(theta);
        float st = sin(theta);
        vec2 off = vec2(ringR * ct, ringR * st);
        vec3 tLab = linearRgbToOklab(sampleLinear(uTex, (sc.xy + off) * invScale, uSize, uInputSrgb));
        vec3 sLab = linearRgbToOklab(sampleLinear(uTex, (sc.zw + off) * invScale, uSize, uInputSrgb));
        vec3 d = tLab - sLab;
        c0 += d;
        cx += d * ct;
        cy += d * st;
      }
      c0 *= ${glslFloat(1 / SPOT_RING_SAMPLES)};
      float gradScale = 2.0 / (${glslFloat(SPOT_RING_SAMPLES)} * ringR);
      cx *= gradScale;
      cy *= gradScale;
      vec3 sLabP = linearRgbToOklab(srcRgb);
      vec3 outLab = sLabP + c0 + cx * dp.x + cy * dp.y;
      outLab.x = max(outLab.x, 0.0);
      patchRgb = oklabToLinearRgb(outLab);
    }

    float f = sp.y;
    float falloff = f <= 1e-6 ? 1.0 : (1.0 - smoothstep(r * (1.0 - f), r, dist));
    float wEff = clamp(falloff * sp.z, 0.0, 1.0);
    c = mix(c, patchRgb, wEff);
  }

  c = max(c, vec3(0.0));
  if (uOutputSrgb == 1) c = linearToSrgb(c);
  outColor = vec4(c, 1.0);
}
`;

// Separable 2-band cross-bilateral filter in Oklab (`skinSmooth` & `wrinkleReduce`, A73, A74, A76).
// uMode == 0: horizontal pass packing (L_coarse, a_coarse, b_coarse, L_fine).
// uMode == 1: vertical pass + skinSmooth recombination.
// uMode == 2: vertical pass + wrinkleReduce valley lifting recombination.
const BILATERAL_FRAG_SRC = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uGuideTex;
uniform sampler2D uHorizTex;
uniform int uInputSrgb;
uniform int uOutputSrgb;
uniform int uEncodeOklab;
uniform int uMode;
uniform vec2 uTexel;
uniform ivec2 uHalf;
uniform vec3 uSigmas; // (inv2SigmaC2, inv2SigmaF2, inv2SigmaR2)
uniform vec4 uParams; // skinSmooth: (smoothT, texT, shineT, chromaT); wrinkleReduce: (strengthT, depthT, texT, colorT)
${COMMON_GLSL}

vec3 sampleGuideLab(vec2 uv) {
  vec3 c = texture(uGuideTex, clamp(uv, vec2(0.0), vec2(1.0))).rgb;
  if (uInputSrgb == 1) c = srgbToLinear(c);
  return linearRgbToOklab(c);
}

vec4 sampleHoriz(vec2 uv) {
  vec4 raw = texture(uHorizTex, clamp(uv, vec2(0.0), vec2(1.0)));
  if (uEncodeOklab == 1) {
    return vec4(raw.r * 2.0, raw.g - 0.5, raw.b - 0.5, raw.a * 2.0);
  }
  return raw;
}

void main() {
  vec3 g0 = sampleGuideLab(vUv);

  if (uMode == 0) {
    vec3 sc = g0;
    float wsumC = 1.0;
    float sfL = g0.x;
    float wsumF = 1.0;
    for (int k = 1; k <= ${MAX_BILATERAL_HALF}; k++) {
      if (k > uHalf.x) break;
      float kf = float(k);
      float k2 = kf * kf;
      vec2 off = vec2(kf * uTexel.x, 0.0);
      vec3 gl = sampleGuideLab(vUv - off);
      vec3 gr = sampleGuideLab(vUv + off);
      vec3 dl = gl - g0;
      vec3 dr = gr - g0;
      float wrL = exp(-dot(dl, dl) * uSigmas.z);
      float wrR = exp(-dot(dr, dr) * uSigmas.z);
      float wskC = exp(-k2 * uSigmas.x);
      float wlC = wskC * wrL;
      float wrC = wskC * wrR;
      sc += gl * wlC + gr * wrC;
      wsumC += wlC + wrC;
      if (k <= uHalf.y) {
        float wskF = exp(-k2 * uSigmas.y);
        float wlF = wskF * wrL;
        float wrF = wskF * wrR;
        sfL += gl.x * wlF + gr.x * wrF;
        wsumF += wlF + wrF;
      }
    }
    vec3 cOut = sc / wsumC;
    float fOut = sfL / wsumF;
    if (uEncodeOklab == 1) {
      outColor = vec4(
        clamp(cOut.x * 0.5, 0.0, 1.0),
        clamp(cOut.y + 0.5, 0.0, 1.0),
        clamp(cOut.z + 0.5, 0.0, 1.0),
        clamp(fOut * 0.5, 0.0, 1.0)
      );
    } else {
      outColor = vec4(cOut, fOut);
    }
    return;
  }

  vec4 h0 = sampleHoriz(vUv);
  vec3 sc = h0.rgb;
  float wsumC = 1.0;
  float sfL = h0.a;
  float wsumF = 1.0;
  for (int k = 1; k <= ${MAX_BILATERAL_HALF}; k++) {
    if (k > uHalf.x) break;
    float kf = float(k);
    float k2 = kf * kf;
    vec2 off = vec2(0.0, kf * uTexel.y);
    vec3 gu = sampleGuideLab(vUv - off);
    vec3 gd = sampleGuideLab(vUv + off);
    vec4 hu = sampleHoriz(vUv - off);
    vec4 hd = sampleHoriz(vUv + off);
    vec3 du = gu - g0;
    vec3 dd = gd - g0;
    float wrU = exp(-dot(du, du) * uSigmas.z);
    float wrD = exp(-dot(dd, dd) * uSigmas.z);
    float wskC = exp(-k2 * uSigmas.x);
    float wuC = wskC * wrU;
    float wdC = wskC * wrD;
    sc += hu.rgb * wuC + hd.rgb * wdC;
    wsumC += wuC + wdC;
    if (k <= uHalf.y) {
      float wskF = exp(-k2 * uSigmas.y);
      float wuF = wskF * wrU;
      float wdF = wskF * wrD;
      sfL += hu.a * wuF + hd.a * wdF;
      wsumF += wuF + wdF;
    }
  }
  vec3 coarse = sc / wsumC;
  float fineL = sfL / wsumF;

  vec3 res;
  if (uMode == 1) {
    float hL = g0.x - fineL;
    float lSmooth = coarse.x + uParams.y * hL;
    float l1 = mix(g0.x, lSmooth, uParams.x);
    float wShine = smoothstep(${glslFloat(SKIN_SHINE_LO)}, ${glslFloat(SKIN_SHINE_HI)}, g0.x) * uParams.z;
    float lOut = max(mix(l1, min(l1, coarse.x), wShine), 0.0);
    vec2 abOut = mix(g0.yz, coarse.yz, uParams.w);
    res = oklabToLinearRgb(vec3(lOut, abOut.x, abOut.y));
  } else {
    float v = max(coarse.x - fineL, 0.0);
    if (v <= 0.0) {
      res = oklabToLinearRgb(g0);
    } else {
      float tHi = mix(${glslFloat(WRINKLE_DEPTH_LO)}, ${glslFloat(WRINKLE_DEPTH_HI)}, uParams.y);
      float wStruct = 1.0 - smoothstep(0.5 * tHi, tHi, v);
      float lLift = v * wStruct * uParams.x * ${glslFloat(WRINKLE_LIFT_MAX)};
      float wValley = clamp(v / ${glslFloat(WRINKLE_VALLEY_SCALE)}, 0.0, 1.0) * wStruct;
      float hL = g0.x - fineL;
      float texDamp = (1.0 - uParams.z) * wValley * uParams.x;
      float lOut = max(g0.x + lLift - texDamp * hL, 0.0);
      float wC = wValley * uParams.w;
      vec2 abOut = mix(g0.yz, coarse.yz, wC);
      res = oklabToLinearRgb(vec3(lOut, abOut.x, abOut.y));
    }
  }
  if (uOutputSrgb == 1) res = linearToSrgb(res);
  outColor = vec4(max(res, vec3(0.0)), 1.0);
}
`;

// Compactly-supported diffeomorphic C² landmark warp shader (`faceContour`, A75, A76).
const CONTOUR_FRAG_SRC = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uTex;
uniform vec2 uSize;
uniform vec2 uAspectScale;
uniform int uInputSrgb;
uniform int uOutputSrgb;
uniform int uKernelCount;
uniform vec4 uKernelsA[${MAX_CONTOUR_KERNELS_PER_FACE}]; // (cx, cy, invR, isScale)
uniform vec4 uKernelsB[${MAX_CONTOUR_KERNELS_PER_FACE}]; // (dx, dy, k, 0)
${COMMON_GLSL}

vec3 sampleLinear(sampler2D tex, vec2 uv, vec2 size, int isSrgb) {
  vec2 clamped = clamp(uv, vec2(0.0), vec2(1.0));
  if (isSrgb == 0) {
    return max(texture(tex, clamped).rgb, vec3(0.0));
  }
  vec2 coord = clamped * size - vec2(0.5);
  vec2 base = floor(coord);
  vec2 f = coord - base;
  ivec2 p0 = ivec2(base);
  ivec2 maxP = ivec2(size) - ivec2(1);
  vec3 c00 = srgbToLinear(texelFetch(tex, clamp(p0, ivec2(0), maxP), 0).rgb);
  vec3 c10 = srgbToLinear(texelFetch(tex, clamp(p0 + ivec2(1, 0), ivec2(0), maxP), 0).rgb);
  vec3 c01 = srgbToLinear(texelFetch(tex, clamp(p0 + ivec2(0, 1), ivec2(0), maxP), 0).rgb);
  vec3 c11 = srgbToLinear(texelFetch(tex, clamp(p0 + ivec2(1, 1), ivec2(0), maxP), 0).rgb);
  return max(mix(mix(c00, c10, f.x), mix(c01, c11, f.x), f.y), vec3(0.0));
}

void main() {
  vec2 p = vUv * uAspectScale;
  vec2 off = vec2(0.0);
  bool touched = false;
  for (int i = 0; i < ${MAX_CONTOUR_KERNELS_PER_FACE}; i++) {
    if (i >= uKernelCount) break;
    vec4 ka = uKernelsA[i];
    vec4 kb = uKernelsB[i];
    vec2 v = p - ka.xy;
    float q2 = dot(v, v) * (ka.z * ka.z);
    if (q2 >= 1.0) continue;
    float u = 1.0 - q2;
    float w = u * u * u;
    touched = true;
    if (ka.w > 0.5) {
      off += (kb.z * w) * v;
    } else {
      off += w * kb.xy;
    }
  }
  vec2 sampleUv = touched ? ((p - off) / uAspectScale) : vUv;
  vec3 c = sampleLinear(uTex, sampleUv, uSize, uInputSrgb);
  if (uOutputSrgb == 1) c = linearToSrgb(c);
  outColor = vec4(max(c, vec3(0.0)), 1.0);
}
`;

// Strip/polyline patch healing & cloning shader (Design 011 §4.2, A80, <= 16 segments per pass).
const LINE_HEAL_FRAG_SRC = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uTex;
uniform sampler2D uMaskTex;
uniform vec2 uSize;
uniform vec2 uAspectScale;
uniform int uInputSrgb;
uniform int uOutputSrgb;
uniform int uPassMode; // 0=chunk falloff max into R FBO, 1=blend using uMaskTex, 2=single-pass <=16 segments
uniform int uPointCount;
uniform vec2 uPoints[${MAX_LINE_HEAL_POINTS_PER_PASS}];
uniform vec2 uFlankPts[${LINE_FLANK_SAMPLES}];
uniform vec2 uRefCenter;
uniform vec3 uInvMat;
uniform vec2 uOffset; // aspect-space offset
uniform vec4 uParams; // (width, feather, opacityScale, isClone)
${COMMON_GLSL}

vec3 sampleLinearLine(sampler2D tex, vec2 uv, vec2 size, int isSrgb) {
  vec2 clamped = clamp(uv, vec2(0.0), vec2(1.0));
  if (isSrgb == 0) {
    return max(texture(tex, clamped).rgb, vec3(0.0));
  }
  vec2 coord = clamped * size - vec2(0.5);
  vec2 base = floor(coord);
  vec2 f = coord - base;
  ivec2 p0 = ivec2(base);
  ivec2 maxP = ivec2(size) - ivec2(1);
  vec3 c00 = srgbToLinear(texelFetch(tex, clamp(p0, ivec2(0), maxP), 0).rgb);
  vec3 c10 = srgbToLinear(texelFetch(tex, clamp(p0 + ivec2(1, 0), ivec2(0), maxP), 0).rgb);
  vec3 c01 = srgbToLinear(texelFetch(tex, clamp(p0 + ivec2(0, 1), ivec2(0), maxP), 0).rgb);
  vec3 c11 = srgbToLinear(texelFetch(tex, clamp(p0 + ivec2(1, 1), ivec2(0), maxP), 0).rgb);
  return max(mix(mix(c00, c10, f.x), mix(c01, c11, f.x), f.y), vec3(0.0));
}

float evalPolylineFalloff(vec2 p, float width, float feather) {
  float dSq = 1e20;
  for (int i = 0; i < ${MAX_LINE_HEAL_SEGMENTS_PER_PASS}; i++) {
    if (i >= uPointCount - 1) break;
    vec2 a = uPoints[i];
    vec2 b = uPoints[i + 1];
    vec2 e = b - a;
    vec2 w = p - a;
    float denom = dot(e, e);
    float t = denom > 1e-12 ? clamp(dot(w, e) / denom, 0.0, 1.0) : 0.0;
    vec2 diff = w - e * t;
    dSq = min(dSq, dot(diff, diff));
  }
  float d = sqrt(dSq);
  if (d >= width) return 0.0;
  if (feather <= 1e-6) return 1.0;
  return 1.0 - smoothstep(width * (1.0 - feather), width, d);
}

void main() {
  vec2 p = vUv * uAspectScale;
  if (uPassMode == 0) {
    float prev = texture(uMaskTex, vUv).r;
    float f = evalPolylineFalloff(p, uParams.x, uParams.y);
    outColor = vec4(max(prev, f), 0.0, 0.0, 1.0);
    return;
  }

  vec3 c = sampleLinearLine(uTex, vUv, uSize, uInputSrgb);
  float falloff = uPassMode == 1
    ? texture(uMaskTex, vUv).r
    : evalPolylineFalloff(p, uParams.x, uParams.y);

  float wEff = clamp(falloff * uParams.z, 0.0, 1.0);
  if (wEff > 0.0) {
    vec2 invScale = vec2(1.0) / uAspectScale;
    vec3 srcRgb = sampleLinearLine(uTex, (p + uOffset) * invScale, uSize, uInputSrgb);
    vec3 patchRgb = srcRgb;
    if (uParams.w < 0.5) {
      vec3 sumD = vec3(0.0);
      vec3 rhsX = vec3(0.0);
      vec3 rhsY = vec3(0.0);
      for (int k = 0; k < ${LINE_FLANK_SAMPLES}; k++) {
        vec2 fp = uFlankPts[k];
        vec3 tLab = linearRgbToOklab(sampleLinearLine(uTex, fp * invScale, uSize, uInputSrgb));
        vec3 sLab = linearRgbToOklab(sampleLinearLine(uTex, (fp + uOffset) * invScale, uSize, uInputSrgb));
        vec3 d = tLab - sLab;
        vec2 r = fp - uRefCenter;
        sumD += d;
        rhsX += d * r.x;
        rhsY += d * r.y;
      }
      vec3 c0 = sumD * ${glslFloat(1 / LINE_FLANK_SAMPLES)};
      vec3 cx = uInvMat.x * rhsX + uInvMat.y * rhsY;
      vec3 cy = uInvMat.y * rhsX + uInvMat.z * rhsY;
      vec3 sLabP = linearRgbToOklab(srcRgb);
      vec2 rp = p - uRefCenter;
      vec3 outLab = sLabP + c0 + cx * rp.x + cy * rp.y;
      outLab.x = max(outLab.x, 0.0);
      patchRgb = oklabToLinearRgb(outLab);
    }
    c = mix(c, patchRgb, wEff);
  }

  c = max(c, vec3(0.0));
  if (uOutputSrgb == 1) c = linearToSrgb(c);
  outColor = vec4(c, 1.0);
}
`;

const BOKEH_FRAG_SRC = `#version 300 es
precision highp float;
in vec2 vUv;
uniform sampler2D uSrcTex;
uniform sampler2D uHorizTex;
uniform sampler2D uMatteTex;
uniform int uInputSrgb;
uniform int uOutputSrgb;
uniform int uMode; // 0 = horiz blur, 1 = vert blur + composite, 2 = fast exposure/sat only
uniform vec2 uTexel;
uniform int uHalf;
uniform float uInv2SigmaSq;
uniform float uInvNormW;
uniform vec4 uParams; // [blurT, expMult, satFactor, edgeFeather]
out vec4 outColor;
${COMMON_GLSL}
vec3 readLin(sampler2D t, vec2 uv, int isSrgb) {
  vec3 c = texture(t, clamp(uv, vec2(0.0), vec2(1.0))).rgb;
  return isSrgb == 1 ? srgbToLinear(c) : c;
}
float bgWeight(vec2 uv, float feather) {
  float raw = texture(uMatteTex, clamp(uv, vec2(0.0), vec2(1.0))).r;
  float halfW = ${glslFloat(0.02)} + ${glslFloat(0.48)} * clamp(feather, 0.0, 1.0);
  float alpha = smoothstep(0.5 - halfW, 0.5 + halfW, clamp(raw, 0.0, 1.0));
  return 1.0 - alpha;
}
vec3 gradeBg(vec3 c, float expMult, float satFactor) {
  vec3 e = c * expMult;
  float y = ${glslFloat(LUMA_R)} * e.r + ${glslFloat(LUMA_G)} * e.g + ${glslFloat(LUMA_B)} * e.b;
  return max(vec3(y) + (e - vec3(y)) * satFactor, vec3(0.0));
}
void main() {
  vec3 src = readLin(uSrcTex, vUv, uInputSrgb);
  float wb0 = bgWeight(vUv, uParams.w);

  if (uMode == 0) {
    vec3 sumC = src * wb0;
    float sumW = wb0;
    for (int k = 1; k <= ${MAX_BOKEH_HALF}; k++) {
      if (k > uHalf) break;
      float fk = float(k);
      float wk = exp(-(fk * fk) * uInv2SigmaSq);
      vec2 du = vec2(fk * uTexel.x, 0.0);
      vec2 ul = clamp(vUv - du, vec2(0.5) * uTexel, vec2(1.0) - vec2(0.5) * uTexel);
      vec2 ur = clamp(vUv + du, vec2(0.5) * uTexel, vec2(1.0) - vec2(0.5) * uTexel);
      float wl = wk * bgWeight(ul, uParams.w);
      float wr = wk * bgWeight(ur, uParams.w);
      sumC += readLin(uSrcTex, ul, uInputSrgb) * wl + readLin(uSrcTex, ur, uInputSrgb) * wr;
      sumW += wl + wr;
    }
    if (sumW > ${glslFloat(1e-5)}) {
      outColor = vec4(sumC / sumW, clamp(sumW * uInvNormW, 0.0, 1.0));
    } else {
      outColor = vec4(src, 0.0);
    }
    return;
  }

  vec3 res = src;
  if (wb0 > ${glslFloat(1e-6)}) {
    vec3 baseBg = src;
    if (uMode == 1) {
      vec4 h0 = texture(uHorizTex, vUv);
      vec3 sumC = h0.rgb * h0.a;
      float sumW = h0.a;
      for (int k = 1; k <= ${MAX_BOKEH_HALF}; k++) {
        if (k > uHalf) break;
        float fk = float(k);
        float wk = exp(-(fk * fk) * uInv2SigmaSq);
        vec2 dv = vec2(0.0, fk * uTexel.y);
        vec2 uu = clamp(vUv - dv, vec2(0.5) * uTexel, vec2(1.0) - vec2(0.5) * uTexel);
        vec2 ud = clamp(vUv + dv, vec2(0.5) * uTexel, vec2(1.0) - vec2(0.5) * uTexel);
        vec4 hu = texture(uHorizTex, uu);
        vec4 hd = texture(uHorizTex, ud);
        float wu = wk * hu.a;
        float wd = wk * hd.a;
        sumC += hu.rgb * wu + hd.rgb * wd;
        sumW += wu + wd;
      }
      vec3 blurred = sumW > ${glslFloat(1e-5)} ? (sumC / sumW) : src;
      baseBg = mix(src, blurred, uParams.x);
    }
    vec3 graded = gradeBg(baseBg, uParams.y, uParams.z);
    res = mix(src, graded, wb0);
  }
  res = max(res, vec3(0.0));
  if (uOutputSrgb == 1) res = linearToSrgb(res);
  outColor = vec4(res, 1.0);
}
`;

/** Exported for unit-test static validation of GLSL ES 3.00 syntax. */
export const GLSL_SHADERS = {
  vert: VERT_SRC,
  point: POINT_FRAG_SRC,
  geom: GEOM_FRAG_SRC,
  sharpen: SHARPEN_FRAG_SRC,
  maskShape: MASK_SHAPE_FRAG_SRC,
  maskComposite: MASK_COMPOSITE_FRAG_SRC,
  spotHeal: SPOT_HEAL_FRAG_SRC,
  lineHeal: LINE_HEAL_FRAG_SRC,
  bilateral: BILATERAL_FRAG_SRC,
  contour: CONTOUR_FRAG_SRC,
  bokeh: BOKEH_FRAG_SRC,
} as const;

interface FboSlot {
  fbo: WebGLFramebuffer;
  tex: WebGLTexture;
  width: number;
  height: number;
}

interface CachedMaskEntry {
  key: string;
  slot: FboSlot;
}

function numParam(p: Record<string, unknown>, key: string, fallback = 0): number {
  const v = p[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

/**
 * WebGL2 live photo renderer. Call `setSource(img)` once per photo, then `render(ops, overlay?)`
 * on every slider/curve/mask change. Always call `dispose()` on destroy.
 */
export class GlEditPipeline {
  private readonly gl: WebGL2RenderingContext;
  private floatTargets: boolean;
  private floatMaskTargets: boolean;
  private readonly pointProg: WebGLProgram;
  private readonly geomProg: WebGLProgram;
  private readonly sharpenProg: WebGLProgram;
  private readonly maskShapeProg: WebGLProgram;
  private readonly maskCompositeProg: WebGLProgram;
  private readonly spotHealProg: WebGLProgram;
  private readonly lineHealProg: WebGLProgram;
  private readonly bilateralProg: WebGLProgram;
  private readonly contourProg: WebGLProgram;
  private readonly bokehProg: WebGLProgram;
  private readonly vao: WebGLVertexArrayObject;
  private readonly curveTex: WebGLTexture;
  private readonly dummyMaskTex: WebGLTexture;
  private readonly bokehMatteTex: WebGLTexture;
  private bokehMatteKey = '';
  private srcTex: WebGLTexture | null = null;
  private srcWidth = 0;
  private srcHeight = 0;
  /** 4 color FBO slots allow masked 2-pass cross-bilateral filters without aliasing (`A76`). */
  private slots: [FboSlot | null, FboSlot | null, FboSlot | null, FboSlot | null] = [
    null,
    null,
    null,
    null,
  ];
  /** Mask FBO work slots: [0..1] main accumulation ping-pong, [2..3] >64-pt brush scratch, [4..5] overlay ping-pong. */
  private maskSlots: (FboSlot | null)[] = [null, null, null, null, null, null];
  private readonly maskCache = new Map<string, CachedMaskEntry>();
  private readonly pointBuf = new Float32Array(MAX_MASK_POINTS_PER_PASS * 2);
  private readonly spotCoordsBuf = new Float32Array(MAX_SPOTS_PER_PASS * 4);
  private readonly spotParamsBuf = new Float32Array(MAX_SPOTS_PER_PASS * 4);
  private readonly linePtsBuf = new Float32Array(MAX_LINE_HEAL_POINTS_PER_PASS * 2);
  private readonly contourABuf = new Float32Array(MAX_CONTOUR_KERNELS_PER_FACE * 4);
  private readonly contourBBuf = new Float32Array(MAX_CONTOUR_KERNELS_PER_FACE * 4);
  private lost = false;
  private readonly onLost: (e: Event) => void;

  private constructor(
    readonly canvas: HTMLCanvasElement,
    gl: WebGL2RenderingContext,
    onContextLost?: () => void,
  ) {
    this.gl = gl;
    this.floatTargets = gl.getExtension('EXT_color_buffer_float') !== null;
    this.floatMaskTargets = this.floatTargets;
    if (this.floatTargets) {
      gl.getExtension('OES_texture_float_linear');
    }
    this.pointProg = compileProgram(gl, VERT_SRC, POINT_FRAG_SRC);
    this.geomProg = compileProgram(gl, VERT_SRC, GEOM_FRAG_SRC);
    this.sharpenProg = compileProgram(gl, VERT_SRC, SHARPEN_FRAG_SRC);
    this.maskShapeProg = compileProgram(gl, VERT_SRC, MASK_SHAPE_FRAG_SRC);
    this.maskCompositeProg = compileProgram(gl, VERT_SRC, MASK_COMPOSITE_FRAG_SRC);
    this.spotHealProg = compileProgram(gl, VERT_SRC, SPOT_HEAL_FRAG_SRC);
    this.lineHealProg = compileProgram(gl, VERT_SRC, LINE_HEAL_FRAG_SRC);
    this.bilateralProg = compileProgram(gl, VERT_SRC, BILATERAL_FRAG_SRC);
    this.contourProg = compileProgram(gl, VERT_SRC, CONTOUR_FRAG_SRC);
    this.bokehProg = compileProgram(gl, VERT_SRC, BOKEH_FRAG_SRC);
    const vao = gl.createVertexArray();
    if (!vao) throw new Error('WebGL2 VAO creation failed');
    this.vao = vao;
    this.curveTex = create1x1Tex(gl, gl.RGBA8, gl.RGBA, new Uint8Array([0, 0, 0, 255]));
    this.dummyMaskTex = create1x1Tex(gl, gl.R8, gl.RED, new Uint8Array([0]));
    this.bokehMatteTex = create1x1Tex(gl, gl.R8, gl.RED, new Uint8Array([255]));
    this.onLost = (e: Event) => {
      e.preventDefault();
      this.lost = true;
      onContextLost?.();
    };
    canvas.addEventListener('webglcontextlost', this.onLost);
  }

  static create(canvas: HTMLCanvasElement, onContextLost?: () => void): GlEditPipeline | null {
    try {
      const gl = canvas.getContext('webgl2', {
        alpha: false,
        antialias: false,
        depth: false,
        stencil: false,
        preserveDrawingBuffer: true,
        premultipliedAlpha: false,
      });
      if (!gl) return null;
      return new GlEditPipeline(canvas, gl, onContextLost);
    } catch {
      return null;
    }
  }

  isLost(): boolean {
    return this.lost || this.gl.isContextLost();
  }

  setSource(image: HTMLImageElement | HTMLCanvasElement): RenderedSize {
    const gl = this.gl;
    const width = image instanceof HTMLImageElement ? image.naturalWidth : image.width;
    const height = image instanceof HTMLImageElement ? image.naturalHeight : image.height;
    if (this.srcTex) gl.deleteTexture(this.srcTex);
    this.clearMaskCache();
    const tex = gl.createTexture();
    if (!tex) throw new Error('WebGL2 source texture failed');
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, gl.RGBA, gl.UNSIGNED_BYTE, image);
    this.srcTex = tex;
    this.srcWidth = width;
    this.srcHeight = height;
    return { width, height };
  }

  render(ops: readonly EditOp[], overlay?: MaskOverlayOptions | null): RenderedSize | null {
    if (this.isLost() || !this.srcTex || this.srcWidth <= 0 || this.srcHeight <= 0) return null;
    const gl = this.gl;
    gl.bindVertexArray(this.vao);

    let curTex = this.srcTex;
    let curSlot = -1; // -1 means srcTex; otherwise 0, 1, or 2
    let curW = this.srcWidth;
    let curH = this.srcHeight;
    let curIsSrgb = true;

    const targetIsSrgb = !this.floatTargets;

    let overlaySlotIdx = -1; // 4 or 5 when an effective overlay texture is active
    let overlayW = 0;
    let overlayH = 0;

    const pickSlotExcluding = (
      excludeA: number,
      excludeB: number,
      w: number,
      h: number,
      excludeC = -1,
    ): { idx: number; slot: FboSlot } => {
      for (let idx = 0; idx < 4; idx++) {
        if (idx !== excludeA && idx !== excludeB && idx !== excludeC) {
          return { idx, slot: this.ensureColorSlot(idx, w, h) };
        }
      }
      return { idx: 0, slot: this.ensureColorSlot(0, w, h) };
    };

    const transformOverlayGeom = (
      mode: number,
      outW: number,
      outH: number,
      crop: [number, number, number, number],
    ): void => {
      if (overlaySlotIdx < 0) return;
      const srcOverlay = this.maskSlots[overlaySlotIdx];
      if (!srcOverlay) return;
      const nextIdx = overlaySlotIdx === 4 ? 5 : 4;
      const dst = this.ensureMaskSlot(nextIdx, outW, outH);
      this.drawGeom(
        srcOverlay.tex,
        dst.fbo,
        overlayW,
        overlayH,
        outW,
        outH,
        mode,
        crop,
        false,
        false,
        false,
        null,
        0,
      );
      overlaySlotIdx = nextIdx;
      overlayW = outW;
      overlayH = outH;
    };

    const transformOverlayWarp = (kernels: readonly WarpKernel[], w: number, h: number): void => {
      if (overlaySlotIdx < 0 || overlayW !== w || overlayH !== h) return;
      const srcOverlay = this.maskSlots[overlaySlotIdx];
      if (!srcOverlay) return;
      const nextIdx = overlaySlotIdx === 4 ? 5 : 4;
      const dst = this.ensureMaskSlot(nextIdx, w, h);
      this.drawContour(srcOverlay.tex, dst.fbo, w, h, false, false, kernels);
      overlaySlotIdx = nextIdx;
    };

    for (const op of ops) {
      const p = op.params ?? {};

      // Capture effective overlay mask even if the masked op itself is temporarily disabled.
      if (overlay && op.id === overlay.opId && op.op === 'masked') {
        const spec = parseMaskSpec(p);
        if (spec && spec.opacity > 0 && (spec.shapes.length > 0 || spec.range)) {
          const geoTex =
            spec.shapes.length > 0
              ? this.getOrBuildGeoMask(op.id, curW, curH, spec.shapes, curTex, curIsSrgb)
              : null;
          const dst = this.ensureMaskSlot(4, curW, curH);
          this.drawMaskComposite(
            curTex,
            curTex,
            geoTex,
            dst.fbo,
            curW,
            curH,
            curIsSrgb,
            curIsSrgb,
            false,
            spec.invert,
            spec.opacity / 100,
            spec.range,
            true,
          );
          overlaySlotIdx = 4;
          overlayW = curW;
          overlayH = curH;
        }
      }

      if (!op.enabled) continue;

      if (op.op === 'masked') {
        const spec = parseMaskSpec(p);
        if (!spec || spec.opacity <= 0 || spec.subOps.length === 0) continue;
        if (spec.shapes.length === 0 && !spec.range) continue;

        const geoTex =
          spec.shapes.length > 0
            ? this.getOrBuildGeoMask(op.id, curW, curH, spec.shapes, curTex, curIsSrgb)
            : null;

        // Run inner sub-ops ping-ponging across the two color slots NOT holding `origTex`.
        const origTex = curTex;
        const origSlot = curSlot;
        const origIsSrgb = curIsSrgb;
        let innerTex = origTex;
        let innerSlot = origSlot;
        let innerIsSrgb = origIsSrgb;
        let anyInnerApplied = false;

        for (const sub of spec.subOps) {
          const pointSpec = buildPointUniforms(sub);
          if (pointSpec) {
            const next = pickSlotExcluding(origSlot, innerSlot, curW, curH);
            this.drawPoint(
              innerTex,
              next.slot.fbo,
              curW,
              curH,
              innerIsSrgb,
              targetIsSrgb,
              pointSpec,
            );
            innerTex = next.slot.tex;
            innerSlot = next.idx;
            innerIsSrgb = targetIsSrgb;
            anyInnerApplied = true;
            continue;
          }
          if (sub.op === 'sharpen') {
            const sp = sub.params ?? {};
            const amount = numParam(sp, 'amount', 0);
            const radius = numParam(sp, 'radius', 1);
            if (amount <= 0) continue;
            const mid = pickSlotExcluding(origSlot, innerSlot, curW, curH);
            const dst = pickSlotExcluding(origSlot, mid.idx, curW, curH);
            this.drawSharpen(
              innerTex,
              mid.slot.fbo,
              dst.slot.fbo,
              curW,
              curH,
              innerIsSrgb,
              targetIsSrgb,
              amount,
              radius,
            );
            innerTex = dst.slot.tex;
            innerSlot = dst.idx;
            innerIsSrgb = targetIsSrgb;
            anyInnerApplied = true;
            continue;
          }
          if (sub.op === 'skinSmooth') {
            const sp = sub.params ?? {};
            const smoothness = clamp(numParam(sp, 'smoothness', 0), 0, 100);
            const colorEvenness = clamp(numParam(sp, 'colorEvenness', 0), 0, 100);
            const shineReduce = clamp(numParam(sp, 'shineReduce', 0), 0, 100);
            if (smoothness <= 0 && colorEvenness <= 0 && shineReduce <= 0) continue;
            const horiz = pickSlotExcluding(origSlot, innerSlot, curW, curH);
            const dst = pickSlotExcluding(origSlot, innerSlot, curW, curH, horiz.idx);
            this.drawSkinSmooth(
              innerTex,
              horiz.slot,
              dst.slot.fbo,
              curW,
              curH,
              innerIsSrgb,
              targetIsSrgb,
              sp,
            );
            innerTex = dst.slot.tex;
            innerSlot = dst.idx;
            innerIsSrgb = targetIsSrgb;
            anyInnerApplied = true;
            continue;
          }
          if (sub.op === 'wrinkleReduce') {
            const sp = sub.params ?? {};
            const strength = clamp(numParam(sp, 'strength', 0), 0, 100);
            if (strength <= 0) continue;
            const horiz = pickSlotExcluding(origSlot, innerSlot, curW, curH);
            const dst = pickSlotExcluding(origSlot, innerSlot, curW, curH, horiz.idx);
            this.drawWrinkleReduce(
              innerTex,
              horiz.slot,
              dst.slot.fbo,
              curW,
              curH,
              innerIsSrgb,
              targetIsSrgb,
              sp,
            );
            innerTex = dst.slot.tex;
            innerSlot = dst.idx;
            innerIsSrgb = targetIsSrgb;
            anyInnerApplied = true;
          }
        }

        if (!anyInnerApplied) continue;

        const out = pickSlotExcluding(origSlot, innerSlot, curW, curH);
        this.drawMaskComposite(
          origTex,
          innerTex,
          geoTex,
          out.slot.fbo,
          curW,
          curH,
          origIsSrgb,
          innerIsSrgb,
          targetIsSrgb,
          spec.invert,
          spec.opacity / 100,
          spec.range,
          false,
        );
        curTex = out.slot.tex;
        curSlot = out.idx;
        curIsSrgb = targetIsSrgb;
        continue;
      }

      const pointSpec = buildPointUniforms(op);
      if (pointSpec) {
        const dst = pickSlotExcluding(curSlot, -1, curW, curH);
        this.drawPoint(curTex, dst.slot.fbo, curW, curH, curIsSrgb, targetIsSrgb, pointSpec);
        curTex = dst.slot.tex;
        curSlot = dst.idx;
        curIsSrgb = targetIsSrgb;
        continue;
      }

      if (op.op === 'rotate') {
        const deg = numParam(p, 'degrees');
        const mode = deg === 90 ? 1 : deg === 180 ? 2 : deg === 270 ? 3 : 0;
        if (mode === 0) continue;
        const outW = mode === 2 ? curW : curH;
        const outH = mode === 2 ? curH : curW;
        const dst = pickSlotExcluding(curSlot, -1, outW, outH);
        this.drawGeom(
          curTex,
          dst.slot.fbo,
          curW,
          curH,
          outW,
          outH,
          mode,
          [0, 0, 0, 0],
          curIsSrgb,
          targetIsSrgb,
          false,
          null,
          0,
        );
        transformOverlayGeom(mode, outW, outH, [0, 0, 0, 0]);
        curTex = dst.slot.tex;
        curSlot = dst.idx;
        curW = outW;
        curH = outH;
        curIsSrgb = targetIsSrgb;
        continue;
      }

      if (op.op === 'flip') {
        const fh = Boolean(p['horizontal']);
        const fv = Boolean(p['vertical']);
        if (!fh && !fv) continue;
        const dst = pickSlotExcluding(curSlot, -1, curW, curH);
        const crop: [number, number, number, number] = [fh ? 1 : 0, fv ? 1 : 0, 0, 0];
        this.drawGeom(
          curTex,
          dst.slot.fbo,
          curW,
          curH,
          curW,
          curH,
          4,
          crop,
          curIsSrgb,
          targetIsSrgb,
          false,
          null,
          0,
        );
        transformOverlayGeom(4, curW, curH, crop);
        curTex = dst.slot.tex;
        curSlot = dst.idx;
        curIsSrgb = targetIsSrgb;
        continue;
      }

      if (op.op === 'crop') {
        const x = numParam(p, 'x', 0);
        const y = numParam(p, 'y', 0);
        const width = numParam(p, 'width', 1);
        const height = numParam(p, 'height', 1);
        const angle = numParam(p, 'angle', 0);
        const bounds = computeCropBounds(curW, curH, x, y, width, height);
        if (
          Math.abs(angle) < 1e-6 &&
          bounds.x0 === 0 &&
          bounds.y0 === 0 &&
          bounds.width === curW &&
          bounds.height === curH
        ) {
          continue;
        }
        const theta = (angle * Math.PI) / 180;
        const crop: [number, number, number, number] = [
          bounds.x0,
          bounds.y0,
          Math.cos(theta),
          Math.sin(theta),
        ];
        const dst = pickSlotExcluding(curSlot, -1, bounds.width, bounds.height);
        this.drawGeom(
          curTex,
          dst.slot.fbo,
          curW,
          curH,
          bounds.width,
          bounds.height,
          5,
          crop,
          curIsSrgb,
          targetIsSrgb,
          false,
          null,
          0,
        );
        transformOverlayGeom(5, bounds.width, bounds.height, crop);
        curTex = dst.slot.tex;
        curSlot = dst.idx;
        curW = bounds.width;
        curH = bounds.height;
        curIsSrgb = targetIsSrgb;
        continue;
      }

      if (op.op === 'sharpen') {
        const amount = numParam(p, 'amount', 0);
        const radius = numParam(p, 'radius', 1);
        if (amount <= 0) continue;
        const mid = pickSlotExcluding(curSlot, -1, curW, curH);
        const dst = pickSlotExcluding(mid.idx, -1, curW, curH);
        this.drawSharpen(
          curTex,
          mid.slot.fbo,
          dst.slot.fbo,
          curW,
          curH,
          curIsSrgb,
          targetIsSrgb,
          amount,
          radius,
        );
        curTex = dst.slot.tex;
        curSlot = dst.idx;
        curIsSrgb = targetIsSrgb;
        continue;
      }

      if (op.op === 'spotHeal') {
        const entries = parseSpotHealEntries(p);
        if (entries.length === 0) continue;
        const batches = batchSpotHealEntries(entries, curW, curH, MAX_SPOTS_PER_PASS);
        for (const batch of batches) {
          const dst = pickSlotExcluding(curSlot, -1, curW, curH);
          this.drawSpotHeal(curTex, dst.slot.fbo, curW, curH, curIsSrgb, targetIsSrgb, batch);
          curTex = dst.slot.tex;
          curSlot = dst.idx;
          curIsSrgb = targetIsSrgb;
        }
        continue;
      }

      if (op.op === 'lineHeal') {
        const strokes = parseLineHealStrokes(p);
        for (const stroke of strokes) {
          const dst = pickSlotExcluding(curSlot, -1, curW, curH);
          this.drawLineHeal(curTex, dst.slot.fbo, curW, curH, curIsSrgb, targetIsSrgb, stroke);
          curTex = dst.slot.tex;
          curSlot = dst.idx;
          curIsSrgb = targetIsSrgb;
        }
        continue;
      }

      if (op.op === 'skinSmooth') {
        const smoothness = clamp(numParam(p, 'smoothness', 0), 0, 100);
        const colorEvenness = clamp(numParam(p, 'colorEvenness', 0), 0, 100);
        const shineReduce = clamp(numParam(p, 'shineReduce', 0), 0, 100);
        if (smoothness <= 0 && colorEvenness <= 0 && shineReduce <= 0) continue;
        const horiz = pickSlotExcluding(curSlot, -1, curW, curH);
        const dst = pickSlotExcluding(curSlot, horiz.idx, curW, curH);
        this.drawSkinSmooth(
          curTex,
          horiz.slot,
          dst.slot.fbo,
          curW,
          curH,
          curIsSrgb,
          targetIsSrgb,
          p,
        );
        curTex = dst.slot.tex;
        curSlot = dst.idx;
        curIsSrgb = targetIsSrgb;
        continue;
      }

      if (op.op === 'wrinkleReduce') {
        const strength = clamp(numParam(p, 'strength', 0), 0, 100);
        if (strength <= 0) continue;
        const horiz = pickSlotExcluding(curSlot, -1, curW, curH);
        const dst = pickSlotExcluding(curSlot, horiz.idx, curW, curH);
        this.drawWrinkleReduce(
          curTex,
          horiz.slot,
          dst.slot.fbo,
          curW,
          curH,
          curIsSrgb,
          targetIsSrgb,
          p,
        );
        curTex = dst.slot.tex;
        curSlot = dst.idx;
        curIsSrgb = targetIsSrgb;
        continue;
      }

      if (op.op === 'faceContour') {
        const perFace = compileContourFaceKernels(p, curW, curH);
        for (const kernels of perFace) {
          const dst = pickSlotExcluding(curSlot, -1, curW, curH);
          this.drawContour(curTex, dst.slot.fbo, curW, curH, curIsSrgb, targetIsSrgb, kernels);
          transformOverlayWarp(kernels, curW, curH);
          curTex = dst.slot.tex;
          curSlot = dst.idx;
          curIsSrgb = targetIsSrgb;
        }
        continue;
      }

      if (op.op === 'portraitBokeh') {
        const parsed = parsePortraitBokeh(p);
        if (!parsed) continue;
        const horiz = parsed.blur > 0 ? pickSlotExcluding(curSlot, -1, curW, curH) : null;
        const dst = pickSlotExcluding(curSlot, horiz ? horiz.idx : -1, curW, curH);
        this.drawPortraitBokeh(
          curTex,
          horiz ? horiz.slot : null,
          dst.slot.fbo,
          curW,
          curH,
          curIsSrgb,
          targetIsSrgb,
          parsed,
        );
        curTex = dst.slot.tex;
        curSlot = dst.idx;
        curIsSrgb = targetIsSrgb;
      }
    }

    // Final presentation blit to canvas (sRGB, Y-flipped to image coordinates, optional overlay)
    if (this.canvas.width !== curW || this.canvas.height !== curH) {
      this.canvas.width = curW;
      this.canvas.height = curH;
    }
    const overlayStyleCode =
      overlay && overlaySlotIdx >= 0 && overlayW === curW && overlayH === curH
        ? overlay.style === 'red'
          ? 1
          : overlay.style === 'cyan'
            ? 2
            : 3
        : 0;
    const overlayTex = overlayStyleCode > 0 ? (this.maskSlots[overlaySlotIdx]?.tex ?? null) : null;
    this.drawGeom(
      curTex,
      null,
      curW,
      curH,
      curW,
      curH,
      0,
      [0, 0, 0, 0],
      curIsSrgb,
      true,
      true,
      overlayTex,
      overlayStyleCode,
    );
    gl.bindVertexArray(null);
    return { width: curW, height: curH };
  }

  dispose(): void {
    const gl = this.gl;
    this.canvas.removeEventListener('webglcontextlost', this.onLost);
    if (this.srcTex) gl.deleteTexture(this.srcTex);
    this.srcTex = null;
    for (let i = 0; i < this.slots.length; i++) {
      const slot = this.slots[i];
      if (slot) {
        gl.deleteFramebuffer(slot.fbo);
        gl.deleteTexture(slot.tex);
        this.slots[i] = null;
      }
    }
    for (let i = 0; i < this.maskSlots.length; i++) {
      const slot = this.maskSlots[i];
      if (slot) {
        gl.deleteFramebuffer(slot.fbo);
        gl.deleteTexture(slot.tex);
        this.maskSlots[i] = null;
      }
    }
    this.clearMaskCache();
    gl.deleteTexture(this.curveTex);
    gl.deleteTexture(this.dummyMaskTex);
    gl.deleteTexture(this.bokehMatteTex);
    gl.deleteVertexArray(this.vao);
    gl.deleteProgram(this.pointProg);
    gl.deleteProgram(this.geomProg);
    gl.deleteProgram(this.sharpenProg);
    gl.deleteProgram(this.maskShapeProg);
    gl.deleteProgram(this.maskCompositeProg);
    gl.deleteProgram(this.spotHealProg);
    gl.deleteProgram(this.lineHealProg);
    gl.deleteProgram(this.bilateralProg);
    gl.deleteProgram(this.contourProg);
    gl.deleteProgram(this.bokehProg);
  }

  private clearMaskCache(): void {
    const gl = this.gl;
    for (const entry of this.maskCache.values()) {
      gl.deleteFramebuffer(entry.slot.fbo);
      gl.deleteTexture(entry.slot.tex);
    }
    this.maskCache.clear();
  }

  private getOrBuildGeoMask(
    opId: string,
    width: number,
    height: number,
    shapes: readonly ParsedMaskShape[],
    origTex: WebGLTexture,
    origSrgb: boolean,
  ): WebGLTexture {
    const hasAutoMask = shapes.some(
      (s) => s.kind === 'brush' && s.autoMask && s.autoMask.strength > 0,
    );
    const key = maskGeometryCacheKey(width, height, shapes);
    const existing = !hasAutoMask ? this.maskCache.get(opId) : undefined;
    if (existing && existing.key === key) {
      return existing.slot.tex;
    }

    const gl = this.gl;
    const longSide = Math.max(width, height);
    const sx = width / longSide;
    const sy = height / longSide;
    const noAutoMask: [number, number, number, number] = [0, 0, 0, 0];

    // Accumulate active shapes starting from 0.0 into work slots [0, 1].
    let curIdx = 0;
    const initSlot = this.ensureMaskSlot(0, width, height);
    gl.bindFramebuffer(gl.FRAMEBUFFER, initSlot.fbo);
    gl.viewport(0, 0, width, height);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);

    for (const shape of shapes) {
      const combineCode = shape.mode === 'add' ? 0 : shape.mode === 'subtract' ? 1 : 2;
      const amVec: [number, number, number, number] =
        shape.kind === 'brush' && shape.autoMask && shape.autoMask.strength > 0
          ? [
              shape.autoMask.strength / 100,
              shape.autoMask.refLab[0],
              shape.autoMask.refLab[1],
              shape.autoMask.refLab[2],
            ]
          : noAutoMask;
      const amInv2TolSq =
        shape.kind === 'brush' && shape.autoMask && shape.autoMask.strength > 0
          ? 1 / (2 * shape.autoMask.tolerance * shape.autoMask.tolerance)
          : 0;

      if (shape.kind === 'brush' && shape.points.length > MAX_MASK_POINTS_PER_PASS) {
        // Multi-pass chunking (<= 64 points per draw call, step 63 so every segment is covered).
        const rIn = shape.radius * (1 - shape.softness);
        let scratchIdx = 2;
        const sInit = this.ensureMaskSlot(2, width, height);
        gl.bindFramebuffer(gl.FRAMEBUFFER, sInit.fbo);
        gl.viewport(0, 0, width, height);
        gl.clearColor(0, 0, 0, 1);
        gl.clear(gl.COLOR_BUFFER_BIT);

        const step = MAX_MASK_POINTS_PER_PASS - 1;
        for (let start = 0; start < shape.points.length - 1; start += step) {
          const end = Math.min(shape.points.length, start + MAX_MASK_POINTS_PER_PASS);
          const count = end - start;
          for (let i = 0; i < count; i++) {
            this.pointBuf[i * 2] = shape.points[start + i][0] * sx;
            this.pointBuf[i * 2 + 1] = shape.points[start + i][1] * sy;
          }
          const nextScratch = scratchIdx === 2 ? 3 : 2;
          const dstScratch = this.ensureMaskSlot(nextScratch, width, height);
          this.drawMaskShape(
            this.maskSlots[scratchIdx]!.tex,
            this.dummyMaskTex,
            origTex,
            origSrgb,
            noAutoMask,
            0,
            dstScratch.fbo,
            width,
            height,
            sx,
            sy,
            2,
            3, // maxRaw
            1.0,
            count,
            [shape.radius, rIn, 0, 0],
            [0, 0, 0, 0],
          );
          scratchIdx = nextScratch;
        }

        const nextIdx = 1 - curIdx;
        const dst = this.ensureMaskSlot(nextIdx, width, height);
        this.drawMaskShape(
          this.maskSlots[curIdx]!.tex,
          this.maskSlots[scratchIdx]!.tex,
          origTex,
          origSrgb,
          amVec,
          amInv2TolSq,
          dst.fbo,
          width,
          height,
          sx,
          sy,
          5, // combineFromTex (applies autoMask once on combined geometric SDF)
          combineCode,
          shape.strength,
          0,
          [0, 0, 0, 0],
          [0, 0, 0, 0],
        );
        curIdx = nextIdx;
        continue;
      }

      const nextIdx = 1 - curIdx;
      const dst = this.ensureMaskSlot(nextIdx, width, height);
      const prevTex = this.maskSlots[curIdx]!.tex;

      if (shape.kind === 'polygon') {
        const count = Math.min(shape.points.length, MAX_MASK_POINTS_PER_PASS);
        for (let i = 0; i < count; i++) {
          this.pointBuf[i * 2] = shape.points[i][0] * sx;
          this.pointBuf[i * 2 + 1] = shape.points[i][1] * sy;
        }
        this.drawMaskShape(
          prevTex,
          this.dummyMaskTex,
          origTex,
          origSrgb,
          noAutoMask,
          0,
          dst.fbo,
          width,
          height,
          sx,
          sy,
          1,
          combineCode,
          shape.strength,
          count,
          [shape.feather, 0, 0, 0],
          [0, 0, 0, 0],
        );
      } else if (shape.kind === 'brush') {
        const count = Math.min(shape.points.length, MAX_MASK_POINTS_PER_PASS);
        for (let i = 0; i < count; i++) {
          this.pointBuf[i * 2] = shape.points[i][0] * sx;
          this.pointBuf[i * 2 + 1] = shape.points[i][1] * sy;
        }
        this.drawMaskShape(
          prevTex,
          this.dummyMaskTex,
          origTex,
          origSrgb,
          amVec,
          amInv2TolSq,
          dst.fbo,
          width,
          height,
          sx,
          sy,
          2,
          combineCode,
          shape.strength,
          count,
          [shape.radius, shape.radius * (1 - shape.softness), 0, 0],
          [0, 0, 0, 0],
        );
      } else if (shape.kind === 'radial') {
        const ax = Math.max(shape.rx * sx, 1e-6);
        const ay = Math.max(shape.ry * sy, 1e-6);
        const theta = (shape.angle * Math.PI) / 180;
        this.drawMaskShape(
          prevTex,
          this.dummyMaskTex,
          origTex,
          origSrgb,
          noAutoMask,
          0,
          dst.fbo,
          width,
          height,
          sx,
          sy,
          3,
          combineCode,
          shape.strength,
          0,
          [shape.cx * sx, shape.cy * sy, 1 / ax, 1 / ay],
          [Math.cos(theta), Math.sin(theta), shape.feather, 0],
        );
      } else {
        const abx = (shape.x1 - shape.x0) * sx;
        const aby = (shape.y1 - shape.y0) * sy;
        const invLenSq = 1 / Math.max(abx * abx + aby * aby, 1e-12);
        this.drawMaskShape(
          prevTex,
          this.dummyMaskTex,
          origTex,
          origSrgb,
          noAutoMask,
          0,
          dst.fbo,
          width,
          height,
          sx,
          sy,
          4,
          combineCode,
          shape.strength,
          0,
          [shape.x0 * sx, shape.y0 * sy, abx, aby],
          [invLenSq, 0, 0, 0],
        );
      }
      curIdx = nextIdx;
    }

    // Input-dependent autoMask shapes bypass geometry-only cache so prior tonal edits stay fresh.
    const finalSlot = this.maskSlots[curIdx]!;
    if (hasAutoMask) {
      return finalSlot.tex;
    }

    // Store the resulting FBO in `maskCache` (swapping out any prior cached slot into work pool).
    if (existing) {
      this.maskSlots[curIdx] = existing.slot;
      this.maskCache.set(opId, { key, slot: finalSlot });
    } else {
      if (this.maskCache.size >= MAX_CACHED_MASKS) {
        const oldestKey = this.maskCache.keys().next().value;
        if (oldestKey !== undefined) {
          const oldest = this.maskCache.get(oldestKey)!;
          this.maskCache.delete(oldestKey);
          this.maskSlots[curIdx] = oldest.slot;
        } else {
          this.maskSlots[curIdx] = null;
        }
      } else {
        this.maskSlots[curIdx] = null;
      }
      this.maskCache.set(opId, { key, slot: finalSlot });
    }
    return finalSlot.tex;
  }

  private drawMaskShape(
    prevMaskTex: WebGLTexture,
    shapeTex: WebGLTexture,
    origTex: WebGLTexture,
    origSrgb: boolean,
    autoMask: [number, number, number, number],
    autoMaskInv2TolSq: number,
    dstFbo: WebGLFramebuffer,
    w: number,
    h: number,
    sx: number,
    sy: number,
    shapeKind: number,
    combineMode: number,
    strength: number,
    pointCount: number,
    p0: [number, number, number, number],
    p1: [number, number, number, number],
  ): void {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, dstFbo);
    gl.viewport(0, 0, w, h);
    gl.useProgram(this.maskShapeProg);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, prevMaskTex);
    gl.uniform1i(gl.getUniformLocation(this.maskShapeProg, 'uPrevMask'), 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, shapeTex);
    gl.uniform1i(gl.getUniformLocation(this.maskShapeProg, 'uShapeTex'), 1);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, origTex);
    gl.uniform1i(gl.getUniformLocation(this.maskShapeProg, 'uOrigTex'), 2);
    gl.uniform1i(gl.getUniformLocation(this.maskShapeProg, 'uOrigSrgb'), origSrgb ? 1 : 0);
    gl.uniform4f(
      gl.getUniformLocation(this.maskShapeProg, 'uAutoMask'),
      autoMask[0],
      autoMask[1],
      autoMask[2],
      autoMask[3],
    );
    gl.uniform1f(
      gl.getUniformLocation(this.maskShapeProg, 'uAutoMaskInv2TolSq'),
      autoMaskInv2TolSq,
    );
    gl.uniform2f(gl.getUniformLocation(this.maskShapeProg, 'uAspectScale'), sx, sy);
    gl.uniform1i(gl.getUniformLocation(this.maskShapeProg, 'uShapeKind'), shapeKind);
    gl.uniform1i(gl.getUniformLocation(this.maskShapeProg, 'uCombineMode'), combineMode);
    gl.uniform1f(gl.getUniformLocation(this.maskShapeProg, 'uStrength'), strength);
    gl.uniform1i(gl.getUniformLocation(this.maskShapeProg, 'uPointCount'), pointCount);
    if (pointCount > 0) {
      gl.uniform2fv(gl.getUniformLocation(this.maskShapeProg, 'uPoints'), this.pointBuf);
    }
    gl.uniform4f(gl.getUniformLocation(this.maskShapeProg, 'uP0'), p0[0], p0[1], p0[2], p0[3]);
    gl.uniform4f(gl.getUniformLocation(this.maskShapeProg, 'uP1'), p1[0], p1[1], p1[2], p1[3]);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  private drawMaskComposite(
    origTex: WebGLTexture,
    innerTex: WebGLTexture,
    geoMaskTex: WebGLTexture | null,
    dstFbo: WebGLFramebuffer,
    w: number,
    h: number,
    origSrgb: boolean,
    innerSrgb: boolean,
    outputSrgb: boolean,
    invert: boolean,
    opacity: number,
    range: ParsedMaskRange | null,
    outputMaskOnly: boolean,
  ): void {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, dstFbo);
    gl.viewport(0, 0, w, h);
    gl.useProgram(this.maskCompositeProg);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, origTex);
    gl.uniform1i(gl.getUniformLocation(this.maskCompositeProg, 'uOrigTex'), 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, innerTex);
    gl.uniform1i(gl.getUniformLocation(this.maskCompositeProg, 'uInnerTex'), 1);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, geoMaskTex ?? this.dummyMaskTex);
    gl.uniform1i(gl.getUniformLocation(this.maskCompositeProg, 'uMaskTex'), 2);
    gl.uniform1i(gl.getUniformLocation(this.maskCompositeProg, 'uOrigSrgb'), origSrgb ? 1 : 0);
    gl.uniform1i(gl.getUniformLocation(this.maskCompositeProg, 'uInnerSrgb'), innerSrgb ? 1 : 0);
    gl.uniform1i(gl.getUniformLocation(this.maskCompositeProg, 'uOutputSrgb'), outputSrgb ? 1 : 0);
    gl.uniform1i(gl.getUniformLocation(this.maskCompositeProg, 'uHasGeoMask'), geoMaskTex ? 1 : 0);
    gl.uniform1i(gl.getUniformLocation(this.maskCompositeProg, 'uInvertMask'), invert ? 1 : 0);
    gl.uniform1f(gl.getUniformLocation(this.maskCompositeProg, 'uOpacity'), opacity);
    gl.uniform1i(gl.getUniformLocation(this.maskCompositeProg, 'uHasRange'), range ? 1 : 0);
    const rl = packRangeBand(range?.l ?? null);
    const ra = packRangeBand(range?.a ?? null);
    const rb = packRangeBand(range?.b ?? null);
    gl.uniform4f(
      gl.getUniformLocation(this.maskCompositeProg, 'uRangeL'),
      rl[0],
      rl[1],
      rl[2],
      rl[3],
    );
    gl.uniform4f(
      gl.getUniformLocation(this.maskCompositeProg, 'uRangeA'),
      ra[0],
      ra[1],
      ra[2],
      ra[3],
    );
    gl.uniform4f(
      gl.getUniformLocation(this.maskCompositeProg, 'uRangeB'),
      rb[0],
      rb[1],
      rb[2],
      rb[3],
    );
    gl.uniform3f(
      gl.getUniformLocation(this.maskCompositeProg, 'uRangeFeather'),
      range?.l?.feather ?? 0.05,
      range?.a?.feather ?? 0.05,
      range?.b?.feather ?? 0.05,
    );
    gl.uniform1i(
      gl.getUniformLocation(this.maskCompositeProg, 'uOutputMaskOnly'),
      outputMaskOnly ? 1 : 0,
    );
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  private drawPoint(
    srcTex: WebGLTexture,
    dstFbo: WebGLFramebuffer,
    w: number,
    h: number,
    inputSrgb: boolean,
    outputSrgb: boolean,
    pointSpec: PointUniforms,
  ): void {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, dstFbo);
    gl.viewport(0, 0, w, h);
    gl.useProgram(this.pointProg);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, srcTex);
    gl.uniform1i(gl.getUniformLocation(this.pointProg, 'uTex'), 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.curveTex);
    if (pointSpec.curveTex) {
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA8,
        CURVE_LUT_LEN,
        1,
        0,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        pointSpec.curveTex,
      );
    }
    gl.uniform1i(gl.getUniformLocation(this.pointProg, 'uCurveLut'), 1);
    gl.uniform1i(gl.getUniformLocation(this.pointProg, 'uInputSrgb'), inputSrgb ? 1 : 0);
    gl.uniform1i(gl.getUniformLocation(this.pointProg, 'uOutputSrgb'), outputSrgb ? 1 : 0);
    gl.uniform1i(gl.getUniformLocation(this.pointProg, 'uOp'), pointSpec.code);
    gl.uniform4f(
      gl.getUniformLocation(this.pointProg, 'uP0'),
      pointSpec.p0[0],
      pointSpec.p0[1],
      pointSpec.p0[2],
      pointSpec.p0[3],
    );
    const p1 = pointSpec.p1 ?? [0, 0, 0, 0];
    gl.uniform4f(gl.getUniformLocation(this.pointProg, 'uP1'), p1[0], p1[1], p1[2], p1[3]);
    const p2 = pointSpec.p2 ?? [0, 0, 0, 0];
    gl.uniform4f(gl.getUniformLocation(this.pointProg, 'uP2'), p2[0], p2[1], p2[2], p2[3]);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  private drawSharpen(
    srcTex: WebGLTexture,
    midFbo: WebGLFramebuffer,
    dstFbo: WebGLFramebuffer,
    w: number,
    h: number,
    inputSrgb: boolean,
    outputSrgb: boolean,
    amount: number,
    radius: number,
  ): void {
    const gl = this.gl;
    const sigma = effectiveSharpenSigma(radius, w, h);
    const kernel = gaussianHalfKernel(sigma);
    const half = Math.min(kernel.length - 1, 48);
    const padded = new Float32Array(49);
    padded.set(kernel.subarray(0, half + 1));
    const strength = (amount / 100) * SHARPEN_MAX_STRENGTH;

    gl.bindFramebuffer(gl.FRAMEBUFFER, midFbo);
    gl.viewport(0, 0, w, h);
    gl.useProgram(this.sharpenProg);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, srcTex);
    gl.uniform1i(gl.getUniformLocation(this.sharpenProg, 'uTex'), 0);
    gl.uniform1i(gl.getUniformLocation(this.sharpenProg, 'uInputSrgb'), inputSrgb ? 1 : 0);
    gl.uniform1i(gl.getUniformLocation(this.sharpenProg, 'uOutputSrgb'), 0);
    gl.uniform1i(gl.getUniformLocation(this.sharpenProg, 'uPass'), 0);
    gl.uniform2f(gl.getUniformLocation(this.sharpenProg, 'uTexel'), 1 / w, 1 / h);
    gl.uniform1i(gl.getUniformLocation(this.sharpenProg, 'uHalf'), half);
    gl.uniform1fv(gl.getUniformLocation(this.sharpenProg, 'uWeights'), padded);
    gl.uniform1f(gl.getUniformLocation(this.sharpenProg, 'uStrength'), strength);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // Find the texture attached to `midFbo` by looking up slots.
    const midSlot = this.slots.find((s) => s?.fbo === midFbo);
    gl.bindFramebuffer(gl.FRAMEBUFFER, dstFbo);
    gl.viewport(0, 0, w, h);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, midSlot!.tex);
    gl.uniform1i(gl.getUniformLocation(this.sharpenProg, 'uInputSrgb'), 0);
    gl.uniform1i(gl.getUniformLocation(this.sharpenProg, 'uOutputSrgb'), outputSrgb ? 1 : 0);
    gl.uniform1i(gl.getUniformLocation(this.sharpenProg, 'uPass'), 1);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  private drawSpotHeal(
    srcTex: WebGLTexture,
    dstFbo: WebGLFramebuffer,
    w: number,
    h: number,
    inputSrgb: boolean,
    outputSrgb: boolean,
    spots: readonly ParsedSpotHealEntry[],
  ): void {
    const gl = this.gl;
    const longSide = Math.max(w, h);
    const sx = w / longSide;
    const sy = h / longSide;
    const count = Math.min(spots.length, MAX_SPOTS_PER_PASS);
    for (let i = 0; i < count; i++) {
      const s = spots[i];
      const o = i * 4;
      this.spotCoordsBuf[o] = s.target[0] * sx;
      this.spotCoordsBuf[o + 1] = s.target[1] * sy;
      this.spotCoordsBuf[o + 2] = s.source[0] * sx;
      this.spotCoordsBuf[o + 3] = s.source[1] * sy;
      this.spotParamsBuf[o] = s.radius;
      this.spotParamsBuf[o + 1] = s.feather;
      this.spotParamsBuf[o + 2] = s.opacity / 100;
      this.spotParamsBuf[o + 3] = s.mode === 'clone' ? 1 : 0;
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, dstFbo);
    gl.viewport(0, 0, w, h);
    gl.useProgram(this.spotHealProg);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, srcTex);
    gl.uniform1i(gl.getUniformLocation(this.spotHealProg, 'uTex'), 0);
    gl.uniform2f(gl.getUniformLocation(this.spotHealProg, 'uSize'), w, h);
    gl.uniform2f(gl.getUniformLocation(this.spotHealProg, 'uAspectScale'), sx, sy);
    gl.uniform1i(gl.getUniformLocation(this.spotHealProg, 'uInputSrgb'), inputSrgb ? 1 : 0);
    gl.uniform1i(gl.getUniformLocation(this.spotHealProg, 'uOutputSrgb'), outputSrgb ? 1 : 0);
    gl.uniform1i(gl.getUniformLocation(this.spotHealProg, 'uSpotCount'), count);
    gl.uniform4fv(gl.getUniformLocation(this.spotHealProg, 'uSpotCoords'), this.spotCoordsBuf);
    gl.uniform4fv(gl.getUniformLocation(this.spotHealProg, 'uSpotParams'), this.spotParamsBuf);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  private drawLineHeal(
    srcTex: WebGLTexture,
    dstFbo: WebGLFramebuffer,
    w: number,
    h: number,
    inputSrgb: boolean,
    outputSrgb: boolean,
    stroke: ParsedLineHealStroke,
  ): void {
    const gl = this.gl;
    const longSide = Math.max(w, h);
    const sx = w / longSide;
    const sy = h / longSide;
    const aspectPts: [number, number][] = stroke.points.map(([x, y]) => [x * sx, y * sy]);
    const geom = computeLineFlankGeometry(aspectPts, stroke.width);
    const offAx = stroke.offset[0] * sx;
    const offAy = stroke.offset[1] * sy;

    gl.useProgram(this.lineHealProg);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, srcTex);
    gl.uniform1i(gl.getUniformLocation(this.lineHealProg, 'uTex'), 0);
    gl.uniform2f(gl.getUniformLocation(this.lineHealProg, 'uSize'), w, h);
    gl.uniform2f(gl.getUniformLocation(this.lineHealProg, 'uAspectScale'), sx, sy);
    gl.uniform1i(gl.getUniformLocation(this.lineHealProg, 'uInputSrgb'), inputSrgb ? 1 : 0);
    gl.uniform2fv(gl.getUniformLocation(this.lineHealProg, 'uFlankPts'), geom.flankPts);
    gl.uniform2f(
      gl.getUniformLocation(this.lineHealProg, 'uRefCenter'),
      geom.refCenter[0],
      geom.refCenter[1],
    );
    gl.uniform3f(
      gl.getUniformLocation(this.lineHealProg, 'uInvMat'),
      geom.invMat[0],
      geom.invMat[1],
      geom.invMat[2],
    );
    gl.uniform2f(gl.getUniformLocation(this.lineHealProg, 'uOffset'), offAx, offAy);
    gl.uniform4f(
      gl.getUniformLocation(this.lineHealProg, 'uParams'),
      stroke.width,
      stroke.feather,
      stroke.opacity / 100,
      stroke.mode === 'clone' ? 1 : 0,
    );

    if (aspectPts.length <= MAX_LINE_HEAL_POINTS_PER_PASS) {
      for (let i = 0; i < aspectPts.length; i++) {
        this.linePtsBuf[i * 2] = aspectPts[i][0];
        this.linePtsBuf[i * 2 + 1] = aspectPts[i][1];
      }
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.dummyMaskTex);
      gl.uniform1i(gl.getUniformLocation(this.lineHealProg, 'uMaskTex'), 1);
      gl.uniform1i(gl.getUniformLocation(this.lineHealProg, 'uPassMode'), 2);
      gl.uniform1i(gl.getUniformLocation(this.lineHealProg, 'uPointCount'), aspectPts.length);
      gl.uniform2fv(gl.getUniformLocation(this.lineHealProg, 'uPoints'), this.linePtsBuf);
      gl.uniform1i(gl.getUniformLocation(this.lineHealProg, 'uOutputSrgb'), outputSrgb ? 1 : 0);
      gl.bindFramebuffer(gl.FRAMEBUFFER, dstFbo);
      gl.viewport(0, 0, w, h);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      return;
    }

    // Chunked path (> 16 segments): accumulate max falloff in 16-segment chunks into maskSlots[2..3].
    let scratchIdx = 2;
    const sInit = this.ensureMaskSlot(2, w, h);
    gl.bindFramebuffer(gl.FRAMEBUFFER, sInit.fbo);
    gl.viewport(0, 0, w, h);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.uniform1i(gl.getUniformLocation(this.lineHealProg, 'uPassMode'), 0);
    gl.uniform1i(gl.getUniformLocation(this.lineHealProg, 'uOutputSrgb'), 0);

    for (let start = 0; start < aspectPts.length - 1; start += MAX_LINE_HEAL_SEGMENTS_PER_PASS) {
      const end = Math.min(aspectPts.length, start + MAX_LINE_HEAL_POINTS_PER_PASS);
      const count = end - start;
      for (let i = 0; i < count; i++) {
        this.linePtsBuf[i * 2] = aspectPts[start + i][0];
        this.linePtsBuf[i * 2 + 1] = aspectPts[start + i][1];
      }
      const nextScratch = scratchIdx === 2 ? 3 : 2;
      const dstScratch = this.ensureMaskSlot(nextScratch, w, h);
      gl.bindFramebuffer(gl.FRAMEBUFFER, dstScratch.fbo);
      gl.viewport(0, 0, w, h);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, this.maskSlots[scratchIdx]!.tex);
      gl.uniform1i(gl.getUniformLocation(this.lineHealProg, 'uMaskTex'), 1);
      gl.uniform1i(gl.getUniformLocation(this.lineHealProg, 'uPointCount'), count);
      gl.uniform2fv(gl.getUniformLocation(this.lineHealProg, 'uPoints'), this.linePtsBuf);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      scratchIdx = nextScratch;
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, dstFbo);
    gl.viewport(0, 0, w, h);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.maskSlots[scratchIdx]!.tex);
    gl.uniform1i(gl.getUniformLocation(this.lineHealProg, 'uMaskTex'), 1);
    gl.uniform1i(gl.getUniformLocation(this.lineHealProg, 'uPassMode'), 1);
    gl.uniform1i(gl.getUniformLocation(this.lineHealProg, 'uOutputSrgb'), outputSrgb ? 1 : 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  private drawSkinSmooth(
    guideTex: WebGLTexture,
    horizSlot: FboSlot,
    dstFbo: WebGLFramebuffer,
    w: number,
    h: number,
    inputSrgb: boolean,
    outputSrgb: boolean,
    params: Record<string, unknown>,
  ): void {
    const gl = this.gl;
    const smoothness = clamp(numParam(params, 'smoothness', 0), 0, 100);
    const texturePreserve = clamp(
      numParam(params, 'texturePreserve', DEFAULT_SKIN_TEXTURE_PRESERVE),
      0,
      100,
    );
    const colorEvenness = clamp(numParam(params, 'colorEvenness', 0), 0, 100);
    const shineReduce = clamp(numParam(params, 'shineReduce', 0), 0, 100);
    const radius = clamp(numParam(params, 'radius', DEFAULT_SKIN_RADIUS), 0.5, 4);
    const edgeProtect = clamp(numParam(params, 'edgeProtect', DEFAULT_SKIN_EDGE_PROTECT), 0, 100);

    const [sigmaC, sigmaF] = bilateralSigmas(radius, w, h);
    const sigmaR = bilateralRangeSigma(edgeProtect);
    const halfC = bilateralHalfWidth(sigmaC);
    const halfF = bilateralHalfWidth(sigmaF);
    const inv2C = 1 / (2 * sigmaC * sigmaC);
    const inv2F = 1 / (2 * sigmaF * sigmaF);
    const inv2R = 1 / (2 * sigmaR * sigmaR);
    const encodeOklab = this.floatTargets ? 0 : 1;

    gl.useProgram(this.bilateralProg);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, guideTex);
    gl.uniform1i(gl.getUniformLocation(this.bilateralProg, 'uGuideTex'), 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.dummyMaskTex);
    gl.uniform1i(gl.getUniformLocation(this.bilateralProg, 'uHorizTex'), 1);
    gl.uniform1i(gl.getUniformLocation(this.bilateralProg, 'uInputSrgb'), inputSrgb ? 1 : 0);
    gl.uniform1i(gl.getUniformLocation(this.bilateralProg, 'uOutputSrgb'), 0);
    gl.uniform1i(gl.getUniformLocation(this.bilateralProg, 'uEncodeOklab'), encodeOklab);
    gl.uniform1i(gl.getUniformLocation(this.bilateralProg, 'uMode'), 0);
    gl.uniform2f(gl.getUniformLocation(this.bilateralProg, 'uTexel'), 1 / w, 1 / h);
    gl.uniform2i(gl.getUniformLocation(this.bilateralProg, 'uHalf'), halfC, halfF);
    gl.uniform3f(gl.getUniformLocation(this.bilateralProg, 'uSigmas'), inv2C, inv2F, inv2R);
    gl.uniform4f(
      gl.getUniformLocation(this.bilateralProg, 'uParams'),
      smoothness / 100,
      texturePreserve / 100,
      (shineReduce / 100) * SKIN_SHINE_MAX,
      Math.max(smoothness, colorEvenness) / 100,
    );

    // Pass 0: horizontal cross-bilateral -> horizSlot
    gl.bindFramebuffer(gl.FRAMEBUFFER, horizSlot.fbo);
    gl.viewport(0, 0, w, h);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // Pass 1: vertical cross-bilateral + skinSmooth recombine -> dstFbo
    gl.bindFramebuffer(gl.FRAMEBUFFER, dstFbo);
    gl.viewport(0, 0, w, h);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, horizSlot.tex);
    gl.uniform1i(gl.getUniformLocation(this.bilateralProg, 'uOutputSrgb'), outputSrgb ? 1 : 0);
    gl.uniform1i(gl.getUniformLocation(this.bilateralProg, 'uMode'), 1);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  private drawWrinkleReduce(
    guideTex: WebGLTexture,
    horizSlot: FboSlot,
    dstFbo: WebGLFramebuffer,
    w: number,
    h: number,
    inputSrgb: boolean,
    outputSrgb: boolean,
    params: Record<string, unknown>,
  ): void {
    const gl = this.gl;
    const strength = clamp(numParam(params, 'strength', 0), 0, 100);
    const radius = clamp(numParam(params, 'radius', DEFAULT_WRINKLE_RADIUS), 0.8, 3.5);
    const depthProtect = clamp(
      numParam(params, 'depthProtect', DEFAULT_WRINKLE_DEPTH_PROTECT),
      0,
      100,
    );
    const texturePreserve = clamp(
      numParam(params, 'texturePreserve', DEFAULT_WRINKLE_TEXTURE_PRESERVE),
      0,
      100,
    );
    const colorEven = clamp(numParam(params, 'colorEven', DEFAULT_WRINKLE_COLOR_EVEN), 0, 100);

    const [sigmaC, sigmaF] = bilateralSigmas(radius, w, h);
    const sigmaR = bilateralRangeSigma(WRINKLE_EDGE_PROTECT);
    const halfC = bilateralHalfWidth(sigmaC);
    const halfF = bilateralHalfWidth(sigmaF);
    const inv2C = 1 / (2 * sigmaC * sigmaC);
    const inv2F = 1 / (2 * sigmaF * sigmaF);
    const inv2R = 1 / (2 * sigmaR * sigmaR);
    const encodeOklab = this.floatTargets ? 0 : 1;

    gl.useProgram(this.bilateralProg);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, guideTex);
    gl.uniform1i(gl.getUniformLocation(this.bilateralProg, 'uGuideTex'), 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.dummyMaskTex);
    gl.uniform1i(gl.getUniformLocation(this.bilateralProg, 'uHorizTex'), 1);
    gl.uniform1i(gl.getUniformLocation(this.bilateralProg, 'uInputSrgb'), inputSrgb ? 1 : 0);
    gl.uniform1i(gl.getUniformLocation(this.bilateralProg, 'uOutputSrgb'), 0);
    gl.uniform1i(gl.getUniformLocation(this.bilateralProg, 'uEncodeOklab'), encodeOklab);
    gl.uniform1i(gl.getUniformLocation(this.bilateralProg, 'uMode'), 0);
    gl.uniform2f(gl.getUniformLocation(this.bilateralProg, 'uTexel'), 1 / w, 1 / h);
    gl.uniform2i(gl.getUniformLocation(this.bilateralProg, 'uHalf'), halfC, halfF);
    gl.uniform3f(gl.getUniformLocation(this.bilateralProg, 'uSigmas'), inv2C, inv2F, inv2R);
    gl.uniform4f(
      gl.getUniformLocation(this.bilateralProg, 'uParams'),
      strength / 100,
      depthProtect / 100,
      texturePreserve / 100,
      colorEven / 100,
    );

    // Pass 0: horizontal cross-bilateral -> horizSlot
    gl.bindFramebuffer(gl.FRAMEBUFFER, horizSlot.fbo);
    gl.viewport(0, 0, w, h);
    gl.drawArrays(gl.TRIANGLES, 0, 3);

    // Pass 1: vertical cross-bilateral + wrinkleReduce recombine -> dstFbo
    gl.bindFramebuffer(gl.FRAMEBUFFER, dstFbo);
    gl.viewport(0, 0, w, h);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, horizSlot.tex);
    gl.uniform1i(gl.getUniformLocation(this.bilateralProg, 'uOutputSrgb'), outputSrgb ? 1 : 0);
    gl.uniform1i(gl.getUniformLocation(this.bilateralProg, 'uMode'), 2);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  private drawContour(
    srcTex: WebGLTexture,
    dstFbo: WebGLFramebuffer,
    w: number,
    h: number,
    inputSrgb: boolean,
    outputSrgb: boolean,
    kernels: readonly WarpKernel[],
  ): void {
    const gl = this.gl;
    const longSide = Math.max(w, h);
    const sx = w / longSide;
    const sy = h / longSide;
    const count = Math.min(kernels.length, MAX_CONTOUR_KERNELS_PER_FACE);
    for (let i = 0; i < count; i++) {
      const k = kernels[i];
      const o = i * 4;
      this.contourABuf[o] = k.cx;
      this.contourABuf[o + 1] = k.cy;
      this.contourABuf[o + 2] = k.invRadius;
      this.contourABuf[o + 3] = k.isScale ? 1 : 0;
      this.contourBBuf[o] = k.dx;
      this.contourBBuf[o + 1] = k.dy;
      this.contourBBuf[o + 2] = k.k;
      this.contourBBuf[o + 3] = 0;
    }

    gl.bindFramebuffer(gl.FRAMEBUFFER, dstFbo);
    gl.viewport(0, 0, w, h);
    gl.useProgram(this.contourProg);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, srcTex);
    gl.uniform1i(gl.getUniformLocation(this.contourProg, 'uTex'), 0);
    gl.uniform2f(gl.getUniformLocation(this.contourProg, 'uSize'), w, h);
    gl.uniform2f(gl.getUniformLocation(this.contourProg, 'uAspectScale'), sx, sy);
    gl.uniform1i(gl.getUniformLocation(this.contourProg, 'uInputSrgb'), inputSrgb ? 1 : 0);
    gl.uniform1i(gl.getUniformLocation(this.contourProg, 'uOutputSrgb'), outputSrgb ? 1 : 0);
    gl.uniform1i(gl.getUniformLocation(this.contourProg, 'uKernelCount'), count);
    gl.uniform4fv(gl.getUniformLocation(this.contourProg, 'uKernelsA'), this.contourABuf);
    gl.uniform4fv(gl.getUniformLocation(this.contourProg, 'uKernelsB'), this.contourBBuf);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  private drawPortraitBokeh(
    srcTex: WebGLTexture,
    horizSlot: FboSlot | null,
    dstFbo: WebGLFramebuffer,
    w: number,
    h: number,
    inputSrgb: boolean,
    outputSrgb: boolean,
    parsed: ParsedPortraitBokeh,
  ): void {
    const gl = this.gl;
    if (this.bokehMatteKey !== parsed.matteKey) {
      gl.bindTexture(gl.TEXTURE_2D, this.bokehMatteTex);
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.R8,
        parsed.matteW,
        parsed.matteH,
        0,
        gl.RED,
        gl.UNSIGNED_BYTE,
        parsed.matteAlpha,
      );
      gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
      this.bokehMatteKey = parsed.matteKey;
    }

    const blurT = clamp(parsed.blur / 100, 0, 1);
    const expMult = Math.pow(2, parsed.bgExposure);
    const satFactor = Math.max(1 + parsed.bgSaturation / 100, 0);
    const sigma = bokehSigma(parsed.radius, w, h);
    const half = bokehHalfWidth(sigma);
    const inv2s2 = 1 / (2 * sigma * sigma);
    let normW = 0;
    for (let k = 0; k <= half; k++) {
      const wk = Math.exp(-(k * k) * inv2s2);
      normW += k === 0 ? wk : 2 * wk;
    }

    gl.useProgram(this.bokehProg);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, srcTex);
    gl.uniform1i(gl.getUniformLocation(this.bokehProg, 'uSrcTex'), 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, this.dummyMaskTex);
    gl.uniform1i(gl.getUniformLocation(this.bokehProg, 'uHorizTex'), 1);
    gl.activeTexture(gl.TEXTURE2);
    gl.bindTexture(gl.TEXTURE_2D, this.bokehMatteTex);
    gl.uniform1i(gl.getUniformLocation(this.bokehProg, 'uMatteTex'), 2);
    gl.uniform1i(gl.getUniformLocation(this.bokehProg, 'uInputSrgb'), inputSrgb ? 1 : 0);
    gl.uniform2f(gl.getUniformLocation(this.bokehProg, 'uTexel'), 1 / w, 1 / h);
    gl.uniform1i(gl.getUniformLocation(this.bokehProg, 'uHalf'), half);
    gl.uniform1f(gl.getUniformLocation(this.bokehProg, 'uInv2SigmaSq'), inv2s2);
    gl.uniform1f(gl.getUniformLocation(this.bokehProg, 'uInvNormW'), 1 / normW);
    gl.uniform4f(
      gl.getUniformLocation(this.bokehProg, 'uParams'),
      blurT,
      expMult,
      satFactor,
      parsed.edgeFeather,
    );

    if (horizSlot && blurT > 0) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, horizSlot.fbo);
      gl.viewport(0, 0, w, h);
      gl.uniform1i(gl.getUniformLocation(this.bokehProg, 'uOutputSrgb'), 0);
      gl.uniform1i(gl.getUniformLocation(this.bokehProg, 'uMode'), 0);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      gl.bindFramebuffer(gl.FRAMEBUFFER, dstFbo);
      gl.viewport(0, 0, w, h);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, horizSlot.tex);
      gl.uniform1i(gl.getUniformLocation(this.bokehProg, 'uOutputSrgb'), outputSrgb ? 1 : 0);
      gl.uniform1i(gl.getUniformLocation(this.bokehProg, 'uMode'), 1);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    } else {
      gl.bindFramebuffer(gl.FRAMEBUFFER, dstFbo);
      gl.viewport(0, 0, w, h);
      gl.uniform1i(gl.getUniformLocation(this.bokehProg, 'uOutputSrgb'), outputSrgb ? 1 : 0);
      gl.uniform1i(gl.getUniformLocation(this.bokehProg, 'uMode'), 2);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
  }

  private drawGeom(
    srcTex: WebGLTexture,
    dstFbo: WebGLFramebuffer | null,
    srcW: number,
    srcH: number,
    dstW: number,
    dstH: number,
    mode: number,
    crop: [number, number, number, number],
    inputSrgb: boolean,
    outputSrgb: boolean,
    flipY: boolean,
    overlayTex: WebGLTexture | null,
    overlayStyle: number,
  ): void {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, dstFbo);
    gl.viewport(0, 0, dstW, dstH);
    gl.useProgram(this.geomProg);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, srcTex);
    gl.uniform1i(gl.getUniformLocation(this.geomProg, 'uTex'), 0);
    gl.activeTexture(gl.TEXTURE1);
    gl.bindTexture(gl.TEXTURE_2D, overlayTex ?? this.dummyMaskTex);
    gl.uniform1i(gl.getUniformLocation(this.geomProg, 'uOverlayTex'), 1);
    gl.uniform1i(gl.getUniformLocation(this.geomProg, 'uInputSrgb'), inputSrgb ? 1 : 0);
    gl.uniform1i(gl.getUniformLocation(this.geomProg, 'uOutputSrgb'), outputSrgb ? 1 : 0);
    gl.uniform1i(gl.getUniformLocation(this.geomProg, 'uMode'), mode);
    gl.uniform2f(gl.getUniformLocation(this.geomProg, 'uSrcSize'), srcW, srcH);
    gl.uniform2f(gl.getUniformLocation(this.geomProg, 'uDstSize'), dstW, dstH);
    gl.uniform4f(gl.getUniformLocation(this.geomProg, 'uCrop'), crop[0], crop[1], crop[2], crop[3]);
    gl.uniform1i(gl.getUniformLocation(this.geomProg, 'uFlipY'), flipY ? 1 : 0);
    gl.uniform1i(gl.getUniformLocation(this.geomProg, 'uOverlayStyle'), overlayStyle);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  private ensureColorSlot(index: number, width: number, height: number): FboSlot {
    const existing = this.slots[index];
    if (existing && existing.width === width && existing.height === height) return existing;
    const gl = this.gl;
    if (existing) {
      gl.deleteFramebuffer(existing.fbo);
      gl.deleteTexture(existing.tex);
    }
    const tex = gl.createTexture();
    const fbo = gl.createFramebuffer();
    if (!tex || !fbo) throw new Error('WebGL2 FBO allocation failed');
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    if (this.floatTargets) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, width, height, 0, gl.RGBA, gl.HALF_FLOAT, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
        this.floatTargets = false;
        gl.texImage2D(
          gl.TEXTURE_2D,
          0,
          gl.RGBA8,
          width,
          height,
          0,
          gl.RGBA,
          gl.UNSIGNED_BYTE,
          null,
        );
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      }
    } else {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, width, height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    }
    const slot: FboSlot = { fbo, tex, width, height };
    this.slots[index] = slot;
    return slot;
  }

  private ensureMaskSlot(index: number, width: number, height: number): FboSlot {
    const existing = this.maskSlots[index];
    if (existing && existing.width === width && existing.height === height) return existing;
    const gl = this.gl;
    if (existing) {
      gl.deleteFramebuffer(existing.fbo);
      gl.deleteTexture(existing.tex);
    }
    const tex = gl.createTexture();
    const fbo = gl.createFramebuffer();
    if (!tex || !fbo) throw new Error('WebGL2 mask FBO allocation failed');
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    if (this.floatMaskTargets) {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R16F, width, height, 0, gl.RED, gl.HALF_FLOAT, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      if (gl.checkFramebufferStatus(gl.FRAMEBUFFER) !== gl.FRAMEBUFFER_COMPLETE) {
        this.floatMaskTargets = false;
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, width, height, 0, gl.RED, gl.UNSIGNED_BYTE, null);
        gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      }
    } else {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.R8, width, height, 0, gl.RED, gl.UNSIGNED_BYTE, null);
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    }
    const slot: FboSlot = { fbo, tex, width, height };
    this.maskSlots[index] = slot;
    return slot;
  }
}

function packRangeBand(
  band: { readonly min: number | null; readonly max: number | null } | null,
): [number, number, number, number] {
  if (!band) return [0, 0, 0, 0];
  return [band.min !== null ? 1 : 0, band.min ?? 0, band.max !== null ? 1 : 0, band.max ?? 0];
}

/**
 * Splits `spots` into minimal sequential batches where no spot's target or source+ring overlaps
 * any earlier spot's modified target disk in the same batch (exact parity with sequential Rust).
 */
function batchSpotHealEntries(
  spots: readonly ParsedSpotHealEntry[],
  w: number,
  h: number,
  maxPerBatch: number,
): ParsedSpotHealEntry[][] {
  const longSide = Math.max(w, h);
  const sx = w / longSide;
  const sy = h / longSide;
  const margin = 2 / longSide;
  const batches: ParsedSpotHealEntry[][] = [];
  let cur: ParsedSpotHealEntry[] = [];

  for (const cand of spots) {
    const cTx = cand.target[0] * sx;
    const cTy = cand.target[1] * sy;
    const cSx = cand.source[0] * sx;
    const cSy = cand.source[1] * sy;
    const cRing = SPOT_RING_RADIUS_SCALE * cand.radius;

    const conflicts =
      cur.length >= maxPerBatch ||
      cur.some((prev) => {
        const pTx = prev.target[0] * sx;
        const pTy = prev.target[1] * sy;
        const limit = cRing + prev.radius + margin;
        return (
          Math.hypot(cTx - pTx, cTy - pTy) <= limit || Math.hypot(cSx - pTx, cSy - pTy) <= limit
        );
      });

    if (conflicts && cur.length > 0) {
      batches.push(cur);
      cur = [cand];
    } else {
      cur.push(cand);
    }
  }
  if (cur.length > 0) batches.push(cur);
  return batches;
}

function create1x1Tex(
  gl: WebGL2RenderingContext,
  internalFormat: number,
  format: number,
  data: Uint8Array,
): WebGLTexture {
  const tex = gl.createTexture();
  if (!tex) throw new Error('WebGL2 texture creation failed');
  gl.bindTexture(gl.TEXTURE_2D, tex);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texImage2D(gl.TEXTURE_2D, 0, internalFormat, 1, 1, 0, format, gl.UNSIGNED_BYTE, data);
  return tex;
}

interface PointUniforms {
  code: number;
  p0: [number, number, number, number];
  p1?: [number, number, number, number];
  p2?: [number, number, number, number];
  curveTex?: Uint8Array;
}

function buildPointUniforms(op: EditOp): PointUniforms | null {
  const p = op.params ?? {};
  switch (op.op) {
    case 'whiteBalance': {
      const t = numParam(p, 'temperature');
      const m = numParam(p, 'tint');
      if (t === 0 && m === 0) return null;
      const [r, g, b] = whiteBalanceGains(t, m);
      return { code: 1, p0: [r, g, b, 0] };
    }
    case 'exposure': {
      const ev = numParam(p, 'ev');
      return ev === 0 ? null : { code: 2, p0: [Math.pow(2, ev), 0, 0, 0] };
    }
    case 'brightness': {
      const v = numParam(p, 'value');
      return v === 0 ? null : { code: 3, p0: [v / 100, 0, 0, 0] };
    }
    case 'contrast': {
      const v = numParam(p, 'value');
      if (v === 0) return null;
      const k = Math.tan((Math.PI / 4) * (1 + CONTRAST_SCALE * (v / 100)));
      return { code: 4, p0: [k, 0, 0, 0] };
    }
    case 'highlights': {
      const v = numParam(p, 'value');
      return v === 0 ? null : { code: 5, p0: [v * HIGHLIGHTS_EV_PER_UNIT, 0, 0, 0] };
    }
    case 'shadows': {
      const v = numParam(p, 'value');
      return v === 0 ? null : { code: 6, p0: [v * SHADOWS_EV_PER_UNIT, 0, 0, 0] };
    }
    case 'whites': {
      const v = numParam(p, 'value');
      return v === 0 ? null : { code: 7, p0: [v * WHITES_EV_PER_UNIT, 0, 0, 0] };
    }
    case 'blacks': {
      const v = numParam(p, 'value');
      return v === 0 ? null : { code: 8, p0: [(v / 100) * BLACKS_SHIFT, 0, 0, 0] };
    }
    case 'curves': {
      const curveTex = buildCombinedCurveTexture(p);
      return curveTex ? { code: 9, p0: [0, 0, 0, 0], curveTex } : null;
    }
    case 'saturation': {
      const v = numParam(p, 'value');
      return v === 0 ? null : { code: 10, p0: [1 + v / 100, 0, 0, 0] };
    }
    case 'vibrance': {
      const v = numParam(p, 'value');
      return v === 0 ? null : { code: 11, p0: [v / 100, 0, 0, 0] };
    }
    case 'monochrome': {
      const r = numParam(p, 'red', DEFAULT_MONO_RED);
      const g = numParam(p, 'green', DEFAULT_MONO_GREEN);
      const b = numParam(p, 'blue', DEFAULT_MONO_BLUE);
      const sum = r + g + b;
      if (!Number.isFinite(sum) || sum <= 0) return null;
      return { code: 12, p0: [r / sum, g / sum, b / sum, 0] };
    }
    case 'neutralize': {
      const yellowReduce = numParam(p, 'yellowReduce', 0);
      const redReduce = numParam(p, 'redReduce', 0);
      const floorB = numParam(p, 'floorB', 0);
      const warmthPreserve = numParam(p, 'warmthPreserve', DEFAULT_NEUTRALIZE_WARMTH_PRESERVE);
      const lift = numParam(p, 'lift', 0);
      if (yellowReduce === 0 && redReduce === 0 && lift === 0) return null;
      return {
        code: 13,
        p0: [
          (yellowReduce / 100) * NEUTRALIZE_YELLOW_SCALE,
          (redReduce / 100) * NEUTRALIZE_RED_SCALE,
          floorB * (warmthPreserve / 100),
          (lift / 100) * NEUTRALIZE_LIFT_SCALE,
        ],
      };
    }
    case 'skinTone': {
      const uniformity = clamp(numParam(p, 'uniformity', 0), 0, 100);
      const rednessReduce = clamp(numParam(p, 'rednessReduce', 0), 0, 100);
      if (uniformity === 0 && rednessReduce === 0) return null;
      const targetHueRad = clamp(
        numParam(p, 'targetHueRad', DEFAULT_SKIN_TONE_TARGET_HUE_RAD),
        -3.1416,
        3.1416,
      );
      const targetChroma = clamp(
        numParam(p, 'targetChroma', DEFAULT_SKIN_TONE_TARGET_CHROMA),
        0,
        0.25,
      );
      const hueShift = clamp(numParam(p, 'hueShift', 0), -30, 30);
      const protectLips = p['protectLips'] !== false;
      const thetaStar = targetHueRad + (hueShift * Math.PI) / 180;
      const aRef = targetChroma * Math.cos(thetaStar);
      return {
        code: 14,
        p0: [
          (uniformity / 100) * SKIN_TONE_UNIFORMITY_SCALE,
          (rednessReduce / 100) * SKIN_TONE_REDNESS_SCALE,
          thetaStar,
          aRef,
        ],
        p1: [protectLips ? 1 : 0, 0, 0, 0],
      };
    }
    case 'colorGrading': {
      const cg = prepareColorGrading(p);
      if (!cg) return null;
      return {
        code: 15,
        p0: [cg.aS, cg.bS, cg.dlS, cg.aM],
        p1: [cg.bM, cg.dlM, cg.aH, cg.bH],
        p2: [cg.dlH, cg.sLo, cg.mid, cg.hHi],
      };
    }
    default:
      return null;
  }
}

function compileShader(gl: WebGL2RenderingContext, type: number, src: string): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error('WebGL2 shader creation failed');
  gl.shaderSource(shader, src);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(shader) ?? 'unknown shader error';
    gl.deleteShader(shader);
    throw new Error(info);
  }
  return shader;
}

function compileProgram(gl: WebGL2RenderingContext, vert: string, frag: string): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vert);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, frag);
  const prog = gl.createProgram();
  if (!prog) {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    throw new Error('WebGL2 program creation failed');
  }
  gl.attachShader(prog, vs);
  gl.attachShader(prog, fs);
  gl.linkProgram(prog);
  gl.deleteShader(vs);
  gl.deleteShader(fs);
  if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
    const info = gl.getProgramInfoLog(prog) ?? 'unknown link error';
    gl.deleteProgram(prog);
    throw new Error(info);
  }
  return prog;
}

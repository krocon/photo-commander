/**
 * WebGL2 live rendering pipeline (`A54`): uploads the unedited working image (`1600u`/`2560u`)
 * once into a GPU texture and executes the ordered `EditOp[]` action chain using ping-pong
 * framebuffers (RGBA16F when `EXT_color_buffer_float` is available, else RGBA8) for 60 fps
 * editing with zero server roundtrips.
 *
 * Formulas and constants mirror `src-tauri/src/image/edit/` and `edit-math.ts` verbatim.
 */
import type { EditOp } from '../../core/sidecar/sidecar.models';
import {
  BLACKS_HI,
  BLACKS_LO,
  BLACKS_SHIFT,
  BRIGHTNESS_BELL,
  BRIGHTNESS_SHIFT,
  buildCombinedCurveTexture,
  computeCropBounds,
  CONTRAST_SCALE,
  CURVE_LUT_LEN,
  DEFAULT_MONO_BLUE,
  DEFAULT_MONO_GREEN,
  DEFAULT_MONO_RED,
  effectiveSharpenSigma,
  gaussianHalfKernel,
  HIGHLIGHTS_EV_PER_UNIT,
  HIGHLIGHTS_HI,
  HIGHLIGHTS_LO,
  LUMA_B,
  LUMA_G,
  LUMA_R,
  SHADOWS_EV_PER_UNIT,
  SHADOWS_HI,
  SHADOWS_LO,
  SHARPEN_MAX_STRENGTH,
  VIBRANCE_SKIN_EDGE,
  VIBRANCE_SKIN_PROTECT,
  whiteBalanceGains,
  WHITES_EV_PER_UNIT,
  WHITES_HI,
  WHITES_LO,
} from './edit-math';

export interface RenderedSize {
  readonly width: number;
  readonly height: number;
}

/** Formats a JS number as a valid GLSL ES 3.00 float literal (always includes a decimal point). */
export function glslFloat(n: number): string {
  const s = String(n);
  return s.includes('.') || s.includes('e') || s.includes('E') ? s : `${s}.0`;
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
`;

// Point-wise single-op shader (opType dispatched by uniform, operating in linear RGB).
// Input/output textures are encoded as linear RGB when uFloatTarget==1, or sRGB when uFloatTarget==0.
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
${COMMON_GLSL}

void main() {
  vec3 c = texture(uTex, vUv).rgb;
  if (uInputSrgb == 1) c = srgbToLinear(c);

  if (uOp == 1) {
    // whiteBalance: uP0.rgb = normalized gains
    c = max(c * uP0.rgb, vec3(0.0));
  } else if (uOp == 2) {
    // exposure: uP0.x = 2^ev
    c = max(c * uP0.x, vec3(0.0));
  } else if (uOp == 3) {
    // brightness: uP0.x = value / 100
    vec3 v = linearToSrgb(c);
    vec3 u = 2.0 * v - 1.0;
    vec3 bell = 1.0 - u * u;
    c = srgbToLinear(clamp(v + ${glslFloat(BRIGHTNESS_BELL)} * uP0.x * bell + ${glslFloat(BRIGHTNESS_SHIFT)} * uP0.x, 0.0, 1.0));
  } else if (uOp == 4) {
    // contrast: uP0.x = tan(...)
    vec3 v = linearToSrgb(c);
    c = srgbToLinear(clamp((v - 0.5) * uP0.x + 0.5, 0.0, 1.0));
  } else if (uOp == 5) {
    // highlights: uP0.x = value * 0.015
    float yp = linearToSrgbCh(luma(c));
    float w = smoothstep(${glslFloat(HIGHLIGHTS_LO)}, ${glslFloat(HIGHLIGHTS_HI)}, yp);
    c = max(c * exp2(w * uP0.x), vec3(0.0));
  } else if (uOp == 6) {
    // shadows: uP0.x = value * 0.015
    float yp = linearToSrgbCh(luma(c));
    float w = 1.0 - smoothstep(${glslFloat(SHADOWS_LO)}, ${glslFloat(SHADOWS_HI)}, yp);
    c = max(c * exp2(w * uP0.x), vec3(0.0));
  } else if (uOp == 7) {
    // whites: uP0.x = value * 0.008
    float yp = linearToSrgbCh(luma(c));
    float w = smoothstep(${glslFloat(WHITES_LO)}, ${glslFloat(WHITES_HI)}, yp);
    c = max(c * exp2(w * uP0.x), vec3(0.0));
  } else if (uOp == 8) {
    // blacks: uP0.x = (value / 100) * 0.15
    float yp = linearToSrgbCh(luma(c));
    float w = 1.0 - smoothstep(${glslFloat(BLACKS_LO)}, ${glslFloat(BLACKS_HI)}, yp);
    float shift = w * uP0.x;
    if (c.r <= 1.0) c.r = srgbToLinearCh(clamp(linearToSrgbCh(c.r) + shift, 0.0, 1.0));
    if (c.g <= 1.0) c.g = srgbToLinearCh(clamp(linearToSrgbCh(c.g) + shift, 0.0, 1.0));
    if (c.b <= 1.0) c.b = srgbToLinearCh(clamp(linearToSrgbCh(c.b) + shift, 0.0, 1.0));
  } else if (uOp == 9) {
    // curves: uCurveLut holds combined master + R/G/B in RGBA8 (1024x1)
    vec3 s = linearToSrgb(c);
    float r = texture(uCurveLut, vec2((s.r * ${glslFloat(CURVE_LUT_LEN - 1)} + 0.5) / ${glslFloat(CURVE_LUT_LEN)}, 0.5)).r;
    float g = texture(uCurveLut, vec2((s.g * ${glslFloat(CURVE_LUT_LEN - 1)} + 0.5) / ${glslFloat(CURVE_LUT_LEN)}, 0.5)).g;
    float b = texture(uCurveLut, vec2((s.b * ${glslFloat(CURVE_LUT_LEN - 1)} + 0.5) / ${glslFloat(CURVE_LUT_LEN)}, 0.5)).b;
    c = srgbToLinear(vec3(r, g, b));
  } else if (uOp == 10) {
    // saturation: uP0.x = 1 + value / 100
    float y = luma(c);
    c = max(vec3(y) + (c - vec3(y)) * uP0.x, vec3(0.0));
  } else if (uOp == 11) {
    // vibrance: uP0.x = value / 100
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
    // monochrome: uP0.rgb = normalized weights
    vec3 s = linearToSrgb(c);
    float y = clamp(dot(uP0.rgb, s), 0.0, 1.0);
    c = vec3(srgbToLinearCh(y));
  }

  if (uOutputSrgb == 1) c = linearToSrgb(c);
  outColor = vec4(c, 1.0);
}
`;

// Geometry shader: rotate (90/180/270), flip (H/V), crop + straighten angle, or plain blit.
const GEOM_FRAG_SRC = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 outColor;
uniform sampler2D uTex;
uniform int uInputSrgb;
uniform int uOutputSrgb;
uniform int uMode; // 0=blit, 1=rot90, 2=rot180, 3=rot270, 4=flip, 5=crop
uniform vec2 uSrcSize;
uniform vec2 uDstSize;
uniform vec4 uCrop; // (x0, y0, cosT, sinT) or (flipH, flipV, 0, 0)
uniform int uFlipY; // 1 when presenting to screen (WebGL origin bottom-left vs image top-left)
${COMMON_GLSL}

void main() {
  vec2 uv = vUv;
  if (uFlipY == 1) uv.y = 1.0 - uv.y;
  vec2 sampleUv = uv;

  if (uMode == 1) {
    // 90 deg CW: (dx, dy) <- (dy, h - 1 - dx)
    sampleUv = vec2(uv.y, 1.0 - uv.x);
  } else if (uMode == 2) {
    sampleUv = vec2(1.0 - uv.x, 1.0 - uv.y);
  } else if (uMode == 3) {
    // 270 deg CW: (dx, dy) <- (w - 1 - dy, dx)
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
uniform int uPass; // 0 = horiz blur of luma stored in alpha, 1 = vertical blur + unsharp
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

/** Exported for unit-test static validation of GLSL ES 3.00 syntax. */
export const GLSL_SHADERS = {
  vert: VERT_SRC,
  point: POINT_FRAG_SRC,
  geom: GEOM_FRAG_SRC,
  sharpen: SHARPEN_FRAG_SRC,
} as const;

interface FboSlot {
  fbo: WebGLFramebuffer;
  tex: WebGLTexture;
  width: number;
  height: number;
}

function numParam(p: Record<string, unknown>, key: string, fallback = 0): number {
  const v = p[key];
  return typeof v === 'number' && Number.isFinite(v) ? v : fallback;
}

/**
 * WebGL2 live photo renderer. Call `setSource(img)` once per photo, then `render(ops)` on every
 * slider/curve change. Always call `dispose()` on destroy.
 */
export class GlEditPipeline {
  private readonly gl: WebGL2RenderingContext;
  private floatTargets: boolean;
  private readonly pointProg: WebGLProgram;
  private readonly geomProg: WebGLProgram;
  private readonly sharpenProg: WebGLProgram;
  private readonly vao: WebGLVertexArrayObject;
  private readonly curveTex: WebGLTexture;
  private srcTex: WebGLTexture | null = null;
  private srcWidth = 0;
  private srcHeight = 0;
  private slots: [FboSlot | null, FboSlot | null] = [null, null];
  private lost = false;
  private readonly onLost: (e: Event) => void;

  private constructor(
    readonly canvas: HTMLCanvasElement,
    gl: WebGL2RenderingContext,
    onContextLost?: () => void,
  ) {
    this.gl = gl;
    this.floatTargets = gl.getExtension('EXT_color_buffer_float') !== null;
    if (this.floatTargets) {
      gl.getExtension('OES_texture_float_linear');
    }
    this.pointProg = compileProgram(gl, VERT_SRC, POINT_FRAG_SRC);
    this.geomProg = compileProgram(gl, VERT_SRC, GEOM_FRAG_SRC);
    this.sharpenProg = compileProgram(gl, VERT_SRC, SHARPEN_FRAG_SRC);
    const vao = gl.createVertexArray();
    if (!vao) throw new Error('WebGL2 VAO creation failed');
    this.vao = vao;
    const curveTex = gl.createTexture();
    if (!curveTex) throw new Error('WebGL2 curve texture failed');
    this.curveTex = curveTex;
    gl.bindTexture(gl.TEXTURE_2D, curveTex);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.texImage2D(
      gl.TEXTURE_2D,
      0,
      gl.RGBA8,
      1,
      1,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      new Uint8Array([0, 0, 0, 255]),
    );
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

  render(ops: readonly EditOp[]): RenderedSize | null {
    if (this.isLost() || !this.srcTex || this.srcWidth <= 0 || this.srcHeight <= 0) return null;
    const gl = this.gl;
    gl.bindVertexArray(this.vao);

    let curTex = this.srcTex;
    let curW = this.srcWidth;
    let curH = this.srcHeight;
    let curIsSrgb = true;
    let slotIdx = 0;

    const targetIsSrgb = !this.floatTargets;

    const nextSlot = (w: number, h: number): FboSlot => {
      const idx = slotIdx;
      slotIdx = 1 - slotIdx;
      return this.ensureSlot(idx, w, h);
    };

    for (const op of ops) {
      if (!op.enabled) continue;
      const p = op.params ?? {};

      // Point ops
      const pointSpec = buildPointUniforms(op);
      if (pointSpec) {
        const dst = nextSlot(curW, curH);
        gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fbo);
        gl.viewport(0, 0, curW, curH);
        gl.useProgram(this.pointProg);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, curTex);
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
        gl.uniform1i(gl.getUniformLocation(this.pointProg, 'uInputSrgb'), curIsSrgb ? 1 : 0);
        gl.uniform1i(gl.getUniformLocation(this.pointProg, 'uOutputSrgb'), targetIsSrgb ? 1 : 0);
        gl.uniform1i(gl.getUniformLocation(this.pointProg, 'uOp'), pointSpec.code);
        gl.uniform4f(
          gl.getUniformLocation(this.pointProg, 'uP0'),
          pointSpec.p0[0],
          pointSpec.p0[1],
          pointSpec.p0[2],
          pointSpec.p0[3],
        );
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        curTex = dst.tex;
        curIsSrgb = targetIsSrgb;
        continue;
      }

      if (op.op === 'rotate') {
        const deg = numParam(p, 'degrees');
        const mode = deg === 90 ? 1 : deg === 180 ? 2 : deg === 270 ? 3 : 0;
        if (mode === 0) continue;
        const outW = mode === 2 ? curW : curH;
        const outH = mode === 2 ? curH : curW;
        const dst = nextSlot(outW, outH);
        this.drawGeom(
          curTex,
          dst.fbo,
          curW,
          curH,
          outW,
          outH,
          mode,
          [0, 0, 0, 0],
          curIsSrgb,
          targetIsSrgb,
          false,
        );
        curTex = dst.tex;
        curW = outW;
        curH = outH;
        curIsSrgb = targetIsSrgb;
        continue;
      }

      if (op.op === 'flip') {
        const fh = Boolean(p['horizontal']);
        const fv = Boolean(p['vertical']);
        if (!fh && !fv) continue;
        const dst = nextSlot(curW, curH);
        this.drawGeom(
          curTex,
          dst.fbo,
          curW,
          curH,
          curW,
          curH,
          4,
          [fh ? 1 : 0, fv ? 1 : 0, 0, 0],
          curIsSrgb,
          targetIsSrgb,
          false,
        );
        curTex = dst.tex;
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
        const dst = nextSlot(bounds.width, bounds.height);
        this.drawGeom(
          curTex,
          dst.fbo,
          curW,
          curH,
          bounds.width,
          bounds.height,
          5,
          [bounds.x0, bounds.y0, Math.cos(theta), Math.sin(theta)],
          curIsSrgb,
          targetIsSrgb,
          false,
        );
        curTex = dst.tex;
        curW = bounds.width;
        curH = bounds.height;
        curIsSrgb = targetIsSrgb;
        continue;
      }

      if (op.op === 'sharpen') {
        const amount = numParam(p, 'amount', 0);
        const radius = numParam(p, 'radius', 1);
        if (amount <= 0) continue;
        const sigma = effectiveSharpenSigma(radius, curW, curH);
        const kernel = gaussianHalfKernel(sigma);
        const half = Math.min(kernel.length - 1, 48);
        const padded = new Float32Array(49);
        padded.set(kernel.subarray(0, half + 1));
        const strength = (amount / 100) * SHARPEN_MAX_STRENGTH;

        const mid = nextSlot(curW, curH);
        gl.bindFramebuffer(gl.FRAMEBUFFER, mid.fbo);
        gl.viewport(0, 0, curW, curH);
        gl.useProgram(this.sharpenProg);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, curTex);
        gl.uniform1i(gl.getUniformLocation(this.sharpenProg, 'uTex'), 0);
        gl.uniform1i(gl.getUniformLocation(this.sharpenProg, 'uInputSrgb'), curIsSrgb ? 1 : 0);
        gl.uniform1i(gl.getUniformLocation(this.sharpenProg, 'uOutputSrgb'), 0);
        gl.uniform1i(gl.getUniformLocation(this.sharpenProg, 'uPass'), 0);
        gl.uniform2f(gl.getUniformLocation(this.sharpenProg, 'uTexel'), 1 / curW, 1 / curH);
        gl.uniform1i(gl.getUniformLocation(this.sharpenProg, 'uHalf'), half);
        gl.uniform1fv(gl.getUniformLocation(this.sharpenProg, 'uWeights'), padded);
        gl.uniform1f(gl.getUniformLocation(this.sharpenProg, 'uStrength'), strength);
        gl.drawArrays(gl.TRIANGLES, 0, 3);

        const dst = nextSlot(curW, curH);
        gl.bindFramebuffer(gl.FRAMEBUFFER, dst.fbo);
        gl.viewport(0, 0, curW, curH);
        gl.activeTexture(gl.TEXTURE0);
        gl.bindTexture(gl.TEXTURE_2D, mid.tex);
        gl.uniform1i(gl.getUniformLocation(this.sharpenProg, 'uInputSrgb'), 0);
        gl.uniform1i(gl.getUniformLocation(this.sharpenProg, 'uOutputSrgb'), targetIsSrgb ? 1 : 0);
        gl.uniform1i(gl.getUniformLocation(this.sharpenProg, 'uPass'), 1);
        gl.drawArrays(gl.TRIANGLES, 0, 3);
        curTex = dst.tex;
        curIsSrgb = targetIsSrgb;
      }
    }

    // Final presentation blit to canvas (sRGB, Y-flipped to image coordinates)
    if (this.canvas.width !== curW || this.canvas.height !== curH) {
      this.canvas.width = curW;
      this.canvas.height = curH;
    }
    this.drawGeom(curTex, null, curW, curH, curW, curH, 0, [0, 0, 0, 0], curIsSrgb, true, true);
    gl.bindVertexArray(null);
    return { width: curW, height: curH };
  }

  dispose(): void {
    const gl = this.gl;
    this.canvas.removeEventListener('webglcontextlost', this.onLost);
    if (this.srcTex) gl.deleteTexture(this.srcTex);
    this.srcTex = null;
    for (let i = 0; i < 2; i++) {
      const slot = this.slots[i];
      if (slot) {
        gl.deleteFramebuffer(slot.fbo);
        gl.deleteTexture(slot.tex);
        this.slots[i] = null;
      }
    }
    gl.deleteTexture(this.curveTex);
    gl.deleteVertexArray(this.vao);
    gl.deleteProgram(this.pointProg);
    gl.deleteProgram(this.geomProg);
    gl.deleteProgram(this.sharpenProg);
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
  ): void {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, dstFbo);
    gl.viewport(0, 0, dstW, dstH);
    gl.useProgram(this.geomProg);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, srcTex);
    gl.uniform1i(gl.getUniformLocation(this.geomProg, 'uTex'), 0);
    gl.uniform1i(gl.getUniformLocation(this.geomProg, 'uInputSrgb'), inputSrgb ? 1 : 0);
    gl.uniform1i(gl.getUniformLocation(this.geomProg, 'uOutputSrgb'), outputSrgb ? 1 : 0);
    gl.uniform1i(gl.getUniformLocation(this.geomProg, 'uMode'), mode);
    gl.uniform2f(gl.getUniformLocation(this.geomProg, 'uSrcSize'), srcW, srcH);
    gl.uniform2f(gl.getUniformLocation(this.geomProg, 'uDstSize'), dstW, dstH);
    gl.uniform4f(gl.getUniformLocation(this.geomProg, 'uCrop'), crop[0], crop[1], crop[2], crop[3]);
    gl.uniform1i(gl.getUniformLocation(this.geomProg, 'uFlipY'), flipY ? 1 : 0);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }

  private ensureSlot(index: number, width: number, height: number): FboSlot {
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
}

interface PointUniforms {
  code: number;
  p0: [number, number, number, number];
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

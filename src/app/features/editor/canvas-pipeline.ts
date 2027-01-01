/**
 * Canvas2D fallback renderer + unified `LiveEditPipeline` facade (`A54`): uses WebGL2 when
 * available and falls back automatically to `edit-math.ts` on Canvas2D (e.g. headless browsers,
 * jsdom tests, or WebGL context loss).
 */
import type { EditOp } from '../../core/sidecar/sidecar.models';
import {
  applyOps,
  MaskOverlayOptions,
  workingFromRgba8,
  WorkingRgb,
  workingToRgba8,
} from './edit-math';
import { GlEditPipeline, RenderedSize } from './gl-pipeline';

/** Maximum working edge for CPU Canvas2D fallback so slider drags stay responsive. */
const FALLBACK_MAX_SIDE = 1024;
/** Downsample width for live histogram sampling. */
const HISTOGRAM_SAMPLE_SIDE = 256;

export interface LiveEditPipeline {
  readonly backend: 'webgl2' | 'canvas2d';
  setSource(image: HTMLImageElement | HTMLCanvasElement): RenderedSize;
  render(ops: readonly EditOp[], overlay?: MaskOverlayOptions | null): RenderedSize | null;
  sampleHistogramRgba(): Uint8ClampedArray | null;
  dispose(): void;
}

export class CanvasEditPipeline implements LiveEditPipeline {
  readonly backend = 'canvas2d' as const;
  private source: WorkingRgb | null = null;
  private lastRgba: Uint8ClampedArray | null = null;

  constructor(
    private readonly canvas: HTMLCanvasElement,
    private readonly doc: Document,
  ) {}

  setSource(image: HTMLImageElement | HTMLCanvasElement): RenderedSize {
    const naturalW = image instanceof HTMLImageElement ? image.naturalWidth : image.width;
    const naturalH = image instanceof HTMLImageElement ? image.naturalHeight : image.height;
    const longSide = Math.max(naturalW, naturalH);
    const scale = longSide > FALLBACK_MAX_SIDE ? FALLBACK_MAX_SIDE / longSide : 1;
    const width = Math.max(1, Math.round(naturalW * scale));
    const height = Math.max(1, Math.round(naturalH * scale));
    const tmp = this.doc.createElement('canvas');
    tmp.width = width;
    tmp.height = height;
    const ctx = tmp.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      this.source = null;
      return { width: naturalW, height: naturalH };
    }
    ctx.drawImage(image, 0, 0, width, height);
    const imgData = ctx.getImageData(0, 0, width, height);
    this.source = workingFromRgba8(width, height, imgData.data);
    return { width, height };
  }

  render(ops: readonly EditOp[], overlay?: MaskOverlayOptions | null): RenderedSize | null {
    if (!this.source) return null;
    const ctx = this.canvas.getContext('2d');
    if (!ctx) return null;
    const edited = applyOps(this.source, ops, 'fast', overlay);
    const rgba = workingToRgba8(edited);
    this.lastRgba = rgba;
    if (this.canvas.width !== edited.width || this.canvas.height !== edited.height) {
      this.canvas.width = edited.width;
      this.canvas.height = edited.height;
    }
    const imgData = ctx.createImageData(edited.width, edited.height);
    imgData.data.set(rgba);
    ctx.putImageData(imgData, 0, 0);
    return { width: edited.width, height: edited.height };
  }

  sampleHistogramRgba(): Uint8ClampedArray | null {
    return this.lastRgba;
  }

  dispose(): void {
    this.source = null;
    this.lastRgba = null;
  }
}

class GlWrapperPipeline implements LiveEditPipeline {
  readonly backend = 'webgl2' as const;
  private histCanvas: HTMLCanvasElement | null = null;

  constructor(
    private readonly gl: GlEditPipeline,
    private readonly doc: Document,
  ) {}

  setSource(image: HTMLImageElement | HTMLCanvasElement): RenderedSize {
    return this.gl.setSource(image);
  }

  render(ops: readonly EditOp[], overlay?: MaskOverlayOptions | null): RenderedSize | null {
    return this.gl.render(ops, overlay);
  }

  sampleHistogramRgba(): Uint8ClampedArray | null {
    try {
      const src = this.gl.canvas;
      if (src.width <= 0 || src.height <= 0) return null;
      const longSide = Math.max(src.width, src.height);
      const scale = longSide > HISTOGRAM_SAMPLE_SIDE ? HISTOGRAM_SAMPLE_SIDE / longSide : 1;
      const w = Math.max(1, Math.round(src.width * scale));
      const h = Math.max(1, Math.round(src.height * scale));
      if (!this.histCanvas) this.histCanvas = this.doc.createElement('canvas');
      this.histCanvas.width = w;
      this.histCanvas.height = h;
      const ctx = this.histCanvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return null;
      ctx.drawImage(src, 0, 0, w, h);
      return ctx.getImageData(0, 0, w, h).data;
    } catch {
      return null;
    }
  }

  dispose(): void {
    this.gl.dispose();
    this.histCanvas = null;
  }
}

/**
 * Probes WebGL2 + shader compilation on a throwaway 1×1 canvas first so the display `canvas` is
 * never permanently locked to a failed WebGL2 context before falling back to Canvas2D.
 */
function canUseWebGl2(doc: Document): boolean {
  const probe = doc.createElement('canvas');
  probe.width = 1;
  probe.height = 1;
  const gl = GlEditPipeline.create(probe);
  if (!gl) return false;
  gl.dispose();
  return true;
}

/** Creates a WebGL2 pipeline when available, otherwise falls back to Canvas2D. */
export function createLiveEditPipeline(
  canvas: HTMLCanvasElement,
  doc: Document,
  onContextLost?: () => void,
): LiveEditPipeline {
  if (canUseWebGl2(doc)) {
    const gl = GlEditPipeline.create(canvas, onContextLost);
    if (gl) return new GlWrapperPipeline(gl, doc);
  }
  return new CanvasEditPipeline(canvas, doc);
}

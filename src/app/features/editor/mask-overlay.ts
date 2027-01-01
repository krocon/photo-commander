import { DOCUMENT } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  ElementRef,
  inject,
  input,
  signal,
  viewChild,
} from '@angular/core';
import type {
  MaskBrushShape,
  MaskLinearShape,
  MaskRadialShape,
  MaskShape,
} from '../../core/sidecar/sidecar.models';
import { nextMaskShapeId, readMaskShapes } from './action-chain.logic';
import type { ImageDimensions } from './crop-overlay';
import { clamp } from './edit-math';
import { EDITOR_TEXTS } from './editor-texts';
import { EditorStore } from './editor.store';

const MAX_BRUSH_STROKE_POINTS = 256;

type HandleDragKind =
  | { readonly kind: 'radialCenter'; readonly shapeId: string }
  | { readonly kind: 'radialRx'; readonly shapeId: string; readonly shape: MaskRadialShape }
  | { readonly kind: 'radialRy'; readonly shapeId: string; readonly shape: MaskRadialShape }
  | { readonly kind: 'radialRotate'; readonly shapeId: string; readonly shape: MaskRadialShape }
  | { readonly kind: 'linearStart'; readonly shapeId: string; readonly shape: MaskLinearShape }
  | { readonly kind: 'linearEnd'; readonly shapeId: string; readonly shape: MaskLinearShape };

/**
 * Interactive stage overlay for masks (`E38`, `E39`):
 * - 1-click teeth seed (`teethSeed`)
 * - Add/Subtract brush with live SVG brush cursor, `Alt` invert & `Alt+Scroll` resize
 * - Draggable Radial ellipse & Linear gradient handles
 * - Passive SVG outline highlight when hovering a region in the Masks panel.
 */
@Component({
  selector: 'app-mask-overlay',
  templateUrl: './mask-overlay.html',
  styleUrl: './mask-overlay.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    role: 'region',
    '[attr.aria-label]': 't.maskOverlayRegion',
    '[class.interactive]': 'interactive()',
    '[class.mode-seed]': 'editor.maskTool() === "teethSeed" || editor.maskTool() === "eyesSeed"',
    '[class.mode-brush]': 'brushActive()',
    '(pointerdown)': 'onSurfacePointerDown($event)',
    '(pointermove)': 'onSurfacePointerMove($event)',
    '(pointerup)': 'onSurfacePointerUp($event)',
    '(pointercancel)': 'onSurfacePointerUp($event)',
    '(pointerleave)': 'onSurfacePointerLeave()',
    '(wheel)': 'onWheel($event)',
  },
})
export class MaskOverlay {
  protected readonly editor = inject(EditorStore);
  protected readonly t = EDITOR_TEXTS;
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
  private readonly doc = inject(DOCUMENT);

  readonly imageSize = input.required<ImageDimensions>();
  /** Optional live source Oklab sampler at normalized `(nx, ny)` for Brush Auto-Mask (`A82`, `E52`). */
  readonly sampleLabAt = input<
    ((nx: number, ny: number) => readonly [number, number, number] | null) | null
  >(null);

  private readonly surface = viewChild<ElementRef<SVGSVGElement>>('svg');

  protected readonly interactive = computed(() => this.editor.maskTool() !== 'none');
  protected readonly brushActive = computed(
    () => this.editor.maskTool() === 'brushAdd' || this.editor.maskTool() === 'brushSubtract',
  );

  protected readonly altHeld = signal(false);
  protected readonly cursorNorm = signal<readonly [number, number] | null>(null);
  protected readonly draftPoints = signal<readonly (readonly [number, number])[]>([]);

  private paintingPointerId: number | null = null;
  private paintingSubtract = false;
  private paintingAutoMaskLab: readonly [number, number, number] | null = null;
  private dragHandle: { pointerId: number; drag: HandleDragKind } | null = null;

  protected readonly safeW = computed(() => Math.max(1, this.imageSize().width));
  protected readonly safeH = computed(() => Math.max(1, this.imageSize().height));
  protected readonly longSide = computed(() => Math.max(this.safeW(), this.safeH()));
  protected readonly viewBox = computed(() => `0 0 ${this.safeW()} ${this.safeH()}`);

  protected readonly effectiveBrushSubtract = computed(() => {
    const tool = this.editor.maskTool();
    return (tool === 'brushSubtract') !== this.altHeld();
  });

  protected readonly brushCursorSvg = computed(() => {
    if (!this.brushActive()) return null;
    const pos = this.cursorNorm();
    if (!pos) return null;
    return {
      cx: pos[0] * this.safeW(),
      cy: pos[1] * this.safeH(),
      r: this.editor.brushRadius() * this.longSide(),
    };
  });

  protected readonly draftPolylinePoints = computed(() =>
    this.draftPoints()
      .map(([x, y]) => `${(x * this.safeW()).toFixed(1)},${(y * this.safeH()).toFixed(1)}`)
      .join(' '),
  );

  protected readonly activeRadial = computed<MaskRadialShape | null>(() => {
    if (this.editor.maskTool() !== 'radial') return null;
    const m = this.editor.activeMask();
    if (!m) return null;
    const shapes = readMaskShapes(m);
    for (let i = shapes.length - 1; i >= 0; i--) {
      if (shapes[i].kind === 'radial') return shapes[i] as MaskRadialShape;
    }
    return null;
  });

  protected readonly activeLinear = computed<MaskLinearShape | null>(() => {
    if (this.editor.maskTool() !== 'linear') return null;
    const m = this.editor.activeMask();
    if (!m) return null;
    const shapes = readMaskShapes(m);
    for (let i = shapes.length - 1; i >= 0; i--) {
      if (shapes[i].kind === 'linear') return shapes[i] as MaskLinearShape;
    }
    return null;
  });

  protected readonly radialHandles = computed(() => {
    const s = this.activeRadial();
    if (!s) return null;
    const w = this.safeW();
    const h = this.safeH();
    const cx = s.cx * w;
    const cy = s.cy * h;
    const rx = s.rx * w;
    const ry = s.ry * h;
    const angle = s.angle ?? 0;
    const rad = (angle * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    const rot = (dx: number, dy: number) => ({
      x: cx + cos * dx - sin * dy,
      y: cy + sin * dx + cos * dy,
    });
    const handleRx = rot(rx, 0);
    const handleRy = rot(0, ry);
    const handleRot = rot(0, -(ry + Math.max(w, h) * 0.04));
    return { shape: s, cx, cy, rx, ry, angle, handleRx, handleRy, handleRot };
  });

  protected readonly linearHandles = computed(() => {
    const s = this.activeLinear();
    if (!s) return null;
    const w = this.safeW();
    const h = this.safeH();
    return {
      shape: s,
      x0: s.x0 * w,
      y0: s.y0 * h,
      x1: s.x1 * w,
      y1: s.y1 * h,
    };
  });

  protected readonly hoveredShapes = computed<readonly MaskShape[]>(() => {
    const hid = this.editor.hoveredShapeId();
    const m = this.editor.activeMask();
    if (!hid || !m) return [];
    const shapes = readMaskShapes(m);
    if (hid.startsWith('zone:')) {
      const prefix = hid.slice(5);
      return shapes.filter((s) => s.id.startsWith(prefix));
    }
    const found = shapes.find((s) => s.id === hid);
    return found ? [found] : [];
  });

  protected readonly hintText = computed(() => {
    if (this.editor.maskDetecting()) return this.t.maskDetecting;
    switch (this.editor.maskTool()) {
      case 'teethSeed':
        return this.t.maskSeedHint;
      case 'eyesSeed':
        return this.t.maskEyesSeedHint;
      case 'brushAdd':
      case 'brushSubtract':
        return this.t.maskBrushHint;
      case 'radial':
      case 'linear':
        return this.t.maskHandleHint;
      default:
        return '';
    }
  });

  constructor() {
    const win = this.doc.defaultView;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Alt') this.altHeld.set(true);
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === 'Alt') this.altHeld.set(false);
    };
    const onBlur = () => this.altHeld.set(false);
    win?.addEventListener('keydown', onKeyDown);
    win?.addEventListener('keyup', onKeyUp);
    win?.addEventListener('blur', onBlur);
    inject(DestroyRef).onDestroy(() => {
      win?.removeEventListener('keydown', onKeyDown);
      win?.removeEventListener('keyup', onKeyUp);
      win?.removeEventListener('blur', onBlur);
    });
  }

  protected svgPoints(points: readonly (readonly [number, number])[]): string {
    const w = this.safeW();
    const h = this.safeH();
    return points.map(([x, y]) => `${(x * w).toFixed(1)},${(y * h).toFixed(1)}`).join(' ');
  }

  protected onSurfacePointerDown(e: PointerEvent): void {
    if (!this.interactive() || e.button !== 0) return;
    this.altHeld.set(e.altKey);
    const tool = this.editor.maskTool();

    if (tool === 'teethSeed' || tool === 'eyesSeed') {
      e.stopPropagation();
      e.preventDefault();
      const [nx, ny] = this.clientToNorm(e.clientX, e.clientY);
      if (tool === 'teethSeed') void this.editor.detectTeethAtSeed(nx, ny);
      else void this.editor.detectEyesAtSeed(nx, ny);
      return;
    }

    if (tool === 'brushAdd' || tool === 'brushSubtract') {
      const mask = this.editor.activeMask();
      if (!mask) return;
      e.stopPropagation();
      e.preventDefault();
      const pt = this.clientToNorm(e.clientX, e.clientY);
      this.paintingPointerId = e.pointerId;
      this.paintingSubtract = (tool === 'brushSubtract') !== e.altKey;
      this.paintingAutoMaskLab = this.editor.brushAutoMask()
        ? (this.sampleLabAt()?.(pt[0], pt[1]) ?? null)
        : null;
      this.cursorNorm.set(pt);
      this.draftPoints.set([pt]);
      this.host.setPointerCapture?.(e.pointerId);
    }
  }

  protected onSurfacePointerMove(e: PointerEvent): void {
    if (!this.interactive()) return;
    this.altHeld.set(e.altKey);
    const pt = this.clientToNorm(e.clientX, e.clientY);
    if (this.brushActive()) {
      this.cursorNorm.set(pt);
    }

    if (this.dragHandle && this.dragHandle.pointerId === e.pointerId) {
      e.stopPropagation();
      this.applyHandleDrag(this.dragHandle.drag, pt);
      return;
    }

    if (this.paintingPointerId === e.pointerId) {
      e.stopPropagation();
      const prev = this.draftPoints();
      const last = prev.at(-1);
      const minStep = Math.max(this.editor.brushRadius() * 0.15, 0.002);
      if (!last || Math.hypot(pt[0] - last[0], pt[1] - last[1]) >= minStep) {
        let next = [...prev, pt];
        if (next.length > MAX_BRUSH_STROKE_POINTS) {
          next = decimatePoints(next, 192);
        }
        this.draftPoints.set(next);
      }
    }
  }

  protected onSurfacePointerUp(e: PointerEvent): void {
    if (this.dragHandle && this.dragHandle.pointerId === e.pointerId) {
      e.stopPropagation();
      this.dragHandle = null;
      this.editor.commitGesture();
      return;
    }

    if (this.paintingPointerId !== e.pointerId) return;
    e.stopPropagation();
    this.paintingPointerId = null;
    const sampledLab = this.paintingAutoMaskLab;
    this.paintingAutoMaskLab = null;
    const pts = this.draftPoints();
    this.draftPoints.set([]);
    const mask = this.editor.activeMask();
    if (!mask || pts.length === 0) return;

    const cleanPoints: [number, number][] = pts
      .slice(0, MAX_BRUSH_STROKE_POINTS)
      .map(([x, y]) => [round4(clamp(x, -0.25, 1.25)), round4(clamp(y, -0.25, 1.25))]);
    const autoMask =
      this.editor.brushAutoMask() && sampledLab
        ? {
            strength: this.editor.brushAutoMaskStrength(),
            refLab: [round4(sampledLab[0]), round4(sampledLab[1]), round4(sampledLab[2])] as [
              number,
              number,
              number,
            ],
            tolerance: this.editor.brushAutoMaskTolerance(),
          }
        : undefined;
    const shape: MaskBrushShape = {
      id: nextMaskShapeId(readMaskShapes(mask)),
      kind: 'brush',
      mode: this.paintingSubtract ? 'subtract' : 'add',
      enabled: true,
      strength: 1,
      radius: this.editor.brushRadius(),
      softness: this.editor.brushSoftness(),
      points: cleanPoints,
      ...(autoMask ? { autoMask } : {}),
    };
    this.editor.appendShapeToMask(mask.id, shape);
  }

  protected onSurfacePointerLeave(): void {
    if (this.paintingPointerId === null) {
      this.cursorNorm.set(null);
    }
  }

  protected onWheel(e: WheelEvent): void {
    if (!this.brushActive() || !e.altKey) return;
    e.preventDefault();
    e.stopPropagation();
    this.editor.adjustBrushRadius(e.deltaY < 0 ? 1 : -1);
  }

  protected startHandleDrag(e: PointerEvent, drag: HandleDragKind): void {
    if (e.button !== 0 || !this.editor.writable()) return;
    e.stopPropagation();
    e.preventDefault();
    this.dragHandle = { pointerId: e.pointerId, drag };
    this.editor.beginGesture();
    this.host.setPointerCapture?.(e.pointerId);
  }

  private applyHandleDrag(drag: HandleDragKind, pt: readonly [number, number]): void {
    const mask = this.editor.activeMask();
    if (!mask) return;
    const [nx, ny] = pt;
    switch (drag.kind) {
      case 'radialCenter':
        this.editor.updateShapeInMask(mask.id, drag.shapeId, {
          cx: round4(clamp(nx, -0.2, 1.2)),
          cy: round4(clamp(ny, -0.2, 1.2)),
        });
        break;
      case 'radialRx': {
        const dx = (nx - drag.shape.cx) * this.safeW();
        const dy = (ny - drag.shape.cy) * this.safeH();
        const rad = ((drag.shape.angle ?? 0) * Math.PI) / 180;
        const proj = Math.abs(Math.cos(rad) * dx + Math.sin(rad) * dy) / this.safeW();
        this.editor.updateShapeInMask(mask.id, drag.shapeId, {
          rx: round4(clamp(proj, 0.01, 1.5)),
        });
        break;
      }
      case 'radialRy': {
        const dx = (nx - drag.shape.cx) * this.safeW();
        const dy = (ny - drag.shape.cy) * this.safeH();
        const rad = ((drag.shape.angle ?? 0) * Math.PI) / 180;
        const proj = Math.abs(-Math.sin(rad) * dx + Math.cos(rad) * dy) / this.safeH();
        this.editor.updateShapeInMask(mask.id, drag.shapeId, {
          ry: round4(clamp(proj, 0.01, 1.5)),
        });
        break;
      }
      case 'radialRotate': {
        const dx = (nx - drag.shape.cx) * this.safeW();
        const dy = (ny - drag.shape.cy) * this.safeH();
        const deg = (Math.atan2(dx, -dy) * 180) / Math.PI;
        this.editor.updateShapeInMask(mask.id, drag.shapeId, {
          angle: Math.round(clamp(deg, -180, 180)),
        });
        break;
      }
      case 'linearStart': {
        const x0 = clamp(nx, -0.2, 1.2);
        const y0 = clamp(ny, -0.2, 1.2);
        if (Math.hypot(drag.shape.x1 - x0, drag.shape.y1 - y0) < 0.005) return;
        this.editor.updateShapeInMask(mask.id, drag.shapeId, {
          x0: round4(x0),
          y0: round4(y0),
        });
        break;
      }
      case 'linearEnd': {
        const x1 = clamp(nx, -0.2, 1.2);
        const y1 = clamp(ny, -0.2, 1.2);
        if (Math.hypot(x1 - drag.shape.x0, y1 - drag.shape.y0) < 0.005) return;
        this.editor.updateShapeInMask(mask.id, drag.shapeId, {
          x1: round4(x1),
          y1: round4(y1),
        });
        break;
      }
    }
  }

  private clientToNorm(clientX: number, clientY: number): [number, number] {
    const el = this.surface()?.nativeElement ?? this.host;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return [0.5, 0.5];
    return [
      clamp((clientX - rect.left) / rect.width, -0.2, 1.2),
      clamp((clientY - rect.top) / rect.height, -0.2, 1.2),
    ];
  }
}

function decimatePoints(
  pts: readonly (readonly [number, number])[],
  target: number,
): [number, number][] {
  if (pts.length <= target) return pts.map(([x, y]) => [x, y]);
  const out: [number, number][] = [];
  const step = (pts.length - 1) / (target - 1);
  for (let i = 0; i < target; i++) {
    const p = pts[Math.min(pts.length - 1, Math.round(i * step))];
    out.push([p[0], p[1]]);
  }
  return out;
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

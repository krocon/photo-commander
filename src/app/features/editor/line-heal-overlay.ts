import {
  ChangeDetectionStrategy,
  Component,
  computed,
  ElementRef,
  inject,
  input,
  signal,
  viewChild,
} from '@angular/core';
import type { LineHealStroke } from '../../core/sidecar/sidecar.models';
import type { ImageDimensions } from './crop-overlay';
import { clamp, suggestLineHealOffset } from './edit-math';
import { EDITOR_TEXTS } from './editor-texts';
import { EditorStore } from './editor.store';

const MAX_POLYLINE_POINTS = 24;

interface OffsetDrag {
  readonly pointerId: number;
  readonly strokeId: string;
  readonly startNorm: readonly [number, number];
  readonly startOffset: readonly [number, number];
}

interface RenderedLineStroke {
  readonly stroke: LineHealStroke;
  readonly index: number;
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly targetPointsSvg: string;
  readonly sourcePointsSvg: string;
  readonly strokeWidthSvg: number;
  readonly midTargetX: number;
  readonly midTargetY: number;
  readonly midSourceX: number;
  readonly midSourceY: number;
  readonly handleLeftPct: number;
  readonly handleTopPct: number;
}

/**
 * Interactive stage overlay for `lineHeal` (`A80`, `E50`):
 * - Drag along stray hairs/lint to record a simplified polyline (`<= 24` vertices)
 * - Auto-selects the smoother parallel flank offset (`2.2 * width`) via live Oklab sampling
 * - Shows target strip, shifted source strip, connecting link, and draggable source handle
 * - Resizes stroke width via `,` / `.` or `Alt+Scroll`; `Delete`/`Backspace` removes selected stroke.
 */
@Component({
  selector: 'app-line-heal-overlay',
  templateUrl: './line-heal-overlay.html',
  styleUrl: './line-heal-overlay.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    role: 'region',
    '[attr.aria-label]': 't.lineOverlayRegion',
    '[class.interactive]': 'interactive()',
    '(pointerdown)': 'onSurfacePointerDown($event)',
    '(pointermove)': 'onSurfacePointerMove($event)',
    '(pointerup)': 'onSurfacePointerUp($event)',
    '(pointercancel)': 'onSurfacePointerUp($event)',
    '(pointerleave)': 'onSurfacePointerLeave()',
    '(wheel)': 'onWheel($event)',
    '(keydown)': 'onOverlayKey($event)',
  },
})
export class LineHealOverlay {
  protected readonly editor = inject(EditorStore);
  protected readonly t = EDITOR_TEXTS;
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;

  readonly imageSize = input.required<ImageDimensions>();
  /** Optional live source Oklab sampler at normalized `(nx, ny)` for cleaner flank auto-offset. */
  readonly sampleLabAt = input<
    ((nx: number, ny: number) => readonly [number, number, number] | null) | null
  >(null);

  private readonly surface = viewChild<ElementRef<SVGSVGElement>>('svg');

  protected readonly interactive = computed(() => this.editor.lineHealMode());
  protected readonly cursorNorm = signal<readonly [number, number] | null>(null);
  protected readonly draftPoints = signal<readonly (readonly [number, number])[]>([]);

  private drawingPointerId: number | null = null;
  private drag: OffsetDrag | null = null;

  protected readonly safeW = computed(() => Math.max(1, this.imageSize().width));
  protected readonly safeH = computed(() => Math.max(1, this.imageSize().height));
  protected readonly longSide = computed(() => Math.max(this.safeW(), this.safeH()));
  protected readonly viewBox = computed(() => `0 0 ${this.safeW()} ${this.safeH()}`);

  protected readonly cursorSvg = computed(() => {
    if (!this.interactive() || this.drag) return null;
    const pos = this.cursorNorm();
    if (!pos) return null;
    return {
      cx: pos[0] * this.safeW(),
      cy: pos[1] * this.safeH(),
      r: this.editor.lineWidth() * this.longSide(),
    };
  });

  protected readonly draftPolylineSvg = computed(() => {
    const w = this.safeW();
    const h = this.safeH();
    return this.draftPoints()
      .map(([x, y]) => `${(x * w).toFixed(1)},${(y * h).toFixed(1)}`)
      .join(' ');
  });

  protected readonly draftStrokeWidthSvg = computed(
    () => this.editor.lineWidth() * this.longSide() * 2,
  );

  protected readonly renderedStrokes = computed<readonly RenderedLineStroke[]>(() => {
    if (!this.interactive()) return [];
    const w = this.safeW();
    const h = this.safeH();
    const longSide = this.longSide();
    const selectedId = this.editor.selectedLineStrokeId();
    return this.editor.activeLineStrokes().map((stroke, idx) => {
      const selected = stroke.id === selectedId;
      const [ox, oy] = stroke.offset;
      const pts = stroke.points;
      const targetPointsSvg = pts
        .map(([x, y]) => `${(x * w).toFixed(1)},${(y * h).toFixed(1)}`)
        .join(' ');
      const sourcePointsSvg = pts
        .map(([x, y]) => `${((x + ox) * w).toFixed(1)},${((y + oy) * h).toFixed(1)}`)
        .join(' ');
      const mid = midpointOfPolyline(pts);
      const midSrcX = mid[0] + ox;
      const midSrcY = mid[1] + oy;
      return {
        stroke,
        index: idx + 1,
        selected,
        disabled: stroke.enabled === false,
        targetPointsSvg,
        sourcePointsSvg,
        strokeWidthSvg: stroke.width * longSide * 2,
        midTargetX: mid[0] * w,
        midTargetY: mid[1] * h,
        midSourceX: midSrcX * w,
        midSourceY: midSrcY * h,
        handleLeftPct: midSrcX * 100,
        handleTopPct: midSrcY * 100,
      };
    });
  });

  protected onSurfacePointerDown(e: PointerEvent): void {
    if (!this.interactive() || e.button !== 0 || !this.editor.writable()) return;
    e.stopPropagation();
    e.preventDefault();
    const pt = this.clientToNorm(e.clientX, e.clientY);
    this.drawingPointerId = e.pointerId;
    this.cursorNorm.set(pt);
    this.draftPoints.set([pt]);
    this.host.setPointerCapture?.(e.pointerId);
  }

  protected onSurfacePointerMove(e: PointerEvent): void {
    if (!this.interactive()) return;
    const pt = this.clientToNorm(e.clientX, e.clientY);
    this.cursorNorm.set(pt);

    if (this.drag && this.drag.pointerId === e.pointerId) {
      e.stopPropagation();
      const dx = pt[0] - this.drag.startNorm[0];
      const dy = pt[1] - this.drag.startNorm[1];
      const nextOff: [number, number] = [
        round4(clamp(this.drag.startOffset[0] + dx, -0.5, 0.5)),
        round4(clamp(this.drag.startOffset[1] + dy, -0.5, 0.5)),
      ];
      this.editor.updateLineStroke(this.drag.strokeId, { offset: nextOff });
      return;
    }

    if (this.drawingPointerId === e.pointerId) {
      e.stopPropagation();
      const prev = this.draftPoints();
      const last = prev.at(-1);
      const minStep = Math.max(this.editor.lineWidth() * 0.25, 0.002);
      if (!last || Math.hypot(pt[0] - last[0], pt[1] - last[1]) >= minStep) {
        this.draftPoints.set([...prev, pt]);
      }
    }
  }

  protected onSurfacePointerUp(e: PointerEvent): void {
    if (this.drag && this.drag.pointerId === e.pointerId) {
      e.stopPropagation();
      this.drag = null;
      this.editor.commitGesture();
      return;
    }

    if (this.drawingPointerId !== e.pointerId) return;
    e.stopPropagation();
    this.drawingPointerId = null;
    const raw = this.draftPoints();
    this.draftPoints.set([]);
    if (raw.length < 2) return;

    const simplified = simplifyPolyline(raw, this.editor.lineWidth() * 0.25, MAX_POLYLINE_POINTS);
    if (simplified.length < 2) return;

    const offset = suggestLineHealOffset(
      simplified,
      this.editor.lineWidth(),
      this.safeW(),
      this.safeH(),
      this.sampleLabAt(),
    );
    this.editor.addLineStroke(simplified, offset);
  }

  protected onSurfacePointerLeave(): void {
    if (this.drawingPointerId === null && !this.drag) {
      this.cursorNorm.set(null);
    }
  }

  protected onWheel(e: WheelEvent): void {
    if (!this.interactive() || !e.altKey) return;
    e.preventDefault();
    e.stopPropagation();
    this.editor.adjustLineWidth(e.deltaY < 0 ? 1 : -1);
  }

  protected onOverlayKey(e: KeyboardEvent): void {
    if (!this.interactive() || !this.editor.writable()) return;
    if (e.key === 'Delete' || e.key === 'Backspace') {
      const sel = this.editor.selectedLineStrokeId();
      if (!sel) return;
      e.preventDefault();
      e.stopPropagation();
      this.editor.removeLineStroke(sel);
    }
  }

  protected startOffsetDrag(e: PointerEvent, stroke: LineHealStroke): void {
    if (e.button !== 0 || !this.editor.writable()) return;
    e.stopPropagation();
    e.preventDefault();
    this.editor.selectLineStroke(stroke.id);
    this.drag = {
      pointerId: e.pointerId,
      strokeId: stroke.id,
      startNorm: this.clientToNorm(e.clientX, e.clientY),
      startOffset: [stroke.offset[0], stroke.offset[1]],
    };
    this.editor.beginGesture();
    this.host.setPointerCapture?.(e.pointerId);
  }

  protected onHandleKey(e: KeyboardEvent, stroke: LineHealStroke): void {
    if (!this.editor.writable()) return;
    if (e.key === 'Delete' || e.key === 'Backspace') {
      e.preventDefault();
      e.stopPropagation();
      this.editor.removeLineStroke(stroke.id);
      return;
    }
    const step = e.shiftKey ? 0.01 : 0.0025;
    let dx = 0;
    let dy = 0;
    if (e.key === 'ArrowLeft') dx = -step;
    else if (e.key === 'ArrowRight') dx = step;
    else if (e.key === 'ArrowUp') dy = -step;
    else if (e.key === 'ArrowDown') dy = step;
    else return;

    e.preventDefault();
    e.stopPropagation();
    this.editor.selectLineStroke(stroke.id);
    this.editor.updateLineStroke(stroke.id, {
      offset: [
        round4(clamp(stroke.offset[0] + dx, -0.5, 0.5)),
        round4(clamp(stroke.offset[1] + dy, -0.5, 0.5)),
      ],
    });
  }

  private clientToNorm(clientX: number, clientY: number): [number, number] {
    const el = this.surface()?.nativeElement ?? this.host;
    const rect = el.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return [0.5, 0.5];
    return [
      clamp((clientX - rect.left) / rect.width, -0.25, 1.25),
      clamp((clientY - rect.top) / rect.height, -0.25, 1.25),
    ];
  }
}

/** Douglas-Peucker polyline simplification capped at `maxPoints` (`E50`). */
export function simplifyPolyline(
  points: readonly (readonly [number, number])[],
  epsilon: number,
  maxPoints: number,
): [number, number][] {
  if (points.length <= 2) return points.map(([x, y]) => [x, y]);
  const rdp = (pts: readonly (readonly [number, number])[], eps: number): [number, number][] => {
    if (pts.length <= 2) return pts.map(([x, y]) => [x, y]);
    const a = pts[0];
    const b = pts[pts.length - 1];
    const abx = b[0] - a[0];
    const aby = b[1] - a[1];
    const abLenSq = abx * abx + aby * aby;
    let maxDist = -1;
    let maxIdx = 0;
    for (let i = 1; i < pts.length - 1; i++) {
      const p = pts[i];
      let d: number;
      if (abLenSq <= 1e-12) {
        d = Math.hypot(p[0] - a[0], p[1] - a[1]);
      } else {
        const t = clamp(((p[0] - a[0]) * abx + (p[1] - a[1]) * aby) / abLenSq, 0, 1);
        d = Math.hypot(p[0] - (a[0] + abx * t), p[1] - (a[1] + aby * t));
      }
      if (d > maxDist) {
        maxDist = d;
        maxIdx = i;
      }
    }
    if (maxDist > eps) {
      const left = rdp(pts.slice(0, maxIdx + 1), eps);
      const right = rdp(pts.slice(maxIdx), eps);
      return [...left.slice(0, -1), ...right];
    }
    return [
      [a[0], a[1]],
      [b[0], b[1]],
    ];
  };

  let curEps = Math.max(epsilon, 1e-4);
  let out = rdp(points, curEps);
  for (let iter = 0; iter < 8 && out.length > maxPoints; iter++) {
    curEps *= 1.5;
    out = rdp(points, curEps);
  }
  if (out.length > maxPoints) {
    const sampled: [number, number][] = [];
    const step = (out.length - 1) / (maxPoints - 1);
    for (let i = 0; i < maxPoints; i++) {
      sampled.push(out[Math.min(out.length - 1, Math.round(i * step))]);
    }
    return sampled;
  }
  return out;
}

function midpointOfPolyline(pts: readonly (readonly [number, number])[]): [number, number] {
  if (pts.length === 0) return [0.5, 0.5];
  if (pts.length === 1) return [pts[0][0], pts[0][1]];
  let total = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    total += Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]);
  }
  if (total <= 1e-9) return [pts[0][0], pts[0][1]];
  const half = total * 0.5;
  let acc = 0;
  for (let i = 0; i < pts.length - 1; i++) {
    const seg = Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]);
    if (acc + seg >= half || i === pts.length - 2) {
      const t = seg > 1e-9 ? clamp((half - acc) / seg, 0, 1) : 0;
      return [
        pts[i][0] + (pts[i + 1][0] - pts[i][0]) * t,
        pts[i][1] + (pts[i + 1][1] - pts[i][1]) * t,
      ];
    }
    acc += seg;
  }
  return [pts[0][0], pts[0][1]];
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

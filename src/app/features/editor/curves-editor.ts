import {
  ChangeDetectionStrategy,
  Component,
  computed,
  ElementRef,
  input,
  output,
  signal,
  viewChild,
} from '@angular/core';
import { Icon } from '../../shared/icon';
import { Bins, curves as histogramCurves } from '../inspector/histogram-math';
import {
  buildCurveLut,
  clamp,
  CURVE_LUT_LEN,
  CurvePoint,
  isIdentityCurve,
  parseCurveChannel,
} from './edit-math';
import { EDITOR_TEXTS } from './editor-texts';

export type CurveChannel = 'master' | 'red' | 'green' | 'blue';

export const CURVE_CHANNELS: readonly CurveChannel[] = ['master', 'red', 'green', 'blue'];

export const DEFAULT_CURVE: readonly CurvePoint[] = [
  [0, 0],
  [1, 1],
];

export const MIN_CURVE_POINTS = 2;
export const MAX_CURVE_POINTS = 16;
export const MIN_POINT_GAP = 0.01;
export const CURVE_VIEWBOX_SIZE = 256;

const KEY_STEP = 0.02;
const KEY_FINE_STEP = 0.005;

interface ChannelMeta {
  readonly id: CurveChannel;
  readonly labelKey: 'channelMaster' | 'channelRed' | 'channelGreen' | 'channelBlue';
  readonly ariaKey: 'channelMasterName' | 'channelRedName' | 'channelGreenName' | 'channelBlueName';
}

const CHANNEL_META: readonly ChannelMeta[] = [
  { id: 'master', labelKey: 'channelMaster', ariaKey: 'channelMasterName' },
  { id: 'red', labelKey: 'channelRed', ariaKey: 'channelRedName' },
  { id: 'green', labelKey: 'channelGreen', ariaKey: 'channelGreenName' },
  { id: 'blue', labelKey: 'channelBlue', ariaKey: 'channelBlueName' },
];

interface DragState {
  readonly pointerId: number;
  readonly index: number;
  points: CurvePoint[];
}

export interface HistogramPaths {
  readonly red: string;
  readonly green: string;
  readonly blue: string;
}

let nextInstanceId = 0;

function round4(v: number): number {
  return Math.round(v * 10_000) / 10_000;
}

/** Clones and normalizes a raw channel array into a valid sorted list of `[x, y]` points. */
export function normalizeCurvePoints(points: readonly CurvePoint[] | undefined): CurvePoint[] {
  if (!points || points.length < MIN_CURVE_POINTS) {
    return DEFAULT_CURVE.map(([x, y]) => [x, y] as const);
  }
  const sorted = points
    .slice(0, MAX_CURVE_POINTS)
    .map(([x, y]) => [round4(clamp(x, 0, 1)), round4(clamp(y, 0, 1))] as const)
    .sort((a, b) => a[0] - b[0]);
  return sorted.length >= MIN_CURVE_POINTS
    ? sorted
    : DEFAULT_CURVE.map(([x, y]) => [x, y] as const);
}

/**
 * Clamps a candidate `(x, y)` position for `points[index]` while strictly preserving monotonicity
 * (`x[i] <= x[i + 1] - MIN_POINT_GAP`) and `[0..1]` bounds.
 */
export function clampCurvePoint(
  points: readonly CurvePoint[],
  index: number,
  x: number,
  y: number,
): CurvePoint {
  const minX = index > 0 ? points[index - 1][0] + MIN_POINT_GAP : 0;
  const maxX = index < points.length - 1 ? points[index + 1][0] - MIN_POINT_GAP : 1;
  const clampedX = minX <= maxX ? clamp(x, minX, maxX) : clamp((minX + maxX) * 0.5, 0, 1);
  const clampedY = clamp(y, 0, 1);
  return [round4(clampedX), round4(clampedY)];
}

/** Returns a new point array with `points[index]` moved to the clamped `(x, y)` position. */
export function moveCurvePoint(
  points: readonly CurvePoint[],
  index: number,
  x: number,
  y: number,
): CurvePoint[] {
  if (index < 0 || index >= points.length) return points.map(([px, py]) => [px, py] as const);
  const nextPt = clampCurvePoint(points, index, x, y);
  return points.map((pt, i) => (i === index ? nextPt : ([pt[0], pt[1]] as const)));
}

/**
 * Inserts a new control point at `(x, y)`, keeping points sorted and strictly monotone.
 * Returns `null` if the maximum point count (`16`) is reached or no horizontal gap exists.
 */
export function insertCurvePoint(
  points: readonly CurvePoint[],
  x: number,
  y: number,
): { readonly points: CurvePoint[]; readonly index: number } | null {
  if (points.length >= MAX_CURVE_POINTS) return null;
  const cx = clamp(x, 0, 1);
  const cy = clamp(y, 0, 1);

  let insertAt = points.findIndex((p) => p[0] >= cx);
  if (insertAt < 0) insertAt = points.length;

  if (insertAt === 0 && points.length > 0 && points[0][0] < MIN_POINT_GAP) {
    insertAt = 1;
  } else if (
    insertAt === points.length &&
    points.length > 0 &&
    points[points.length - 1][0] > 1 - MIN_POINT_GAP
  ) {
    insertAt = points.length - 1;
  }

  const lo = insertAt > 0 ? points[insertAt - 1][0] + MIN_POINT_GAP : 0;
  const hi = insertAt < points.length ? points[insertAt][0] - MIN_POINT_GAP : 1;
  if (lo > hi + 1e-9) return null;

  const newPt: CurvePoint = [round4(clamp(cx, lo, Math.max(lo, hi))), round4(cy)];
  const next = points.map(([px, py]) => [px, py] as const);
  next.splice(insertAt, 0, newPt);
  return { points: next, index: insertAt };
}

/**
 * Removes an interior control point (`0 < index < points.length - 1`).
 * Endpoints and 2-point curves cannot be removed; returns `null` when disallowed.
 */
export function removeCurvePoint(
  points: readonly CurvePoint[],
  index: number,
): CurvePoint[] | null {
  if (points.length <= MIN_CURVE_POINTS) return null;
  if (index <= 0 || index >= points.length - 1) return null;
  return points.filter((_, i) => i !== index).map(([px, py]) => [px, py] as const);
}

/**
 * Builds a clean immutable `curves` op params record after updating `channel`, preserving all
 * other non-identity channels and omitting redundant identity channels.
 */
export function buildCurveParams(
  current: Record<string, unknown>,
  channel: CurveChannel,
  points: readonly CurvePoint[],
): Record<string, unknown> {
  const next: Record<string, unknown> = {};
  for (const ch of CURVE_CHANNELS) {
    const pts = ch === channel ? points : parseCurveChannel(current[ch]);
    if (pts && !isIdentityCurve(pts)) {
      next[ch] = pts.map(([x, y]) => [x, y]);
    }
  }
  if (Object.keys(next).length === 0) {
    next['master'] = DEFAULT_CURVE.map(([x, y]) => [x, y]);
  }
  return next;
}

/** Samples `buildCurveLut(points)` into an SVG path string inside a `size × size` viewBox. */
export function curveSvgPath(
  points: readonly CurvePoint[],
  size = CURVE_VIEWBOX_SIZE,
  steps = 64,
): string {
  const lut = buildCurveLut(points);
  const lastLut = CURVE_LUT_LEN - 1;
  const cmds: string[] = [];
  for (let i = 0; i <= steps; i++) {
    const t = i / steps;
    const lutIdx = Math.round(t * lastLut);
    const sx = (t * size).toFixed(1);
    const sy = ((1 - lut[lutIdx]) * size).toFixed(1);
    cmds.push(`${i === 0 ? 'M' : 'L'}${sx},${sy}`);
  }
  return cmds.join(' ');
}

/** Builds filled SVG area paths for R/G/B histogram overlays from `Bins`. */
export function histogramSvgPaths(
  bins: Bins | null,
  size = CURVE_VIEWBOX_SIZE,
): HistogramPaths | null {
  if (!bins) return null;
  const scaled = histogramCurves(bins);
  const toArea = (heights: readonly number[]): string => {
    const maxIdx = Math.max(1, heights.length - 1);
    const parts = [`M0,${size}`];
    for (let i = 0; i < heights.length; i += 2) {
      const sx = ((i / maxIdx) * size).toFixed(1);
      const sy = (size * (1 - heights[i] * 0.92)).toFixed(1);
      parts.push(`L${sx},${sy}`);
    }
    const lastY = (size * (1 - (heights[heights.length - 1] ?? 0) * 0.92)).toFixed(1);
    parts.push(`L${size},${lastY}`, `L${size},${size}`, 'Z');
    return parts.join(' ');
  };
  return {
    red: toArea(scaled.red),
    green: toArea(scaled.green),
    blue: toArea(scaled.blue),
  };
}

/**
 * Interactive RGB + per-channel Fritsch-Carlson monotone tone-curve widget (`E28`).
 */
@Component({
  selector: 'app-curves-editor',
  imports: [Icon],
  templateUrl: './curves-editor.html',
  styleUrl: './curves-editor.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class CurvesEditor {
  readonly params = input.required<Record<string, unknown>>();
  readonly histogram = input<Bins | null>(null);
  readonly disabled = input(false);

  readonly gestureStart = output<void>();
  readonly paramsChange = output<Record<string, unknown>>();
  readonly gestureEnd = output<void>();

  protected readonly t = EDITOR_TEXTS;
  protected readonly channels = CHANNEL_META;
  protected readonly size = CURVE_VIEWBOX_SIZE;
  protected readonly gridTicks = [64, 128, 192] as const;
  protected readonly uid = `pc-curves-${++nextInstanceId}`;

  protected readonly activeChannel = signal<CurveChannel>('master');
  protected readonly activePointIndex = signal<number | null>(null);
  private readonly draftPoints = signal<CurvePoint[] | null>(null);

  private readonly svgRef = viewChild.required<ElementRef<SVGSVGElement>>('plot');
  private readonly tabListRef = viewChild<ElementRef<HTMLElement>>('tabList');
  private drag: DragState | null = null;

  protected readonly activePoints = computed<CurvePoint[]>(() => {
    const draft = this.draftPoints();
    if (draft) return draft;
    const parsed = parseCurveChannel(this.params()[this.activeChannel()]);
    return normalizeCurvePoints(parsed);
  });

  protected readonly activeIsIdentity = computed(() => isIdentityCurve(this.activePoints()));

  protected readonly curvePath = computed(() => curveSvgPath(this.activePoints(), this.size));

  protected readonly histPaths = computed(() => histogramSvgPaths(this.histogram(), this.size));

  protected channelModified(ch: CurveChannel): boolean {
    const pts = parseCurveChannel(this.params()[ch]);
    return Boolean(pts && !isIdentityCurve(pts));
  }

  protected pointSvgX(pt: CurvePoint): number {
    return pt[0] * this.size;
  }

  protected pointSvgY(pt: CurvePoint): number {
    return (1 - pt[1]) * this.size;
  }

  protected pointAriaLabel(index: number, pt: CurvePoint): string {
    return this.t.curvePoint(index + 1, Math.round(pt[0] * 100), Math.round(pt[1] * 100));
  }

  protected pointPercent(value: number): number {
    return Math.round(value * 100);
  }

  protected selectChannel(channel: CurveChannel): void {
    if (this.activeChannel() === channel) return;
    this.finishDragIfActive();
    this.activeChannel.set(channel);
    this.activePointIndex.set(null);
  }

  protected onTabKeyDown(index: number, event: KeyboardEvent): void {
    let nextIndex: number | null = null;
    if (event.key === 'ArrowRight') nextIndex = (index + 1) % CHANNEL_META.length;
    else if (event.key === 'ArrowLeft')
      nextIndex = (index - 1 + CHANNEL_META.length) % CHANNEL_META.length;
    else if (event.key === 'Home') nextIndex = 0;
    else if (event.key === 'End') nextIndex = CHANNEL_META.length - 1;
    if (nextIndex === null) return;
    event.preventDefault();
    event.stopPropagation();
    this.selectChannel(CHANNEL_META[nextIndex].id);
    const buttons =
      this.tabListRef()?.nativeElement.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    buttons?.[nextIndex]?.focus();
  }

  protected resetActiveChannel(): void {
    if (this.disabled() || this.activeIsIdentity()) return;
    this.finishDragIfActive();
    const reset = DEFAULT_CURVE.map(([x, y]) => [x, y] as const);
    this.activePointIndex.set(null);
    this.emitPoints(reset);
  }

  // ---- Pointer interactions ---------------------------------------------------------------

  protected onSvgPointerDown(event: PointerEvent): void {
    if (this.disabled() || event.button !== 0) return;
    const coords = this.pointerToNorm(event);
    if (!coords) return;

    const current = this.activePoints();
    const inserted = insertCurvePoint(current, coords[0], coords[1]);
    if (!inserted) return;

    event.preventDefault();
    this.beginDrag(event.pointerId, inserted.index, inserted.points);
    this.emitPoints(inserted.points);
  }

  protected onPointPointerDown(index: number, event: PointerEvent): void {
    if (this.disabled() || event.button !== 0) return;
    event.stopPropagation();
    event.preventDefault();
    const current = this.activePoints().map(([x, y]) => [x, y] as const);
    this.beginDrag(event.pointerId, index, current);
    const focusable = event.currentTarget as SVGElement | null;
    focusable?.focus?.();
  }

  protected onSvgPointerMove(event: PointerEvent): void {
    if (!this.drag || this.drag.pointerId !== event.pointerId) return;
    const coords = this.pointerToNorm(event);
    if (!coords) return;

    const next = moveCurvePoint(this.drag.points, this.drag.index, coords[0], coords[1]);
    const prevPt = this.drag.points[this.drag.index];
    const nextPt = next[this.drag.index];
    if (prevPt[0] === nextPt[0] && prevPt[1] === nextPt[1]) return;

    this.drag.points = next;
    this.draftPoints.set(next);
    this.emitPoints(next);
  }

  protected onSvgPointerUp(event: PointerEvent): void {
    if (!this.drag || this.drag.pointerId !== event.pointerId) return;
    this.finishDragIfActive();
  }

  protected onSvgLostPointerCapture(event: PointerEvent): void {
    if (!this.drag || this.drag.pointerId !== event.pointerId) return;
    this.finishDragIfActive();
  }

  protected onPointDblClick(index: number, event: MouseEvent): void {
    event.stopPropagation();
    if (this.disabled()) return;
    this.removePointAt(index);
  }

  protected onPointContextMenu(index: number, event: MouseEvent): void {
    event.preventDefault();
    event.stopPropagation();
    if (this.disabled()) return;
    this.removePointAt(index);
  }

  // ---- Keyboard interactions on focused control points ------------------------------------

  protected onPointKeyDown(index: number, event: KeyboardEvent): void {
    if (this.disabled()) return;
    if (event.key === 'Backspace' || event.key === 'Delete') {
      event.preventDefault();
      event.stopPropagation();
      if (this.removePointAt(index)) {
        const focusIdx = Math.max(0, index - 1);
        this.focusPointSoon(focusIdx);
      }
      return;
    }

    const step = event.shiftKey ? KEY_FINE_STEP : KEY_STEP;
    let dx = 0;
    let dy = 0;
    switch (event.key) {
      case 'ArrowLeft':
        dx = -step;
        break;
      case 'ArrowRight':
        dx = step;
        break;
      case 'ArrowUp':
        dy = step;
        break;
      case 'ArrowDown':
        dy = -step;
        break;
      default:
        return;
    }

    event.preventDefault();
    event.stopPropagation();
    const current = this.activePoints();
    const pt = current[index];
    if (!pt) return;
    const next = moveCurvePoint(current, index, pt[0] + dx, pt[1] + dy);
    if (next[index][0] === pt[0] && next[index][1] === pt[1]) return;
    this.activePointIndex.set(index);
    this.emitPoints(next);
  }

  // ---- Helpers ----------------------------------------------------------------------------

  private beginDrag(pointerId: number, index: number, points: CurvePoint[]): void {
    this.drag = { pointerId, index, points };
    this.activePointIndex.set(index);
    this.draftPoints.set(points);
    const svg = this.svgRef().nativeElement;
    try {
      svg.setPointerCapture?.(pointerId);
    } catch {
      // jsdom or synthetic pointer events without an active pointer ID
    }
    this.gestureStart.emit();
  }

  private finishDragIfActive(): void {
    const active = this.drag;
    if (!active) return;
    this.drag = null;
    this.draftPoints.set(null);
    const svg = this.svgRef().nativeElement;
    try {
      if (svg.hasPointerCapture?.(active.pointerId)) {
        svg.releasePointerCapture?.(active.pointerId);
      }
    } catch {
      // ignore synthetic events
    }
    this.gestureEnd.emit();
  }

  private removePointAt(index: number): boolean {
    const next = removeCurvePoint(this.activePoints(), index);
    if (!next) return false;
    this.finishDragIfActive();
    this.activePointIndex.set(Math.max(0, index - 1));
    this.emitPoints(next);
    return true;
  }

  private emitPoints(points: readonly CurvePoint[]): void {
    this.paramsChange.emit(buildCurveParams(this.params(), this.activeChannel(), points));
  }

  private pointerToNorm(event: PointerEvent): CurvePoint | null {
    const rect = this.svgRef().nativeElement.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    const x = clamp((event.clientX - rect.left) / rect.width, 0, 1);
    const y = clamp(1 - (event.clientY - rect.top) / rect.height, 0, 1);
    return [x, y];
  }

  private focusPointSoon(index: number): void {
    queueMicrotask(() => {
      const nodes = this.svgRef().nativeElement.querySelectorAll<SVGGElement>('.point');
      nodes[index]?.focus?.();
    });
  }
}

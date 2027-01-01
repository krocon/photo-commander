import { DOCUMENT } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  ElementRef,
  inject,
  input,
  linkedSignal,
  output,
  viewChild,
} from '@angular/core';
import { clamp } from './edit-math';
import { EDITOR_TEXTS } from './editor-texts';
import type { CropParams } from './editor.store';

export type AspectPreset = 'free' | 'original' | '1:1' | '3:2' | '4:3' | '16:9' | '5:4';

export const ASPECT_PRESETS: readonly AspectPreset[] = [
  'free',
  'original',
  '1:1',
  '3:2',
  '4:3',
  '16:9',
  '5:4',
];

export type CropHandle = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w';

export interface CropRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
}

export interface ImageDimensions {
  readonly width: number;
  readonly height: number;
}

export const MIN_CROP_SIZE = 0.05;
export const MIN_STRAIGHTEN_ANGLE = -45;
export const MAX_STRAIGHTEN_ANGLE = 45;

const KEY_STEP = 0.02;
const KEY_FINE_STEP = 0.005;

interface HandleMeta {
  readonly id: CropHandle;
  readonly labelKey:
    | 'cropHandleNw'
    | 'cropHandleN'
    | 'cropHandleNe'
    | 'cropHandleE'
    | 'cropHandleSe'
    | 'cropHandleS'
    | 'cropHandleSw'
    | 'cropHandleW';
}

const HANDLES: readonly HandleMeta[] = [
  { id: 'nw', labelKey: 'cropHandleNw' },
  { id: 'n', labelKey: 'cropHandleN' },
  { id: 'ne', labelKey: 'cropHandleNe' },
  { id: 'e', labelKey: 'cropHandleE' },
  { id: 'se', labelKey: 'cropHandleSe' },
  { id: 's', labelKey: 'cropHandleS' },
  { id: 'sw', labelKey: 'cropHandleSw' },
  { id: 'w', labelKey: 'cropHandleW' },
];

interface DragSession {
  readonly pointerId: number;
  readonly mode: 'move' | CropHandle;
  readonly startX: number;
  readonly startY: number;
  readonly startRect: CropRect;
}

let nextOverlayId = 0;

function safeImageAspect(imageSize: ImageDimensions): number {
  const w = imageSize.width > 0 && Number.isFinite(imageSize.width) ? imageSize.width : 1;
  const h = imageSize.height > 0 && Number.isFinite(imageSize.height) ? imageSize.height : 1;
  return w / h;
}

export function isAspectPreset(value: unknown): value is AspectPreset {
  return typeof value === 'string' && (ASPECT_PRESETS as readonly string[]).includes(value);
}

/** Returns the target pixel aspect ratio (`width / height`) for a preset, or `null` for `'free'`. */
export function aspectRatioValue(aspect: AspectPreset, imageSize: ImageDimensions): number | null {
  switch (aspect) {
    case 'free':
      return null;
    case 'original':
      return safeImageAspect(imageSize);
    case '1:1':
      return 1;
    case '3:2':
      return 3 / 2;
    case '4:3':
      return 4 / 3;
    case '16:9':
      return 16 / 9;
    case '5:4':
      return 5 / 4;
  }
}

/**
 * Centers the maximum fitting crop rectangle inside `[0..1] × [0..1]` with the exact pixel ratio
 * for `aspect`. For `'free'`, returns `rect` clamped inside `[0..1]`.
 */
export function applyAspectPreset(
  rect: CropRect,
  aspect: AspectPreset,
  imageSize: ImageDimensions,
): CropRect {
  const ratio = aspectRatioValue(aspect, imageSize);
  if (ratio === null) {
    const width = clamp(rect.width, MIN_CROP_SIZE, 1);
    const height = clamp(rect.height, MIN_CROP_SIZE, 1);
    return {
      x: clamp(rect.x, 0, 1 - width),
      y: clamp(rect.y, 0, 1 - height),
      width,
      height,
    };
  }

  const k = ratio / safeImageAspect(imageSize);
  let width: number;
  let height: number;
  if (k >= 1) {
    width = 1;
    height = 1 / k;
  } else {
    height = 1;
    width = k;
  }
  return {
    x: (1 - width) * 0.5,
    y: (1 - height) * 0.5,
    width,
    height,
  };
}

/** Moves a crop rectangle by `(dxNorm, dyNorm)`, preserving size and clamping inside `[0..1]`. */
export function moveCropRect(startRect: CropRect, dxNorm: number, dyNorm: number): CropRect {
  const width = clamp(startRect.width, MIN_CROP_SIZE, 1);
  const height = clamp(startRect.height, MIN_CROP_SIZE, 1);
  return {
    x: clamp(startRect.x + dxNorm, 0, 1 - width),
    y: clamp(startRect.y + dyNorm, 0, 1 - height),
    width,
    height,
  };
}

/**
 * Resizes `startRect` from any of the 8 handles by `(dxNorm, dyNorm)`.
 * Enforces `MIN_CROP_SIZE` (`0.05`), strictly clamps inside `[0..1]`, and preserves the exact
 * pixel `aspectRatio` when locked (`aspectRatio !== null`).
 */
export function resizeCropRect(
  startRect: CropRect,
  handle: CropHandle,
  dxNorm: number,
  dyNorm: number,
  aspectRatio: number | null,
  imageSize: ImageDimensions,
): CropRect {
  const left = startRect.x;
  const top = startRect.y;
  const right = startRect.x + startRect.width;
  const bottom = startRect.y + startRect.height;

  const hasW = handle.includes('w');
  const hasE = handle.includes('e');
  const hasN = handle.includes('n');
  const hasS = handle.includes('s');

  // Free aspect ratio: each active edge moves independently within [0..1] and MIN_CROP_SIZE.
  if (aspectRatio === null || !Number.isFinite(aspectRatio) || aspectRatio <= 0) {
    const newLeft = hasW ? clamp(left + dxNorm, 0, right - MIN_CROP_SIZE) : left;
    const newRight = hasE ? clamp(right + dxNorm, left + MIN_CROP_SIZE, 1) : right;
    const newTop = hasN ? clamp(top + dyNorm, 0, bottom - MIN_CROP_SIZE) : top;
    const newBottom = hasS ? clamp(bottom + dyNorm, top + MIN_CROP_SIZE, 1) : bottom;
    return {
      x: newLeft,
      y: newTop,
      width: newRight - newLeft,
      height: newBottom - newTop,
    };
  }

  // Locked aspect ratio: normalized width / height = k.
  const k = aspectRatio / safeImageAspect(imageSize);
  const minW = Math.max(MIN_CROP_SIZE, MIN_CROP_SIZE * k);
  const minH = minW / k;

  // Corner handles: pin the opposite corner and keep exact aspect ratio k.
  if ((hasW || hasE) && (hasN || hasS)) {
    const anchorX = hasW ? right : left;
    const anchorY = hasN ? bottom : top;
    const maxWByX = hasW ? anchorX : 1 - anchorX;
    const maxHByY = hasN ? anchorY : 1 - anchorY;
    const maxW = Math.min(maxWByX, maxHByY * k);

    const rawW = hasW ? startRect.width - dxNorm : startRect.width + dxNorm;
    const rawH = hasN ? startRect.height - dyNorm : startRect.height + dyNorm;
    const dwRel = Math.abs(rawW - startRect.width) / Math.max(startRect.width, 1e-6);
    const dhRel = Math.abs(rawH - startRect.height) / Math.max(startRect.height, 1e-6);
    const targetW = dwRel >= dhRel ? rawW : rawH * k;

    const w = maxW >= minW ? clamp(targetW, minW, maxW) : maxW;
    const h = w / k;
    return {
      x: hasW ? anchorX - w : anchorX,
      y: hasN ? anchorY - h : anchorY,
      width: w,
      height: h,
    };
  }

  // Horizontal edge handles (e / w): pin opposite horizontal edge, center vertically within [0..1].
  if (hasW || hasE) {
    const anchorX = hasW ? right : left;
    const cy = top + startRect.height * 0.5;
    const maxWByX = hasW ? anchorX : 1 - anchorX;
    const maxW = Math.min(maxWByX, k);
    const rawW = hasW ? startRect.width - dxNorm : startRect.width + dxNorm;
    const w = maxW >= minW ? clamp(rawW, minW, maxW) : maxW;
    const h = w / k;
    return {
      x: hasW ? anchorX - w : anchorX,
      y: clamp(cy - h * 0.5, 0, 1 - h),
      width: w,
      height: h,
    };
  }

  // Vertical edge handles (n / s): pin opposite vertical edge, center horizontally within [0..1].
  const anchorY = hasN ? bottom : top;
  const cx = left + startRect.width * 0.5;
  const maxHByY = hasN ? anchorY : 1 - anchorY;
  const maxH = Math.min(maxHByY, 1 / k);
  const rawH = hasN ? startRect.height - dyNorm : startRect.height + dyNorm;
  const h = maxH >= minH ? clamp(rawH, minH, maxH) : maxH;
  const w = h * k;
  return {
    x: clamp(cx - w * 0.5, 0, 1 - w),
    y: hasN ? anchorY - h : anchorY,
    width: w,
    height: h,
  };
}

function normalizeInitialCrop(initial: CropParams): CropParams {
  const width = clamp(initial.width, MIN_CROP_SIZE, 1);
  const height = clamp(initial.height, MIN_CROP_SIZE, 1);
  return {
    x: clamp(initial.x, 0, 1 - width),
    y: clamp(initial.y, 0, 1 - height),
    width,
    height,
    angle: clamp(initial.angle, MIN_STRAIGHTEN_ANGLE, MAX_STRAIGHTEN_ANGLE),
    aspect: isAspectPreset(initial.aspect) ? initial.aspect : 'free',
  };
}

function cropParamsEqual(a: CropParams, b: CropParams): boolean {
  return (
    a.x === b.x &&
    a.y === b.y &&
    a.width === b.width &&
    a.height === b.height &&
    a.angle === b.angle &&
    a.aspect === b.aspect
  );
}

/**
 * Interactive crop and straighten overlay positioned directly over the viewer photo (`E28`).
 * Stops pointer and wheel events from reaching `ViewerStage` while active.
 */
@Component({
  selector: 'app-crop-overlay',
  templateUrl: './crop-overlay.html',
  styleUrl: './crop-overlay.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    tabindex: '-1',
    role: 'region',
    '[attr.aria-label]': 't.cropRegion',
    '(pointerdown)': 'stopEvent($event)',
    '(pointermove)': 'stopEvent($event)',
    '(pointerup)': 'stopEvent($event)',
    '(pointercancel)': 'stopEvent($event)',
    '(wheel)': 'stopEvent($event)',
    '(gesturestart)': 'stopEvent($event)',
    '(gesturechange)': 'stopEvent($event)',
    '(keydown)': 'onOverlayKeyDown($event)',
  },
})
export class CropOverlay {
  readonly initial = input.required<CropParams>();
  readonly imageSize = input.required<ImageDimensions>();
  readonly disabled = input(false);

  readonly previewChange = output<CropParams>();
  readonly apply = output<CropParams>();
  // eslint-disable-next-line @angular-eslint/no-output-native
  readonly cancel = output<void>();

  protected readonly t = EDITOR_TEXTS;
  protected readonly presets = ASPECT_PRESETS;
  protected readonly handles = HANDLES;
  protected readonly minAngle = MIN_STRAIGHTEN_ANGLE;
  protected readonly maxAngle = MAX_STRAIGHTEN_ANGLE;
  protected readonly angleId = `pc-crop-angle-${++nextOverlayId}`;

  private readonly normalizedInitial = computed(() => normalizeInitialCrop(this.initial()), {
    equal: cropParamsEqual,
  });
  protected readonly draft = linkedSignal<CropParams>(() => this.normalizedInitial());

  protected readonly activeAspect = computed<AspectPreset>(() => {
    const a = this.draft().aspect;
    return isAspectPreset(a) ? a : 'free';
  });

  protected readonly isDefaultCrop = computed(() => {
    const d = this.draft();
    return (
      d.x === 0 &&
      d.y === 0 &&
      d.width === 1 &&
      d.height === 1 &&
      Math.abs(d.angle) < 1e-6 &&
      this.activeAspect() === 'free'
    );
  });

  private readonly doc = inject(DOCUMENT);
  private readonly fieldRef = viewChild.required<ElementRef<HTMLElement>>('field');
  private drag: DragSession | null = null;
  private detachWindowDrag: (() => void) | null = null;
  private lastMoveEvent: Event | null = null;

  constructor() {
    inject(DestroyRef).onDestroy(() => this.endDrag());
  }

  protected presetLabel(preset: AspectPreset): string {
    if (preset === 'free') return this.t.aspectFree;
    if (preset === 'original') return this.t.aspectOriginal;
    return preset;
  }

  protected stopEvent(event: Event): void {
    event.stopPropagation();
  }

  protected onOverlayKeyDown(event: KeyboardEvent): void {
    if (event.isComposing) return;
    if (event.key !== 'Enter') return;
    if (this.disabled()) return;
    const target = event.target as HTMLElement | null;
    if (target?.closest('[data-crop-action="cancel"], [data-crop-action="reset"]')) return;
    event.preventDefault();
    event.stopPropagation();
    this.onApply();
  }

  // ---- Frame & Handle Pointer Dragging ----------------------------------------------------

  protected onMovePointerDown(event: PointerEvent): void {
    if (this.disabled() || event.button !== 0) return;
    event.stopPropagation();
    event.preventDefault();
    this.startDrag('move', event);
  }

  protected onHandlePointerDown(handle: CropHandle, event: PointerEvent): void {
    if (this.disabled() || event.button !== 0) return;
    event.stopPropagation();
    event.preventDefault();
    this.startDrag(handle, event);
  }

  protected onFieldPointerMove(event: PointerEvent): void {
    this.handlePointerMove(event);
  }

  protected onFieldPointerUp(event: PointerEvent): void {
    this.handlePointerUp(event);
  }

  // ---- Keyboard Nudging on Frame & Handles ------------------------------------------------

  protected onMoveKeyDown(event: KeyboardEvent): void {
    if (this.disabled()) return;
    const delta = this.arrowDelta(event);
    if (!delta) return;
    event.preventDefault();
    event.stopPropagation();
    const cur = this.draft();
    const nextRect = moveCropRect(cur, delta[0], delta[1]);
    this.updateDraft({ ...cur, ...nextRect });
  }

  protected onHandleKeyDown(handle: CropHandle, event: KeyboardEvent): void {
    if (this.disabled()) return;
    const delta = this.arrowDelta(event);
    if (!delta) return;
    event.preventDefault();
    event.stopPropagation();
    const cur = this.draft();
    const nextRect = resizeCropRect(
      cur,
      handle,
      delta[0],
      delta[1],
      aspectRatioValue(this.activeAspect(), this.imageSize()),
      this.imageSize(),
    );
    this.updateDraft({ ...cur, ...nextRect });
  }

  // ---- Toolbar Actions --------------------------------------------------------------------

  protected selectAspect(preset: AspectPreset): void {
    if (this.disabled()) return;
    const cur = this.draft();
    const nextRect = applyAspectPreset(cur, preset, this.imageSize());
    this.updateDraft({ ...cur, ...nextRect, aspect: preset });
  }

  protected onAngleInput(event: Event): void {
    if (this.disabled()) return;
    const raw = Number((event.target as HTMLInputElement).value);
    if (!Number.isFinite(raw)) return;
    const angle = clamp(raw, MIN_STRAIGHTEN_ANGLE, MAX_STRAIGHTEN_ANGLE);
    this.updateDraft({ ...this.draft(), angle });
  }

  protected resetAngle(): void {
    if (this.disabled()) return;
    if (this.draft().angle === 0) return;
    this.updateDraft({ ...this.draft(), angle: 0 });
  }

  protected onReset(): void {
    if (this.disabled()) return;
    this.updateDraft({ x: 0, y: 0, width: 1, height: 1, angle: 0, aspect: 'free' });
  }

  protected onCancel(): void {
    this.endDrag();
    this.cancel.emit();
  }

  protected onApply(): void {
    if (this.disabled()) return;
    this.endDrag();
    this.apply.emit(this.draft());
  }

  // ---- Helpers ----------------------------------------------------------------------------

  private startDrag(mode: 'move' | CropHandle, event: PointerEvent): void {
    this.endDrag();
    const cur = this.draft();
    this.drag = {
      pointerId: event.pointerId,
      mode,
      startX: event.clientX,
      startY: event.clientY,
      startRect: { x: cur.x, y: cur.y, width: cur.width, height: cur.height },
    };
    const win = this.doc.defaultView;
    if (win) {
      const onMove = (e: PointerEvent) => this.handlePointerMove(e);
      const onUp = (e: PointerEvent) => this.handlePointerUp(e);
      const onBlur = () => this.endDrag();
      win.addEventListener('pointermove', onMove, true);
      win.addEventListener('pointerup', onUp, true);
      win.addEventListener('pointercancel', onUp, true);
      win.addEventListener('blur', onBlur);
      this.detachWindowDrag = () => {
        win.removeEventListener('pointermove', onMove, true);
        win.removeEventListener('pointerup', onUp, true);
        win.removeEventListener('pointercancel', onUp, true);
        win.removeEventListener('blur', onBlur);
      };
    }
  }

  private handlePointerMove(event: PointerEvent): void {
    if (!this.drag || this.drag.pointerId !== event.pointerId) return;
    if (event === this.lastMoveEvent) return;
    this.lastMoveEvent = event;
    const rect = this.fieldRef().nativeElement.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const dxNorm = (event.clientX - this.drag.startX) / rect.width;
    const dyNorm = (event.clientY - this.drag.startY) / rect.height;
    const nextRect =
      this.drag.mode === 'move'
        ? moveCropRect(this.drag.startRect, dxNorm, dyNorm)
        : resizeCropRect(
            this.drag.startRect,
            this.drag.mode,
            dxNorm,
            dyNorm,
            aspectRatioValue(this.activeAspect(), this.imageSize()),
            this.imageSize(),
          );
    this.updateDraft({ ...this.draft(), ...nextRect });
  }

  private handlePointerUp(event: PointerEvent): void {
    if (!this.drag || this.drag.pointerId !== event.pointerId) return;
    this.endDrag();
  }

  private endDrag(): void {
    this.detachWindowDrag?.();
    this.detachWindowDrag = null;
    this.drag = null;
    this.lastMoveEvent = null;
  }

  private updateDraft(next: CropParams): void {
    this.draft.set(next);
    this.previewChange.emit(next);
  }

  private arrowDelta(event: KeyboardEvent): readonly [number, number] | null {
    const step = event.shiftKey ? KEY_FINE_STEP : KEY_STEP;
    switch (event.key) {
      case 'ArrowLeft':
        return [-step, 0];
      case 'ArrowRight':
        return [step, 0];
      case 'ArrowUp':
        return [0, -step];
      case 'ArrowDown':
        return [0, step];
      default:
        return null;
    }
  }
}

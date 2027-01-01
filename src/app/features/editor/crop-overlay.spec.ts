import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { setLanguage } from '../../core/i18n/i18n';
import type { CropParams } from './editor.store';
import {
  applyAspectPreset,
  ASPECT_PRESETS,
  aspectRatioValue,
  CropHandle,
  CropOverlay,
  CropRect,
  MIN_CROP_SIZE,
  moveCropRect,
  resizeCropRect,
} from './crop-overlay';

function pointerEvent(type: string, init: PointerEventInit = {}): Event {
  const Ev = typeof PointerEvent !== 'undefined' ? PointerEvent : MouseEvent;
  const e = new Ev(type, { bubbles: true, cancelable: true, button: 0, ...init });
  if (!('pointerId' in e)) {
    Object.defineProperty(e, 'pointerId', { value: init.pointerId ?? 1 });
  }
  return e;
}

describe('crop-overlay pure math helpers', () => {
  const landscape = { width: 1500, height: 1000 };
  const portrait = { width: 1000, height: 2000 };

  it('computes exact aspectRatioValue for every preset', () => {
    expect(aspectRatioValue('free', landscape)).toBeNull();
    expect(aspectRatioValue('original', landscape)).toBeCloseTo(1.5, 6);
    expect(aspectRatioValue('original', portrait)).toBeCloseTo(0.5, 6);
    expect(aspectRatioValue('1:1', landscape)).toBe(1);
    expect(aspectRatioValue('3:2', landscape)).toBeCloseTo(1.5, 6);
    expect(aspectRatioValue('4:3', landscape)).toBeCloseTo(4 / 3, 6);
    expect(aspectRatioValue('16:9', landscape)).toBeCloseTo(16 / 9, 6);
    expect(aspectRatioValue('5:4', landscape)).toBeCloseTo(1.25, 6);
  });

  it('centers maximum fitting rect with exact pixel aspect ratio in applyAspectPreset', () => {
    const full: CropRect = { x: 0, y: 0, width: 1, height: 1 };

    // 1:1 on 1500×1000 -> 1000×1000 centered horizontally
    const sq = applyAspectPreset(full, '1:1', landscape);
    expect(sq.height).toBeCloseTo(1, 6);
    expect(sq.width).toBeCloseTo(2 / 3, 6);
    expect(sq.x).toBeCloseTo(1 / 6, 6);
    expect(sq.y).toBeCloseTo(0, 6);
    expect((sq.width * landscape.width) / (sq.height * landscape.height)).toBeCloseTo(1, 6);

    // 16:9 on 1500×1000 -> full width, centered vertically
    const wide = applyAspectPreset(full, '16:9', landscape);
    expect(wide.width).toBeCloseTo(1, 6);
    expect(wide.height).toBeCloseTo(27 / 32, 6);
    expect(wide.x).toBeCloseTo(0, 6);
    expect(wide.y).toBeCloseTo((1 - 27 / 32) / 2, 6);
    expect((wide.width * landscape.width) / (wide.height * landscape.height)).toBeCloseTo(
      16 / 9,
      6,
    );

    // 1:1 on portrait 1000×2000 -> full width, half height, centered vertically
    const portSq = applyAspectPreset(full, '1:1', portrait);
    expect(portSq).toEqual({ x: 0, y: 0.25, width: 1, height: 0.5 });

    // Free preserves existing rect
    const custom: CropRect = { x: 0.1, y: 0.2, width: 0.5, height: 0.4 };
    expect(applyAspectPreset(custom, 'free', landscape)).toEqual(custom);
  });

  it('moves crop rect while preserving dimensions and clamping strictly inside [0..1]', () => {
    const start: CropRect = { x: 0.2, y: 0.3, width: 0.4, height: 0.5 };
    const moved = moveCropRect(start, 0.1, -0.1);
    expect(moved.x).toBeCloseTo(0.3, 6);
    expect(moved.y).toBeCloseTo(0.2, 6);
    expect(moved.width).toBeCloseTo(0.4, 6);
    expect(moved.height).toBeCloseTo(0.5, 6);
    expect(moveCropRect(start, -1, -1)).toEqual({ x: 0, y: 0, width: 0.4, height: 0.5 });
    const clampedHi = moveCropRect(start, 2, 2);
    expect(clampedHi.x).toBeCloseTo(0.6, 6);
    expect(clampedHi.y).toBeCloseTo(0.5, 6);
    expect(clampedHi.width).toBeCloseTo(0.4, 6);
    expect(clampedHi.height).toBeCloseTo(0.5, 6);
  });

  it('resizes cleanly on all 8 handles in free mode with min size 0.05 and [0..1] clamping', () => {
    const start: CropRect = { x: 0.2, y: 0.2, width: 0.6, height: 0.6 };

    // Shrink past minimum from nw
    const minNw = resizeCropRect(start, 'nw', 0.9, 0.9, null, landscape);
    expect(minNw.width).toBeCloseTo(MIN_CROP_SIZE, 6);
    expect(minNw.height).toBeCloseTo(MIN_CROP_SIZE, 6);
    expect(minNw.x + minNw.width).toBeCloseTo(0.8, 6);
    expect(minNw.y + minNw.height).toBeCloseTo(0.8, 6);

    // Expand past [0..1] bounds from se
    const maxSe = resizeCropRect(start, 'se', 0.9, 0.9, null, landscape);
    expect(maxSe.x).toBeCloseTo(0.2, 6);
    expect(maxSe.y).toBeCloseTo(0.2, 6);
    expect(maxSe.width).toBeCloseTo(0.8, 6);
    expect(maxSe.height).toBeCloseTo(0.8, 6);

    // Edge-only handles modify only their own edge
    const n = resizeCropRect(start, 'n', 0.5, -0.1, null, landscape);
    expect(n.x).toBeCloseTo(0.2, 6);
    expect(n.y).toBeCloseTo(0.1, 6);
    expect(n.width).toBeCloseTo(0.6, 6);
    expect(n.height).toBeCloseTo(0.7, 6);

    const s = resizeCropRect(start, 's', 0.5, -0.1, null, landscape);
    expect(s.x).toBeCloseTo(0.2, 6);
    expect(s.y).toBeCloseTo(0.2, 6);
    expect(s.width).toBeCloseTo(0.6, 6);
    expect(s.height).toBeCloseTo(0.5, 6);

    const w = resizeCropRect(start, 'w', 0.1, 0.5, null, landscape);
    expect(w.x).toBeCloseTo(0.3, 6);
    expect(w.y).toBeCloseTo(0.2, 6);
    expect(w.width).toBeCloseTo(0.5, 6);
    expect(w.height).toBeCloseTo(0.6, 6);

    const e = resizeCropRect(start, 'e', 0.1, 0.5, null, landscape);
    expect(e.x).toBeCloseTo(0.2, 6);
    expect(e.y).toBeCloseTo(0.2, 6);
    expect(e.width).toBeCloseTo(0.7, 6);
    expect(e.height).toBeCloseTo(0.6, 6);
  });

  it('maintains exact locked pixel aspect ratio and [0..1] bounds on all 8 handles', () => {
    const ratio = 16 / 9;
    const start = applyAspectPreset({ x: 0, y: 0, width: 1, height: 1 }, '16:9', landscape);
    // Inset slightly so all handles can move both in and out
    const inset: CropRect = {
      x: 0.15,
      y: 0.2,
      width: start.width * 0.5,
      height: start.height * 0.5,
    };

    const handles: readonly CropHandle[] = ['nw', 'n', 'ne', 'e', 'se', 's', 'sw', 'w'];
    for (const handle of handles) {
      for (const [dx, dy] of [
        [0.15, 0.1],
        [-0.15, -0.1],
        [2.0, 2.0],
        [-2.0, -2.0],
      ] as const) {
        const res = resizeCropRect(inset, handle, dx, dy, ratio, landscape);
        expect(res.x, `${handle} x>=0`).toBeGreaterThanOrEqual(-1e-9);
        expect(res.y, `${handle} y>=0`).toBeGreaterThanOrEqual(-1e-9);
        expect(res.x + res.width, `${handle} right<=1`).toBeLessThanOrEqual(1 + 1e-9);
        expect(res.y + res.height, `${handle} bottom<=1`).toBeLessThanOrEqual(1 + 1e-9);
        expect(res.width, `${handle} minW`).toBeGreaterThanOrEqual(MIN_CROP_SIZE - 1e-9);
        expect(res.height, `${handle} minH`).toBeGreaterThanOrEqual(MIN_CROP_SIZE - 1e-9);
        const pixelRatio = (res.width * landscape.width) / (res.height * landscape.height);
        expect(pixelRatio, `${handle} ratio`).toBeCloseTo(ratio, 5);
      }
    }
  });
});

@Component({
  imports: [CropOverlay],
  template: `
    <div
      class="stage-mock"
      tabindex="0"
      role="group"
      (pointerdown)="stageEvents.push('pointerdown')"
      (pointermove)="stageEvents.push('pointermove')"
      (pointerup)="stageEvents.push('pointerup')"
      (wheel)="stageEvents.push('wheel')"
      (keydown)="parentKeys.push($event.key)"
    >
      <app-crop-overlay
        [initial]="initial()"
        [imageSize]="imageSize()"
        [disabled]="disabled()"
        (previewChange)="previews.push($event)"
        (apply)="applied.push($event)"
        (cancel)="cancels = cancels + 1"
      />
    </div>
  `,
})
class CropHost {
  readonly initial = signal<CropParams>({
    x: 0.1,
    y: 0.1,
    width: 0.8,
    height: 0.8,
    angle: 0,
    aspect: 'free',
  });
  readonly imageSize = signal({ width: 1500, height: 1000 });
  readonly disabled = signal(false);
  readonly previews: CropParams[] = [];
  readonly applied: CropParams[] = [];
  readonly stageEvents: string[] = [];
  readonly parentKeys: string[] = [];
  cancels = 0;
}

describe('CropOverlay component', () => {
  afterEach(() => setLanguage('en'));

  function setup() {
    const fixture = TestBed.createComponent(CropHost);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const overlay = el.querySelector<HTMLElement>('app-crop-overlay')!;
    const field = overlay.querySelector<HTMLElement>('.field')!;
    vi.spyOn(field, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 500,
      height: 500,
      right: 500,
      bottom: 500,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    return { fixture, host: fixture.componentInstance, el, overlay, field };
  }

  it('renders frame, rule-of-thirds grid, 8 handles, and all aspect presets', () => {
    const { overlay } = setup();
    expect(overlay.querySelectorAll('.thirds span')).toHaveLength(4);
    expect(overlay.querySelectorAll('.handle')).toHaveLength(8);
    expect(overlay.querySelectorAll('.preset-btn')).toHaveLength(ASPECT_PRESETS.length);
  });

  it('stops pointer and wheel events from bubbling to ViewerStage', () => {
    const { host, overlay, field } = setup();
    const moveArea = overlay.querySelector<HTMLButtonElement>('.move-area')!;
    moveArea.dispatchEvent(pointerEvent('pointerdown', { clientX: 250, clientY: 250 }));
    field.dispatchEvent(pointerEvent('pointermove', { clientX: 260, clientY: 260 }));
    field.dispatchEvent(pointerEvent('pointerup', { clientX: 260, clientY: 260 }));
    overlay.dispatchEvent(new WheelEvent('wheel', { deltaY: -100, bubbles: true }));
    expect(host.stageEvents).toEqual([]);
  });

  it('drags handles and pans frame, emitting previewChange', () => {
    const { fixture, host, overlay, field } = setup();

    // Drag SE handle inward by (-50px, -100px) on 500×500 -> (-0.1, -0.2)
    const se = overlay.querySelector<HTMLButtonElement>('[data-handle="se"]')!;
    se.dispatchEvent(pointerEvent('pointerdown', { clientX: 450, clientY: 450, pointerId: 3 }));
    field.dispatchEvent(pointerEvent('pointermove', { clientX: 400, clientY: 350, pointerId: 3 }));
    field.dispatchEvent(pointerEvent('pointerup', { clientX: 400, clientY: 350, pointerId: 3 }));
    fixture.detectChanges();

    const resized = host.previews.at(-1)!;
    expect(resized.width).toBeCloseTo(0.7, 5);
    expect(resized.height).toBeCloseTo(0.6, 5);

    // Pan frame right by +50px (+0.1) and down by +50px (+0.1)
    const move = overlay.querySelector<HTMLButtonElement>('.move-area')!;
    move.dispatchEvent(pointerEvent('pointerdown', { clientX: 200, clientY: 200, pointerId: 4 }));
    field.dispatchEvent(pointerEvent('pointermove', { clientX: 250, clientY: 250, pointerId: 4 }));
    field.dispatchEvent(pointerEvent('pointerup', { clientX: 250, clientY: 250, pointerId: 4 }));
    fixture.detectChanges();

    const moved = host.previews.at(-1)!;
    expect(moved.x).toBeCloseTo(0.2, 5);
    expect(moved.y).toBeCloseTo(0.2, 5);
  });

  it('applies aspect presets, adjusts straighten angle with dblclick reset, and resets all', () => {
    const { fixture, host, overlay } = setup();

    // Click 1:1 preset
    const sqBtn = overlay.querySelector<HTMLButtonElement>('[data-aspect="1:1"]')!;
    sqBtn.click();
    fixture.detectChanges();
    expect(sqBtn.getAttribute('aria-pressed')).toBe('true');
    const sq = host.previews.at(-1)!;
    expect(sq.aspect).toBe('1:1');
    expect(sq.width).toBeCloseTo(2 / 3, 5);
    expect(sq.height).toBeCloseTo(1, 5);

    // Straighten slider
    const slider = overlay.querySelector<HTMLInputElement>('input[type="range"]')!;
    slider.value = '-3.5';
    slider.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(host.previews.at(-1)!.angle).toBe(-3.5);
    expect(overlay.querySelector('.angle-val')?.textContent?.trim()).toBe('-3.5°');

    // Double-click slider resets angle to 0°
    slider.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    fixture.detectChanges();
    expect(host.previews.at(-1)!.angle).toBe(0);
    expect(overlay.querySelector('.angle-val')?.textContent?.trim()).toBe('0°');

    // Reset button restores full free crop
    overlay.querySelector<HTMLButtonElement>('[data-crop-action="reset"]')!.click();
    fixture.detectChanges();
    expect(host.previews.at(-1)).toEqual({
      x: 0,
      y: 0,
      width: 1,
      height: 1,
      angle: 0,
      aspect: 'free',
    });
  });

  it('handles Apply, Cancel, Enter shortcut (except Cancel/Reset), and does not swallow Escape', () => {
    const { fixture, host, overlay } = setup();

    // Enter on overlay applies crop
    const enterOnOverlay = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    overlay.dispatchEvent(enterOnOverlay);
    fixture.detectChanges();
    expect(enterOnOverlay.defaultPrevented).toBe(true);
    expect(host.applied).toHaveLength(1);

    // Enter on Cancel or Reset does NOT emit apply
    const cancelBtn = overlay.querySelector<HTMLButtonElement>('[data-crop-action="cancel"]')!;
    const resetBtn = overlay.querySelector<HTMLButtonElement>('[data-crop-action="reset"]')!;
    const enterOnCancel = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    cancelBtn.dispatchEvent(enterOnCancel);
    const enterOnReset = new KeyboardEvent('keydown', {
      key: 'Enter',
      bubbles: true,
      cancelable: true,
    });
    resetBtn.dispatchEvent(enterOnReset);
    expect(enterOnCancel.defaultPrevented).toBe(false);
    expect(enterOnReset.defaultPrevented).toBe(false);
    expect(host.applied).toHaveLength(1);

    // Escape bubbles untouched so app escStep cancels crop
    const esc = new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
    overlay.dispatchEvent(esc);
    expect(esc.defaultPrevented).toBe(false);
    expect(host.parentKeys).toContain('Escape');

    // Cancel button emits cancel
    cancelBtn.click();
    expect(host.cancels).toBe(1);

    // Apply button emits apply
    overlay.querySelector<HTMLButtonElement>('[data-crop-action="apply"]')!.click();
    expect(host.applied).toHaveLength(2);
  });

  it('supports keyboard arrow nudging, respects disabled state, and follows i18n', () => {
    const { fixture, host, overlay } = setup();

    // ArrowRight on move-area moves crop box right by 0.02
    const moveArea = overlay.querySelector<HTMLButtonElement>('.move-area')!;
    const right = new KeyboardEvent('keydown', {
      key: 'ArrowRight',
      bubbles: true,
      cancelable: true,
    });
    moveArea.dispatchEvent(right);
    fixture.detectChanges();
    expect(right.defaultPrevented).toBe(true);
    expect(host.previews.at(-1)!.x).toBeCloseTo(0.12, 5);

    // ArrowLeft on SE handle shrinks width by 0.02
    const se = overlay.querySelector<HTMLButtonElement>('[data-handle="se"]')!;
    const shrink = new KeyboardEvent('keydown', {
      key: 'ArrowLeft',
      bubbles: true,
      cancelable: true,
    });
    se.dispatchEvent(shrink);
    fixture.detectChanges();
    expect(shrink.defaultPrevented).toBe(true);
    expect(host.previews.at(-1)!.width).toBeCloseTo(0.78, 5);

    // Disabled blocks apply & mutations, while cancel still works
    host.disabled.set(true);
    fixture.detectChanges();
    const previewsBefore = host.previews.length;
    overlay.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    expect(host.applied).toHaveLength(0);
    expect(host.previews.length).toBe(previewsBefore);
    overlay.querySelector<HTMLButtonElement>('[data-crop-action="cancel"]')!.click();
    expect(host.cancels).toBe(1);

    // Locale switch
    setLanguage('de');
    fixture.detectChanges();
    expect(overlay.querySelector('[data-crop-action="apply"]')?.textContent?.trim()).toBe(
      'Übernehmen',
    );
  });

  it('keeps straighten angle, Reset enabled state and crop draft across parent re-renders with fresh equal initial objects', () => {
    const { fixture, host, overlay } = setup();
    host.initial.set({ x: 0, y: 0, width: 1, height: 1, angle: 0, aspect: 'free' });
    fixture.detectChanges();

    const resetBtn = overlay.querySelector<HTMLButtonElement>('[data-crop-action="reset"]')!;
    const slider = overlay.querySelector<HTMLInputElement>('input[type="range"]')!;
    expect(resetBtn.disabled).toBe(true);
    expect(overlay.querySelector('.angle-val')?.textContent?.trim()).toBe('0°');

    // Simulate parent re-passing a brand-new equal object on every CD after previewChange
    slider.value = '-18.5';
    slider.dispatchEvent(new Event('input'));
    host.initial.set({ x: 0, y: 0, width: 1, height: 1, angle: 0, aspect: 'free' });
    fixture.detectChanges();

    expect(overlay.querySelector('.angle-val')?.textContent?.trim()).toBe('-18.5°');
    expect(slider.value).toBe('-18.5');
    expect(resetBtn.disabled).toBe(false);

    // Apply must emit the dragged angle rather than resetting to 0°
    overlay.querySelector<HTMLButtonElement>('[data-crop-action="apply"]')!.click();
    expect(host.applied.at(-1)?.angle).toBe(-18.5);

    // Genuine change to initial still resets draft
    host.initial.set({ x: 0.1, y: 0.1, width: 0.8, height: 0.8, angle: 4, aspect: '3:2' });
    fixture.detectChanges();
    expect(overlay.querySelector('.angle-val')?.textContent?.trim()).toBe('+4°');
  });

  it('tracks handle drags on window even when pointer moves outside the crop field', () => {
    const { fixture, host, overlay } = setup();
    host.initial.set({ x: 0, y: 0, width: 1, height: 1, angle: 0, aspect: 'free' });
    fixture.detectChanges();

    // Drag NW handle inward with pointermove/pointerup dispatched on window (outside .field)
    const nw = overlay.querySelector<HTMLButtonElement>('[data-handle="nw"]')!;
    nw.dispatchEvent(pointerEvent('pointerdown', { clientX: 0, clientY: 0, pointerId: 9 }));
    window.dispatchEvent(pointerEvent('pointermove', { clientX: 100, clientY: 50, pointerId: 9 }));
    fixture.detectChanges();

    const resized = host.previews.at(-1)!;
    expect(resized.x).toBeCloseTo(0.2, 5);
    expect(resized.y).toBeCloseTo(0.1, 5);
    expect(resized.width).toBeCloseTo(0.8, 5);
    expect(resized.height).toBeCloseTo(0.9, 5);

    // Frame DOM style reflects the updated crop box
    const frame = overlay.querySelector<HTMLElement>('.frame')!;
    expect(frame.style.left).toBe('20%');
    expect(frame.style.top).toBe('10%');
    expect(frame.style.width).toBe('80%');
    expect(frame.style.height).toBe('90%');

    // Pointerup on window cleanly ends the drag so later pointermove is ignored
    window.dispatchEvent(pointerEvent('pointerup', { clientX: 100, clientY: 50, pointerId: 9 }));
    const countAfterUp = host.previews.length;
    window.dispatchEvent(pointerEvent('pointermove', { clientX: 250, clientY: 250, pointerId: 9 }));
    expect(host.previews).toHaveLength(countAfterUp);
  });
});

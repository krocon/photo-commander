import { TestBed } from '@angular/core/testing';
import type { ColorGradeZone } from '../../core/sidecar/sidecar.models';
import { ColorWheel } from './color-wheel';

describe('ColorWheel (M3, A85, E55)', () => {
  function setup(initial: ColorGradeZone = { hue: 0, sat: 0, lum: 0 }) {
    const fixture = TestBed.createComponent(ColorWheel);
    fixture.componentRef.setInput('label', 'Shadows');
    fixture.componentRef.setInput('value', initial);
    const emitted: ColorGradeZone[] = [];
    let starts = 0;
    let ends = 0;
    fixture.componentInstance.valueChange.subscribe((v) => emitted.push(v));
    fixture.componentInstance.gestureStart.subscribe(() => (starts += 1));
    fixture.componentInstance.gestureEnd.subscribe(() => (ends += 1));
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const disc = el.querySelector<HTMLElement>('.wheel-disc')!;
    vi.spyOn(disc, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 100,
      height: 100,
      right: 100,
      bottom: 100,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    return { fixture, el, disc, emitted, getGestureCounts: () => ({ starts, ends }) };
  }

  it('updates hue and saturation on pointer drag and coalesces gestures', () => {
    const { disc, emitted, getGestureCounts } = setup();

    // Drag to top edge (x=50, y=0 -> +90° yellow, sat=100%)
    disc.dispatchEvent(
      new PointerEvent('pointerdown', {
        pointerId: 1,
        button: 0,
        clientX: 50,
        clientY: 0,
        bubbles: true,
      }),
    );
    disc.dispatchEvent(
      new PointerEvent('pointerup', {
        pointerId: 1,
        clientX: 50,
        clientY: 0,
        bubbles: true,
      }),
    );

    expect(getGestureCounts()).toEqual({ starts: 1, ends: 1 });
    expect(emitted.at(-1)).toEqual({ hue: 90, sat: 100, lum: 0 });
  });

  it('supports keyboard arrow nudges, Home/double-click reset, and luminance slider', () => {
    const { el, disc, emitted } = setup({ hue: 0, sat: 0, lum: 0 });

    disc.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    expect(emitted.at(-1)).toEqual({ hue: 0, sat: 8, lum: 0 });

    disc.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }));
    expect(emitted.at(-1)).toEqual({ hue: 0, sat: 0, lum: 0 });

    const lumInput = el.querySelector<HTMLInputElement>('input[type="range"]')!;
    lumInput.value = '25';
    lumInput.dispatchEvent(new Event('input'));
    expect(emitted.at(-1)).toEqual({ hue: 0, sat: 0, lum: 25 });
  });
});

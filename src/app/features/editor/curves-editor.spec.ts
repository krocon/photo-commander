import { Component, signal } from '@angular/core';
import { TestBed } from '@angular/core/testing';
import { setLanguage } from '../../core/i18n/i18n';
import type { Bins } from '../inspector/histogram-math';
import type { CurvePoint } from './edit-math';
import {
  buildCurveParams,
  clampCurvePoint,
  CurvesEditor,
  curveSvgPath,
  DEFAULT_CURVE,
  histogramSvgPaths,
  insertCurvePoint,
  MAX_CURVE_POINTS,
  MIN_POINT_GAP,
  moveCurvePoint,
  normalizeCurvePoints,
  removeCurvePoint,
} from './curves-editor';

function mockBins(): Bins {
  const red = new Uint32Array(256);
  const green = new Uint32Array(256);
  const blue = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    red[i] = i < 128 ? i * 2 : (255 - i) * 2;
    green[i] = 100;
    blue[i] = Math.max(0, 200 - i);
  }
  return { red, green, blue };
}

function pointerEvent(type: string, init: PointerEventInit = {}): Event {
  const Ev = typeof PointerEvent !== 'undefined' ? PointerEvent : MouseEvent;
  const e = new Ev(type, { bubbles: true, cancelable: true, button: 0, ...init });
  if (!('pointerId' in e)) {
    Object.defineProperty(e, 'pointerId', { value: init.pointerId ?? 1 });
  }
  return e;
}

describe('curves-editor pure helpers', () => {
  it('normalizes missing, unsorted, out-of-range, and oversized point lists without mutating input', () => {
    expect(normalizeCurvePoints(undefined)).toEqual(DEFAULT_CURVE);
    expect(normalizeCurvePoints([[0.5, 0.5]])).toEqual(DEFAULT_CURVE);

    const raw: CurvePoint[] = [
      [1.2, 1.5],
      [-0.3, -0.1],
      [0.5, 0.6],
    ];
    const snapshot = raw.map((p) => [...p]);
    expect(normalizeCurvePoints(raw)).toEqual([
      [0, 0],
      [0.5, 0.6],
      [1, 1],
    ]);
    expect(raw).toEqual(snapshot);

    const tooMany: CurvePoint[] = Array.from({ length: 20 }, (_, i) => [i / 19, i / 19] as const);
    expect(normalizeCurvePoints(tooMany)).toHaveLength(MAX_CURVE_POINTS);
  });

  it('clamps interior points and endpoints strictly monotonically within [0..1]', () => {
    const pts: CurvePoint[] = [
      [0, 0],
      [0.4, 0.5],
      [1, 1],
    ];

    // Interior point stays strictly between neighbors by MIN_POINT_GAP
    expect(clampCurvePoint(pts, 1, -0.5, 1.5)).toEqual([MIN_POINT_GAP, 1]);
    expect(clampCurvePoint(pts, 1, 1.5, -0.2)).toEqual([1 - MIN_POINT_GAP, 0]);
    expect(clampCurvePoint(pts, 1, 0.55, 0.72)).toEqual([0.55, 0.72]);

    // First endpoint can slide up to next.x - MIN_POINT_GAP and y in [0..1]
    expect(clampCurvePoint(pts, 0, 0.9, 0.25)).toEqual([0.39, 0.25]);
    expect(clampCurvePoint(pts, 0, -0.4, -0.5)).toEqual([0, 0]);

    // Last endpoint can slide down to prev.x + MIN_POINT_GAP and y in [0..1]
    expect(clampCurvePoint(pts, 2, 0.1, 0.8)).toEqual([0.41, 0.8]);
    expect(clampCurvePoint(pts, 2, 1.5, 1.5)).toEqual([1, 1]);
  });

  it('moves points immutably while preserving strict x monotonicity', () => {
    const pts: CurvePoint[] = [
      [0, 0],
      [0.3, 0.3],
      [0.7, 0.7],
      [1, 1],
    ];
    const moved = moveCurvePoint(pts, 1, 0.95, 0.9);
    expect(moved[1]).toEqual([0.69, 0.9]);
    expect(pts[1]).toEqual([0.3, 0.3]);
    for (let i = 0; i < moved.length - 1; i++) {
      expect(moved[i][0]).toBeLessThanOrEqual(moved[i + 1][0] - MIN_POINT_GAP + 1e-9);
    }
  });

  it('inserts control points sorted, handles edge clicks, rejects tight gaps, and caps at 16 points', () => {
    const base: CurvePoint[] = [
      [0, 0],
      [1, 1],
    ];
    const mid = insertCurvePoint(base, 0.5, 0.75);
    expect(mid).toEqual({
      index: 1,
      points: [
        [0, 0],
        [0.5, 0.75],
        [1, 1],
      ],
    });
    expect(base).toHaveLength(2);

    // Click right on x=0 inserts safely at MIN_POINT_GAP inside the interval
    const nearLeft = insertCurvePoint(base, 0, 0.2);
    expect(nearLeft?.index).toBe(1);
    expect(nearLeft?.points[1]).toEqual([MIN_POINT_GAP, 0.2]);

    // Click before a shifted first endpoint inserts at index 0
    const shifted: CurvePoint[] = [
      [0.2, 0],
      [1, 1],
    ];
    const beforeFirst = insertCurvePoint(shifted, 0.05, 0.1);
    expect(beforeFirst?.index).toBe(0);
    expect(beforeFirst?.points[0]).toEqual([0.05, 0.1]);

    // No horizontal room between closely spaced points -> null
    const tight: CurvePoint[] = [
      [0, 0],
      [0.5, 0.5],
      [0.51, 0.6],
      [1, 1],
    ];
    expect(insertCurvePoint(tight, 0.505, 0.55)).toBeNull();

    // Respect MAX_CURVE_POINTS = 16
    let list: CurvePoint[] = [
      [0, 0],
      [1, 1],
    ];
    for (let i = 1; i < MAX_CURVE_POINTS - 1; i++) {
      const res = insertCurvePoint(list, i / (MAX_CURVE_POINTS - 1), 0.5);
      expect(res).not.toBeNull();
      list = res!.points;
    }
    expect(list).toHaveLength(MAX_CURVE_POINTS);
    expect(insertCurvePoint(list, 0.5, 0.8)).toBeNull();
  });

  it('removes interior points only and never drops below 2 points or removes endpoints', () => {
    const two: CurvePoint[] = [
      [0, 0],
      [1, 1],
    ];
    expect(removeCurvePoint(two, 0)).toBeNull();
    expect(removeCurvePoint(two, 1)).toBeNull();

    const three: CurvePoint[] = [
      [0, 0],
      [0.5, 0.7],
      [1, 1],
    ];
    expect(removeCurvePoint(three, 0)).toBeNull();
    expect(removeCurvePoint(three, 2)).toBeNull();
    expect(removeCurvePoint(three, 1)).toEqual([
      [0, 0],
      [1, 1],
    ]);
    expect(three).toHaveLength(3);
  });

  it('builds clean immutable curve params preserving other non-identity channels', () => {
    const initial: Record<string, unknown> = {
      master: [
        [0, 0],
        [0.5, 0.6],
        [1, 1],
      ],
      red: [
        [0, 0],
        [0.5, 0.4],
        [1, 1],
      ],
    };
    const next = buildCurveParams(initial, 'red', [
      [0, 0],
      [1, 1],
    ]);
    // Red reset to identity -> omitted, master preserved, input untouched
    expect(next).toEqual({
      master: [
        [0, 0],
        [0.5, 0.6],
        [1, 1],
      ],
    });
    expect(initial['red']).toBeDefined();

    // Resetting the last modified channel yields canonical neutral master curve
    const neutral = buildCurveParams(next, 'master', [
      [0, 0],
      [1, 1],
    ]);
    expect(neutral).toEqual({
      master: [
        [0, 0],
        [1, 1],
      ],
    });
  });

  it('generates valid SVG paths for curves and histograms', () => {
    const path = curveSvgPath(DEFAULT_CURVE, 256, 64);
    expect(path.startsWith('M0.0,256.0 ')).toBe(true);
    expect(path.endsWith('L256.0,0.0')).toBe(true);
    expect(path.split(' ')).toHaveLength(65);

    expect(histogramSvgPaths(null)).toBeNull();
    const h = histogramSvgPaths(mockBins(), 256);
    expect(h).not.toBeNull();
    expect(h!.red.startsWith('M0,256')).toBe(true);
    expect(h!.green.endsWith('Z')).toBe(true);
    expect(h!.blue.endsWith('Z')).toBe(true);
  });
});

@Component({
  imports: [CurvesEditor],
  template: `
    <app-curves-editor
      [params]="params()"
      [histogram]="histogram()"
      [disabled]="disabled()"
      (gestureStart)="gestures.push('start')"
      (paramsChange)="onParams($event)"
      (gestureEnd)="gestures.push('end')"
    />
  `,
})
class CurvesHost {
  readonly params = signal<Record<string, unknown>>({
    master: [
      [0, 0],
      [1, 1],
    ],
  });
  readonly histogram = signal<Bins | null>(null);
  readonly disabled = signal(false);
  readonly emitted: Record<string, unknown>[] = [];
  readonly gestures: string[] = [];

  onParams(next: Record<string, unknown>): void {
    this.emitted.push(next);
    this.params.set(next);
  }
}

describe('CurvesEditor component', () => {
  function setup(initial?: Record<string, unknown>) {
    const fixture = TestBed.createComponent(CurvesHost);
    if (initial) fixture.componentInstance.params.set(initial);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const svg = el.querySelector<SVGSVGElement>('svg.plot')!;
    vi.spyOn(svg, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 256,
      height: 256,
      right: 256,
      bottom: 256,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    return { fixture, host: fixture.componentInstance, el, svg };
  }

  it('renders channels, grid, histogram, and switches channels via click and arrow keys', () => {
    const { fixture, host, el } = setup({
      red: [
        [0, 0],
        [0.5, 0.75],
        [1, 1],
      ],
    });
    host.histogram.set(mockBins());
    fixture.detectChanges();

    const tabs = [...el.querySelectorAll<HTMLButtonElement>('[role="tab"]')];
    expect(tabs).toHaveLength(4);
    expect(tabs[0].getAttribute('aria-selected')).toBe('true');
    expect(tabs[1].classList.contains('modified')).toBe(true);

    // Master shows all 3 histogram channel paths
    expect(el.querySelectorAll('.histogram path')).toHaveLength(3);
    expect(el.querySelectorAll('.point')).toHaveLength(2);

    // Switch to red via ArrowRight
    tabs[0].dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true }),
    );
    fixture.detectChanges();
    expect(tabs[1].getAttribute('aria-selected')).toBe('true');
    expect(el.querySelectorAll('.point')).toHaveLength(3);
    expect(el.querySelectorAll('.histogram path')).toHaveLength(1);
    expect(el.querySelector('.histogram .hist-red')).not.toBeNull();
  });

  it('adds a point on SVG pointerdown, drags it smoothly, and emits gesture lifecycle', () => {
    const { fixture, host, el, svg } = setup();

    // Click at center (128, 64) -> norm (0.5, 0.75)
    svg.dispatchEvent(pointerEvent('pointerdown', { clientX: 128, clientY: 64, pointerId: 7 }));
    fixture.detectChanges();

    expect(host.gestures).toEqual(['start']);
    expect(el.querySelectorAll('.point')).toHaveLength(3);
    expect(host.emitted.at(-1)).toEqual({
      master: [
        [0, 0],
        [0.5, 0.75],
        [1, 1],
      ],
    });

    // Drag to (192, 32) -> norm (0.75, 0.875)
    svg.dispatchEvent(pointerEvent('pointermove', { clientX: 192, clientY: 32, pointerId: 7 }));
    fixture.detectChanges();
    expect(host.emitted.at(-1)).toEqual({
      master: [
        [0, 0],
        [0.75, 0.875],
        [1, 1],
      ],
    });

    svg.dispatchEvent(pointerEvent('pointerup', { clientX: 192, clientY: 32, pointerId: 7 }));
    fixture.detectChanges();
    expect(host.gestures).toEqual(['start', 'end']);
  });

  it('drags an existing control point monotonically without adding a duplicate point', () => {
    const initial: Record<string, unknown> = {
      master: [
        [0, 0],
        [0.4, 0.5],
        [1, 1],
      ],
    };
    const { fixture, host, el, svg } = setup(initial);
    const first = el.querySelectorAll('.point')[0];

    // Drag first endpoint past interior point -> clamped to 0.4 - 0.01 = 0.39
    first.dispatchEvent(pointerEvent('pointerdown', { clientX: 0, clientY: 256, pointerId: 9 }));
    svg.dispatchEvent(pointerEvent('pointermove', { clientX: 200, clientY: 192, pointerId: 9 }));
    svg.dispatchEvent(pointerEvent('pointerup', { clientX: 200, clientY: 192, pointerId: 9 }));
    fixture.detectChanges();

    expect(el.querySelectorAll('.point')).toHaveLength(3);
    expect((host.params()['master'] as CurvePoint[])[0]).toEqual([0.39, 0.25]);
    // Original input object remains unmutated
    expect((initial['master'] as CurvePoint[])[0]).toEqual([0, 0]);
  });

  it('removes interior points via dblclick, contextmenu, and Backspace/Delete, protecting endpoints', () => {
    const { fixture, host, el } = setup({
      master: [
        [0, 0],
        [0.25, 0.3],
        [0.5, 0.6],
        [0.75, 0.8],
        [1, 1],
      ],
    });

    // Double-click endpoint 0 -> ignored
    el.querySelectorAll('.point')[0].dispatchEvent(
      new MouseEvent('dblclick', { bubbles: true, cancelable: true }),
    );
    fixture.detectChanges();
    expect(el.querySelectorAll('.point')).toHaveLength(5);

    // Double-click interior point 1 -> removed
    el.querySelectorAll('.point')[1].dispatchEvent(
      new MouseEvent('dblclick', { bubbles: true, cancelable: true }),
    );
    fixture.detectChanges();
    expect(el.querySelectorAll('.point')).toHaveLength(4);

    // Right-click interior point 1 -> removed & default prevented
    const ctx = new MouseEvent('contextmenu', { bubbles: true, cancelable: true });
    el.querySelectorAll('.point')[1].dispatchEvent(ctx);
    fixture.detectChanges();
    expect(ctx.defaultPrevented).toBe(true);
    expect(el.querySelectorAll('.point')).toHaveLength(3);

    // Backspace on remaining interior point 1 -> removed down to 2 endpoints
    const bs = new KeyboardEvent('keydown', { key: 'Backspace', bubbles: true, cancelable: true });
    el.querySelectorAll('.point')[1].dispatchEvent(bs);
    fixture.detectChanges();
    expect(bs.defaultPrevented).toBe(true);
    expect(el.querySelectorAll('.point')).toHaveLength(2);
    expect(host.params()).toEqual({
      master: [
        [0, 0],
        [1, 1],
      ],
    });

    // Delete on endpoint cannot remove below 2 points
    el.querySelectorAll('.point')[1].dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Delete', bubbles: true, cancelable: true }),
    );
    fixture.detectChanges();
    expect(el.querySelectorAll('.point')).toHaveLength(2);
  });

  it('nudges focused point with arrow keys (0.02, Shift=0.005) and prevents default', () => {
    const { fixture, host, el } = setup({
      master: [
        [0, 0],
        [0.5, 0.5],
        [1, 1],
      ],
    });

    const mid = el.querySelectorAll('.point')[1];
    const up = new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true });
    mid.dispatchEvent(up);
    fixture.detectChanges();
    expect(up.defaultPrevented).toBe(true);
    expect((host.params()['master'] as CurvePoint[])[1]).toEqual([0.5, 0.52]);

    const fineRight = new KeyboardEvent('keydown', {
      key: 'ArrowRight',
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    el.querySelectorAll('.point')[1].dispatchEvent(fineRight);
    fixture.detectChanges();
    expect(fineRight.defaultPrevented).toBe(true);
    expect((host.params()['master'] as CurvePoint[])[1]).toEqual([0.505, 0.52]);
  });

  it('resets active channel without affecting other channels and respects disabled state', () => {
    const { fixture, host, el, svg } = setup({
      master: [
        [0, 0],
        [0.5, 0.7],
        [1, 1],
      ],
      blue: [
        [0, 0],
        [0.5, 0.3],
        [1, 1],
      ],
    });

    const resetBtn = el.querySelector<HTMLButtonElement>('.reset-btn')!;
    expect(resetBtn.disabled).toBe(false);
    resetBtn.click();
    fixture.detectChanges();

    // Master reset -> omitted; blue preserved; reset button now disabled on identity master
    expect(host.params()).toEqual({
      blue: [
        [0, 0],
        [0.5, 0.3],
        [1, 1],
      ],
    });
    expect(resetBtn.disabled).toBe(true);

    // Disabled state ignores all edits
    host.disabled.set(true);
    fixture.detectChanges();
    const emittedBefore = host.emitted.length;
    svg.dispatchEvent(pointerEvent('pointerdown', { clientX: 128, clientY: 64, pointerId: 2 }));
    el.querySelectorAll('.point')[0].dispatchEvent(
      new KeyboardEvent('keydown', { key: 'ArrowUp', bubbles: true, cancelable: true }),
    );
    fixture.detectChanges();
    expect(host.emitted.length).toBe(emittedBefore);
  });

  it('follows i18n catalog language changes', () => {
    const { fixture, el } = setup();
    expect(el.querySelector('svg.plot')?.getAttribute('aria-label')).toBe('Tone curve editor');
    setLanguage('de');
    fixture.detectChanges();
    expect(el.querySelector('svg.plot')?.getAttribute('aria-label')).toBe('Farbkurven-Editor');
  });
});

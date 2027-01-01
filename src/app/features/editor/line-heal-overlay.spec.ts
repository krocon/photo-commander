import { TestBed } from '@angular/core/testing';
import { photos } from '../../../testing/fixtures';
import { fakes, openWith } from '../../../testing/setup';
import { LibraryStore } from '../library/library.store';
import { ViewerStore } from '../viewer/viewer.store';
import { EditorStore } from './editor.store';
import { LineHealOverlay, simplifyPolyline } from './line-heal-overlay';

describe('LineHealOverlay (M2, A80, E50)', () => {
  async function setup(
    sampleLabAt?: (nx: number, ny: number) => readonly [number, number, number] | null,
  ) {
    const api = fakes({ host: 'desktop' });
    const list = photos(2);
    await openWith(api.photos, list);
    TestBed.inject(LibraryStore).state.set(api.library.state);
    const viewer = TestBed.inject(ViewerStore);
    const editor = TestBed.inject(EditorStore);
    viewer.show(list[0].id);
    editor.openEditor('edit');
    editor.openLineHeal();
    TestBed.tick();
    const fixture = TestBed.createComponent(LineHealOverlay);
    fixture.componentRef.setInput('imageSize', { width: 1000, height: 800 });
    if (sampleLabAt) fixture.componentRef.setInput('sampleLabAt', sampleLabAt);
    fixture.detectChanges();
    const el = fixture.nativeElement as HTMLElement;
    const svg = el.querySelector('svg')!;
    vi.spyOn(svg, 'getBoundingClientRect').mockReturnValue({
      left: 0,
      top: 0,
      width: 500,
      height: 400,
      right: 500,
      bottom: 400,
      x: 0,
      y: 0,
      toJSON: () => ({}),
    });
    return { fixture, el, editor };
  }

  it('records a simplified polyline stroke, picks the smoother parallel offset, and resizes width via Alt+Wheel', async () => {
    // Upper side (y < 0.5) has noisy luminance; lower side (y > 0.5) is smooth -> auto-offset picks +y
    const sampleLab = (nx: number, ny: number): readonly [number, number, number] =>
      ny < 0.5 ? [0.2 + (Math.round(nx * 20) % 2) * 0.5, 0, 0] : [0.65, 0.04, 0.04];

    const { fixture, el, editor } = await setup(sampleLab);

    el.dispatchEvent(
      new PointerEvent('pointerdown', {
        pointerId: 1,
        button: 0,
        clientX: 100,
        clientY: 200,
        bubbles: true,
      }),
    );
    for (let x = 120; x <= 350; x += 20) {
      el.dispatchEvent(
        new PointerEvent('pointermove', {
          pointerId: 1,
          clientX: x,
          clientY: 200,
          bubbles: true,
        }),
      );
    }
    el.dispatchEvent(
      new PointerEvent('pointerup', {
        pointerId: 1,
        clientX: 350,
        clientY: 200,
        bubbles: true,
      }),
    );
    fixture.detectChanges();

    expect(editor.activeLineStrokes()).toHaveLength(1);
    const stroke = editor.activeLineStrokes()[0];
    expect(stroke.points.length).toBeGreaterThanOrEqual(2);
    expect(stroke.points.length).toBeLessThanOrEqual(24);
    expect(stroke.offset[1]).toBeGreaterThan(0);

    // Alt+Wheel enlarges stroke width
    const before = editor.lineWidth();
    el.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, altKey: true, cancelable: true }));
    expect(editor.lineWidth()).toBeGreaterThan(before);

    // Delete removes the selected stroke
    const handle = el.querySelector<HTMLButtonElement>('.line-handle.source')!;
    expect(handle).toBeTruthy();
    handle.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));
    fixture.detectChanges();
    expect(editor.activeLineStrokes()).toHaveLength(0);
  });

  it('caps Douglas-Peucker polyline reduction at 24 vertices', () => {
    const dense: [number, number][] = [];
    for (let i = 0; i < 120; i++) {
      const t = i / 119;
      dense.push([t, 0.5 + 0.2 * Math.sin(t * Math.PI * 10)]);
    }
    const reduced = simplifyPolyline(dense, 0.002, 24);
    expect(reduced.length).toBeLessThanOrEqual(24);
    expect(reduced.length).toBeGreaterThanOrEqual(2);
  });
});

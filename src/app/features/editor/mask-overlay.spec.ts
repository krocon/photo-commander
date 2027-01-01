import { TestBed } from '@angular/core/testing';
import { photos } from '../../../testing/fixtures';
import { fakes, openWith } from '../../../testing/setup';
import type { MaskBrushShape } from '../../core/sidecar/sidecar.models';
import { LibraryStore } from '../library/library.store';
import { ViewerStore } from '../viewer/viewer.store';
import { readMaskShapes } from './action-chain.logic';
import { EditorStore } from './editor.store';
import { MaskOverlay } from './mask-overlay';

describe('MaskOverlay', () => {
  async function setup() {
    const api = fakes({ host: 'desktop' });
    const list = photos(2);
    await openWith(api.photos, list);
    TestBed.inject(LibraryStore).state.set(api.library.state);
    const viewer = TestBed.inject(ViewerStore);
    const editor = TestBed.inject(EditorStore);
    viewer.show(list[0].id);
    editor.openEditor('edit');
    TestBed.tick();
    const fixture = TestBed.createComponent(MaskOverlay);
    fixture.componentRef.setInput('imageSize', { width: 1000, height: 800 });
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
    return { fixture, el, editor, api };
  }

  it('triggers smart-seed teeth detection on click in teethSeed mode (E38)', async () => {
    const { fixture, el, editor, api } = await setup();
    editor.startTeethSeed(null);
    fixture.detectChanges();

    el.dispatchEvent(
      new PointerEvent('pointerdown', { button: 0, clientX: 250, clientY: 200, bubbles: true }),
    );
    await Promise.resolve();
    fixture.detectChanges();

    expect(api.sidecar.detectMaskCalls).toHaveLength(1);
    expect(api.sidecar.detectMaskCalls[0].seeds).toEqual([{ x: 0.5, y: 0.5 }]);
  });

  it('triggers smart-seed eye detection on click in eyesSeed mode (Design 010 M1, E42)', async () => {
    const { fixture, el, editor, api } = await setup();
    editor.startEyesSeed(null);
    fixture.detectChanges();

    el.dispatchEvent(
      new PointerEvent('pointerdown', { button: 0, clientX: 200, clientY: 160, bubbles: true }),
    );
    await Promise.resolve();
    fixture.detectChanges();

    expect(api.sidecar.detectMaskCalls).toHaveLength(1);
    expect(api.sidecar.detectMaskCalls[0].target).toBe('eyes');
    expect(api.sidecar.detectMaskCalls[0].seeds).toEqual([{ x: 0.4, y: 0.4 }]);
    expect(editor.activeMask()?.params['role']).toBe('eyes');
  });

  it('records brush strokes, temporarily inverts mode with Alt, and resizes with Alt+Wheel (E38)', async () => {
    const { fixture, el, editor } = await setup();
    editor.createBrushMask();
    fixture.detectChanges();
    const maskId = editor.activeMaskId()!;

    // Drag with Alt held in brushAdd mode -> records a `subtract` stroke!
    el.dispatchEvent(
      new PointerEvent('pointerdown', {
        pointerId: 1,
        button: 0,
        clientX: 100,
        clientY: 100,
        altKey: true,
        bubbles: true,
      }),
    );
    el.dispatchEvent(
      new PointerEvent('pointermove', {
        pointerId: 1,
        clientX: 200,
        clientY: 120,
        altKey: true,
        bubbles: true,
      }),
    );
    el.dispatchEvent(
      new PointerEvent('pointerup', {
        pointerId: 1,
        clientX: 200,
        clientY: 120,
        altKey: true,
        bubbles: true,
      }),
    );
    fixture.detectChanges();

    const shapes = readMaskShapes(editor.activeMask()!);
    expect(shapes).toHaveLength(1);
    const stroke = shapes[0] as MaskBrushShape;
    expect(stroke.kind).toBe('brush');
    expect(stroke.mode).toBe('subtract');
    expect(stroke.points.length).toBeGreaterThanOrEqual(2);
    expect(editor.activeMaskId()).toBe(maskId);

    // Alt+Wheel enlarges brush radius
    const before = editor.brushRadius();
    el.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, altKey: true, cancelable: true }));
    expect(editor.brushRadius()).toBeGreaterThan(before);
  });

  it('captures live source Oklab refLab when Brush Auto-Mask is enabled (M2, A82, E52)', async () => {
    const { fixture, el, editor } = await setup();
    const sampledCalls: [number, number][] = [];
    fixture.componentRef.setInput('sampleLabAt', (nx: number, ny: number) => {
      sampledCalls.push([nx, ny]);
      return [0.68, 0.08, 0.06] as const;
    });
    editor.createBrushMask();
    editor.setBrushAutoMask(true);
    editor.setBrushAutoMaskStrength(85);
    editor.setBrushAutoMaskTolerance(0.12);
    fixture.detectChanges();

    el.dispatchEvent(
      new PointerEvent('pointerdown', {
        pointerId: 2,
        button: 0,
        clientX: 150,
        clientY: 200,
        bubbles: true,
      }),
    );
    el.dispatchEvent(
      new PointerEvent('pointermove', {
        pointerId: 2,
        clientX: 250,
        clientY: 200,
        bubbles: true,
      }),
    );
    el.dispatchEvent(
      new PointerEvent('pointerup', {
        pointerId: 2,
        clientX: 250,
        clientY: 200,
        bubbles: true,
      }),
    );
    fixture.detectChanges();

    expect(sampledCalls).toEqual([[0.3, 0.5]]);
    const shapes = readMaskShapes(editor.activeMask()!);
    expect(shapes).toHaveLength(1);
    const stroke = shapes[0] as MaskBrushShape;
    expect(stroke.autoMask).toEqual({
      strength: 85,
      refLab: [0.68, 0.08, 0.06],
      tolerance: 0.12,
    });
  });
});

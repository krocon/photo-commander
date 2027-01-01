import { TestBed } from '@angular/core/testing';
import { photos } from '../../../testing/fixtures';
import { fakes, openWith } from '../../../testing/setup';
import { LibraryStore } from '../library/library.store';
import { ViewerStore } from '../viewer/viewer.store';
import { insertCanonicalRetouchOp } from './action-chain.logic';
import { EditorStore } from './editor.store';
import { SpotOverlay } from './spot-overlay';

describe('SpotOverlay & Spot Heal (Design 010 M2, E41, E43)', () => {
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
    const fixture = TestBed.createComponent(SpotOverlay);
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

  it('adds a healed spot with auto-source on 1-click and allows moving its source handle', async () => {
    const { fixture, el, editor, api } = await setup();
    editor.openSpotHeal();
    fixture.detectChanges();

    el.dispatchEvent(
      new PointerEvent('pointerdown', { button: 0, clientX: 250, clientY: 200, bubbles: true }),
    );
    await Promise.resolve();
    fixture.detectChanges();

    expect(api.sidecar.detectMaskCalls).toHaveLength(1);
    expect(api.sidecar.detectMaskCalls[0].target).toBe('blemishes');
    expect(editor.activeSpots()).toHaveLength(1);
    const created = editor.activeSpots()[0];
    expect(created.target).toEqual([0.5, 0.5]);
    expect(created.source[0]).not.toBe(0.5);

    // Drag source handle to a custom clean patch
    const srcHandle = el.querySelector<HTMLButtonElement>('.spot-handle.source')!;
    expect(srcHandle).toBeTruthy();
    srcHandle.dispatchEvent(
      new PointerEvent('pointerdown', {
        pointerId: 1,
        button: 0,
        clientX: 270,
        clientY: 200,
        bubbles: true,
      }),
    );
    el.dispatchEvent(
      new PointerEvent('pointermove', { pointerId: 1, clientX: 150, clientY: 100, bubbles: true }),
    );
    el.dispatchEvent(
      new PointerEvent('pointerup', { pointerId: 1, clientX: 150, clientY: 100, bubbles: true }),
    );
    fixture.detectChanges();

    expect(editor.activeSpots()[0].source).toEqual([0.3, 0.25]);

    // Alt+Wheel enlarges spot radius
    const rBefore = editor.spotRadius();
    el.dispatchEvent(new WheelEvent('wheel', { deltaY: -120, altKey: true, cancelable: true }));
    expect(editor.spotRadius()).toBeGreaterThan(rBefore);
  });

  it('supports keyboard nudging and Delete on focused spot handles and auto-blemish scan', async () => {
    const { fixture, el, editor, api } = await setup();
    await editor.scanBlemishesAuto();
    editor.openSpotHeal();
    fixture.detectChanges();

    expect(api.sidecar.detectMaskCalls.at(-1)?.target).toBe('blemishes');
    expect(editor.activeSpots().length).toBeGreaterThan(0);

    const targetHandle = el.querySelector<HTMLButtonElement>('.spot-handle.target')!;
    const beforeX = editor.activeSpots()[0].target[0];
    targetHandle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
    fixture.detectChanges();
    expect(editor.activeSpots()[0].target[0]).toBeGreaterThan(beforeX);

    targetHandle.dispatchEvent(new KeyboardEvent('keydown', { key: 'Delete', bubbles: true }));
    fixture.detectChanges();
    expect(editor.activeSpots()).toHaveLength(0);
  });

  it('inserts spotHeal before masked ops in canonical portrait chain order (E41)', () => {
    const existing = [
      { id: 'op_1', op: 'exposure', enabled: true, params: { ev: 0.2 } },
      {
        id: 'op_2',
        op: 'masked',
        enabled: true,
        params: { role: 'eyes', opacity: 100, invert: false, mask: { shapes: [] }, ops: [] },
      },
    ];
    const spotOp = {
      id: 'op_3',
      op: 'spotHeal',
      enabled: true,
      params: { spots: [] },
    };
    const next = insertCanonicalRetouchOp(existing, spotOp);
    expect(next.map((o) => o.op)).toEqual(['exposure', 'spotHeal', 'masked']);
  });
});

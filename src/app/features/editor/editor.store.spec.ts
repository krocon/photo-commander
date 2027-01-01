import { TestBed } from '@angular/core/testing';
import { photo, photos } from '../../../testing/fixtures';
import { fakes, openWith } from '../../../testing/setup';
import type { PhotoSidecar } from '../../core/sidecar/sidecar.models';
import { LibraryStore } from '../library/library.store';
import { PhotosStore } from '../photos/photos.store';
import { LayoutStore } from '../shell/layout.store';
import { ViewerStore } from '../viewer/viewer.store';
import { EditorStore, SAVE_DEBOUNCE_MS } from './editor.store';

function makeSidecar(
  source: string,
  ops: PhotoSidecar['ops'],
  editHash: string | null = 'init-hash',
): PhotoSidecar {
  return {
    source,
    variant: null,
    label: null,
    tags: { rating: 0, color: null, rejected: false },
    ops,
    editHash,
    updatedAt: '2027-01-01T00:00:00Z',
  };
}

async function pass(ms = 0): Promise<void> {
  await vi.advanceTimersByTimeAsync(ms);
  TestBed.tick();
}

describe('EditorStore', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  async function setup(writable = true) {
    const api = fakes({ host: 'desktop' });
    api.library.state = {
      ...api.library.state,
      capabilities: { ...api.library.state.capabilities, writable },
    };
    const list = photos(3);
    const opening = openWith(api.photos, list);
    await pass(0);
    await opening;
    const library = TestBed.inject(LibraryStore);
    library.state.set(api.library.state);
    const viewer = TestBed.inject(ViewerStore);
    const editor = TestBed.inject(EditorStore);
    const store = TestBed.inject(PhotosStore);
    const layout = TestBed.inject(LayoutStore);
    viewer.show(list[0].id);
    TestBed.tick();
    return { api, list, library, viewer, editor, store, layout };
  }

  it('loads sidecar ops on open, debounces saves and updates PhotosStore editHash', async () => {
    const { api, list, editor, store } = await setup(true);
    api.sidecar.sidecars.set(
      list[0].id,
      makeSidecar(list[0].name, [
        { id: 'op_init', op: 'contrast', enabled: true, params: { value: 15 } },
      ]),
    );

    editor.openEditor('edit');
    await pass(0);

    expect(editor.active()).toBe(true);
    expect(editor.ops()).toHaveLength(1);
    expect(editor.ops()[0].op).toBe('contrast');

    // Update slider — debounced, not saved yet
    editor.updateSlider('exposure', { ev: 0.7 });
    expect(editor.dirty()).toBe(true);
    expect(api.sidecar.saveSidecarCalls).toHaveLength(0);

    await pass(SAVE_DEBOUNCE_MS + 20);

    expect(editor.dirty()).toBe(false);
    expect(api.sidecar.saveSidecarCalls).toHaveLength(1);
    expect(api.sidecar.saveSidecarCalls[0].photoId).toBe(list[0].id);
    expect(api.sidecar.saveSidecarCalls[0].ops).toHaveLength(2);
    expect(store.editHashOf(list[0].id)).toBeTruthy();
  });

  it('flushes unsaved edits immediately on photo switch and loads the next photo', async () => {
    const { api, list, editor, store } = await setup(true);
    api.sidecar.sidecars.set(
      list[1].id,
      makeSidecar(list[1].name, [
        { id: 'op_2', op: 'saturation', enabled: true, params: { value: 25 } },
      ]),
    );

    editor.openEditor('edit');
    await pass(0);

    editor.updateSlider('exposure', { ev: 1.2 });
    expect(editor.dirty()).toBe(true);
    expect(api.sidecar.saveSidecarCalls).toHaveLength(0);

    // Switch to photo 2 BEFORE debounce fires -> flushes photo 1 immediately!
    store.step(1);
    await pass(0);

    expect(api.sidecar.saveSidecarCalls).toHaveLength(1);
    expect(api.sidecar.saveSidecarCalls[0].photoId).toBe(list[0].id);
    expect(editor.photoId()).toBe(list[1].id);
    expect(editor.ops().map((o) => o.op)).toEqual(['saturation']);
  });

  it('coalesces continuous slider drags into one undo step and supports mid-chain delete undo', async () => {
    const { editor } = await setup(true);
    editor.openEditor('edit');
    await pass(0);

    editor.addStep('exposure', { ev: 0.5 });
    editor.addStep('contrast', { value: 20 });
    editor.addStep('saturation', { value: 15 });
    const midId = editor.ops()[1].id;

    // Delete middle op
    editor.removeStep(midId);
    expect(editor.ops().map((o) => o.op)).toEqual(['exposure', 'saturation']);

    // Undo restores middle op cleanly
    editor.undo();
    expect(editor.ops().map((o) => o.op)).toEqual(['exposure', 'contrast', 'saturation']);

    // Gesture coalescing: 3 updates inside one drag = 1 undo step
    editor.beginGesture();
    editor.updateSlider('highlights', { value: -10 });
    editor.updateSlider('highlights', { value: -25 });
    editor.updateSlider('highlights', { value: -40 });
    editor.commitGesture();
    expect(editor.ops().at(-1)?.params['value']).toBe(-40);

    editor.undo();
    expect(editor.ops().map((o) => o.op)).toEqual(['exposure', 'contrast', 'saturation']);
    editor.redo();
    expect(editor.ops().at(-1)?.params['value']).toBe(-40);
  });

  it('blocks mutations and saves in read-only mode while still showing existing ops and compare', async () => {
    const { api, list, editor } = await setup(false);
    api.sidecar.sidecars.set(
      list[0].id,
      makeSidecar(list[0].name, [
        { id: 'op_ro', op: 'exposure', enabled: true, params: { ev: 1.0 } },
      ]),
    );

    editor.openEditor('edit');
    await pass(0);

    expect(editor.writable()).toBe(false);
    expect(editor.ops()).toHaveLength(1);

    // Mutations are no-ops
    editor.updateSlider('contrast', { value: 30 });
    editor.removeStep('op_ro');
    editor.resetAll();
    editor.openCrop();
    expect(editor.cropMode()).toBe(false);
    expect(editor.ops()).toHaveLength(1);
    expect(api.sidecar.saveSidecarCalls).toHaveLength(0);

    // Compare still works in read-only mode
    editor.toggleCompare();
    expect(editor.compareMode()).toBe('original');
    expect(editor.renderOps()).toEqual([]);
  });

  it('preserves unknown ops on resetAll and flushes on viewer close', async () => {
    const { api, list, editor, viewer } = await setup(true);
    api.sidecar.sidecars.set(
      list[0].id,
      makeSidecar(list[0].name, [
        { id: 'op_1', op: 'exposure', enabled: true, params: { ev: 0.5 } },
        { id: 'op_future', op: 'futureAiDenoise', enabled: true, params: { strength: 42 } },
      ]),
    );

    editor.openEditor('edit');
    await pass(0);

    editor.resetAll();
    expect(editor.ops().map((o) => o.op)).toEqual(['futureAiDenoise']);

    viewer.close();
    await pass(0);

    expect(editor.active()).toBe(false);
    expect(api.sidecar.saveSidecarCalls).toHaveLength(1);
    expect(api.sidecar.saveSidecarCalls[0].ops.map((o) => o.op)).toEqual(['futureAiDenoise']);
  });

  it('applies and cancels crop cleanly', async () => {
    const { editor } = await setup(true);
    editor.openEditor('edit');
    await pass(0);

    editor.openCrop();
    expect(editor.cropMode()).toBe(true);
    const initialRef = editor.cropInitial();
    expect(initialRef).toEqual({ x: 0, y: 0, width: 1, height: 1, angle: 0, aspect: 'free' });

    // Live preview updates must keep cropInitial stable so the overlay draft is never reset
    editor.updateCropPreview({ x: 0, y: 0, width: 1, height: 1, angle: -12.5, aspect: 'free' });
    expect(editor.cropInitial()).toBe(initialRef);
    expect(editor.renderOps()).toEqual([
      {
        id: '__crop_preview__',
        op: 'crop',
        enabled: true,
        params: { x: 0, y: 0, width: 1, height: 1, angle: -12.5 },
      },
    ]);

    editor.applyCrop({ x: 0.1, y: 0.1, width: 0.8, height: 0.8, angle: -2.5, aspect: '16:9' });
    expect(editor.cropMode()).toBe(false);
    expect(editor.ops()).toHaveLength(1);
    expect(editor.ops()[0].op).toBe('crop');
    expect(editor.ops()[0].params).toEqual({
      x: 0.1,
      y: 0.1,
      width: 0.8,
      height: 0.8,
      angle: -2.5,
      aspect: '16:9',
    });

    // Re-opening crop exposes the saved crop params via cropInitial and renders full-frame straighten preview (-2.5°)
    editor.openCrop();
    expect(editor.cropInitial()).toEqual({
      x: 0.1,
      y: 0.1,
      width: 0.8,
      height: 0.8,
      angle: -2.5,
      aspect: '16:9',
    });
    expect(editor.renderOps()).toEqual([
      {
        id: '__crop_preview__',
        op: 'crop',
        enabled: true,
        params: { x: 0, y: 0, width: 1, height: 1, angle: -2.5 },
      },
    ]);
    editor.cancelCrop();
    expect(editor.cropMode()).toBe(false);
    expect(editor.renderOps()).toHaveLength(1);
    expect(editor.renderOps()[0].params['width']).toBe(0.8);
  });

  it('toggles editor panel open and closed with toggleEditor', async () => {
    const { editor, layout } = await setup(true);
    expect(editor.active()).toBe(false);
    editor.toggleEditor();
    await pass(0);
    expect(editor.active()).toBe(true);
    expect(editor.dockTab()).toBe('edit');
    expect(layout.inspector()).toBe(true);

    editor.toggleEditor();
    await pass(0);
    expect(editor.active()).toBe(false);
    expect(layout.inspector()).toBe(false);
  });

  it('does not crash when current photo is a custom entry', async () => {
    const { editor } = await setup(true);
    expect(photo('custom.arw').format).toBe('raw');
    editor.openEditor('actions');
    await pass(0);
    expect(editor.dockTab()).toBe('actions');
  });

  it('runs 1-click Smart-Seed teeth detection, supports overlay toggle/cycle, brush sizing and undo', async () => {
    const { api, editor } = await setup(true);
    editor.openEditor('edit');
    await pass(0);

    // Start teeth seed tool -> click seed -> creates calibrated masked op
    editor.startTeethSeed(null);
    expect(editor.maskTool()).toBe('teethSeed');
    expect(editor.maskSectionOpen()).toBe(true);

    await editor.detectTeethAtSeed(0.48, 0.42);
    await pass(0);

    expect(api.sidecar.detectMaskCalls).toHaveLength(1);
    expect(api.sidecar.detectMaskCalls[0].target).toBe('teeth');
    expect(api.sidecar.detectMaskCalls[0].seeds).toEqual([{ x: 0.48, y: 0.42 }]);
    expect(editor.maskTool()).toBe('none');
    expect(editor.maskOps()).toHaveLength(1);
    const maskId = editor.activeMaskId()!;
    expect(maskId).toBeTruthy();

    // Append a second mouth region to the same teeth mask (group photo E39)
    editor.startTeethSeed(maskId);
    await editor.detectTeethAtSeed(0.72, 0.45);
    await pass(0);
    expect(editor.maskShapesOf(maskId)).toHaveLength(2);

    // Overlay toggle (O) & style cycle (Shift+O) (E37)
    expect(editor.activeMaskOverlay()).toBeNull();
    editor.toggleMaskOverlay();
    expect(editor.activeMaskOverlay()).toEqual({ opId: maskId, style: 'red' });
    editor.cycleMaskOverlayStyle();
    expect(editor.activeMaskOverlay()).toEqual({ opId: maskId, style: 'cyan' });
    editor.cycleMaskOverlayStyle();
    expect(editor.activeMaskOverlay()).toEqual({ opId: maskId, style: 'alpha' });

    // Brush size adjustment (, / .)
    const r0 = editor.brushRadius();
    editor.adjustBrushRadius(1);
    expect(editor.brushRadius()).toBeGreaterThan(r0);
    editor.adjustBrushRadius(-1);
    expect(editor.brushRadius()).toBeCloseTo(r0, 3);

    // Undo removes the 2nd mouth; second undo removes the teeth mask cleanly
    editor.undo();
    expect(editor.maskShapesOf(maskId)).toHaveLength(1);
    editor.undo();
    expect(editor.maskOps()).toHaveLength(0);
    expect(editor.activeMaskId()).toBeNull();
  });

  it('creates brush, radial, and linear masks and edits sub-ops with undo', async () => {
    const { editor } = await setup(true);
    editor.openEditor('edit');
    await pass(0);

    editor.createRadialMask();
    expect(editor.maskTool()).toBe('radial');
    expect(editor.maskOps()).toHaveLength(1);
    const id = editor.activeMaskId()!;

    editor.updateMaskMeta(id, { opacity: 75, invert: true });
    expect(editor.activeMask()?.params['opacity']).toBe(75);
    expect(editor.activeMask()?.params['invert']).toBe(true);

    editor.updateMaskSubOp(id, 'exposure', { ev: -0.8 });
    const subs = editor.activeMask()?.params['ops'] as {
      op: string;
      params: Record<string, unknown>;
    }[];
    expect(subs.find((s) => s.op === 'exposure')?.params['ev']).toBe(-0.8);

    editor.exitMaskTool();
    expect(editor.maskTool()).toBe('none');

    editor.deleteMask(id);
    expect(editor.maskOps()).toHaveLength(0);
  });

  it('supports momentary peekOriginal without losing split mode and widens split clamp', async () => {
    const { editor } = await setup(true);
    editor.openEditor('edit');
    await pass(0);
    editor.updateSlider('exposure', { ev: 1.0 });

    expect(editor.effectiveCompareMode()).toBe('off');
    expect(editor.renderOps()).toHaveLength(1);

    // Holding original peeks unedited immediately and restores edited on release
    editor.setPeekOriginal(true);
    expect(editor.effectiveCompareMode()).toBe('original');
    expect(editor.renderOps()).toEqual([]);
    editor.setPeekOriginal(false);
    expect(editor.effectiveCompareMode()).toBe('off');
    expect(editor.renderOps()).toHaveLength(1);

    // Peeking while split compare is active temporarily shows full original and restores split
    editor.toggleSplitCompare();
    expect(editor.effectiveCompareMode()).toBe('split');
    editor.setPeekOriginal(true);
    expect(editor.effectiveCompareMode()).toBe('original');
    editor.setPeekOriginal(false);
    expect(editor.effectiveCompareMode()).toBe('split');

    // Crop mode ignores peek and clears any active peek
    editor.openCrop();
    editor.setPeekOriginal(true);
    expect(editor.peekOriginal()).toBe(false);
    editor.cancelCrop();

    // Split slider sweeps nearly edge-to-edge (2%..98%)
    editor.setSplitPos(0);
    expect(editor.splitPos()).toBe(0.02);
    editor.setSplitPos(1);
    expect(editor.splitPos()).toBe(0.98);
  });
});

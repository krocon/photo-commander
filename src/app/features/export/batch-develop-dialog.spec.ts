import { TestBed } from '@angular/core/testing';
import { catalogProblems } from '../../../testing/catalog-check';
import { photo } from '../../../testing/fixtures';
import { fakes, openWith, tick } from '../../../testing/setup';
import { setLanguage } from '../../core/i18n/i18n';
import type { EditOp } from '../../core/sidecar/sidecar.models';
import { DialogService } from '../../shared/dialog/dialog.service';
import { NoticeService } from '../../shared/notices';
import { EditorStore } from '../editor/editor.store';
import { LibraryStore } from '../library/library.store';
import { PhotosStore } from '../photos/photos.store';
import { SelectionStore } from '../photos/selection.store';
import { ViewerStore } from '../viewer/viewer.store';
import { BatchDevelopDialog } from './batch-develop-dialog';
import { EditClipboardStore } from './edit-clipboard.store';
import { EXPORT_TEXTS } from './export-texts';

describe('BatchDevelopDialog', () => {
  const mounted: HTMLElement[] = [];

  afterEach(() => {
    setLanguage('en');
    mounted.splice(0).forEach((el) => el.remove());
  });

  const SAMPLE_OPS: readonly EditOp[] = [
    { id: 'op_1', op: 'exposure', enabled: true, params: { ev: 0.7 } },
    { id: 'op_2', op: 'contrast', enabled: true, params: { value: 15 } },
    {
      id: 'op_3',
      op: 'crop',
      enabled: true,
      params: { x: 0.1, y: 0.1, width: 0.8, height: 0.8, angle: 0 },
    },
    { id: 'op_4', op: 'rotate', enabled: true, params: { degrees: 90 } },
    { id: 'op_5', op: 'flip', enabled: true, params: { horizontal: true, vertical: false } },
  ];

  async function setup(options: { writable?: boolean; ops?: readonly EditOp[] } = {}) {
    const api = fakes({ host: 'desktop', writable: options.writable ?? true });
    TestBed.inject(LibraryStore).state.set(api.library.state);
    const p1 = photo('A.jpg');
    const p2 = photo('B.jpg');
    const p3 = photo('C.jpg');
    await openWith(api.photos, [p1, p2, p3]);
    const photos = TestBed.inject(PhotosStore);
    const selection = TestBed.inject(SelectionStore);
    const clipboard = TestBed.inject(EditClipboardStore);
    const dialogs = TestBed.inject(DialogService);
    const notices = TestBed.inject(NoticeService);
    const viewer = TestBed.inject(ViewerStore);
    const editor = TestBed.inject(EditorStore);

    selection.selectAll([p1.id, p2.id]);
    clipboard.copyFromOps('Source.jpg', options.ops ?? SAMPLE_OPS);
    dialogs.show('batchDevelop');

    const fixture = TestBed.createComponent(BatchDevelopDialog);
    const el = fixture.nativeElement as HTMLElement;
    document.body.append(el);
    mounted.push(el);
    await fixture.whenStable();

    return {
      api,
      p1,
      p2,
      p3,
      photos,
      selection,
      clipboard,
      dialogs,
      notices,
      viewer,
      editor,
      fixture,
      el,
    };
  }

  it('checks Light/Color ops by default and leaves crop, rotate, and flip unchecked', async () => {
    const { el, fixture } = await setup();

    expect(el.textContent).toContain('From Source.jpg');
    expect(el.textContent).toContain('Apply edits to 2 photos');

    const cb = (index: number) => el.querySelector<HTMLInputElement>(`#pc-batch-op-${index}`)!;
    // exposure (0), contrast (1) checked; crop (2), rotate (3), flip (4) unchecked
    expect(cb(0).checked).toBe(true);
    expect(cb(1).checked).toBe(true);
    expect(cb(2).checked).toBe(false);
    expect(cb(3).checked).toBe(false);
    expect(cb(4).checked).toBe(false);

    const submitBtn = el.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(submitBtn.disabled).toBe(false);

    // Quick Deselect all disables submit
    const quickButtons = [...el.querySelectorAll<HTMLButtonElement>('.quick-actions button')];
    quickButtons[1].click();
    fixture.detectChanges();
    expect(cb(0).checked).toBe(false);
    expect(cb(1).checked).toBe(false);
    expect(submitBtn.disabled).toBe(true);

    // Quick Select all checks every op including geometry
    quickButtons[0].click();
    fixture.detectChanges();
    expect(cb(2).checked).toBe(true);
    expect(cb(3).checked).toBe(true);
    expect(cb(4).checked).toBe(true);
    expect(submitBtn.disabled).toBe(false);
  });

  it('submits replaceTypes by default with only checked ops, updates PhotosStore editHash, and closes', async () => {
    const { api, p1, p2, photos, dialogs, notices, el, fixture } = await setup();
    await api.sidecar.saveSidecar('scan-1', p1.id, [
      { id: 'ex_1', op: 'exposure', enabled: true, params: { ev: -0.5 } },
      { id: 'ex_2', op: 'saturation', enabled: true, params: { value: 10 } },
    ]);

    el.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await tick();
    await fixture.whenStable();

    expect(api.sidecar.batchApplyCalls).toHaveLength(1);
    const call = api.sidecar.batchApplyCalls[0];
    expect(call.mode).toBe('replaceTypes');
    expect(call.photoIds).toEqual([p1.id, p2.id]);
    expect(call.ops.map((o) => o.op)).toEqual(['exposure', 'contrast']);

    // Saturation on p1 was kept, exposure replaced, contrast appended
    const p1Sidecar = await api.sidecar.getSidecar('scan-1', p1.id);
    expect(p1Sidecar.ops.map((o) => o.op)).toEqual(['exposure', 'saturation', 'contrast']);
    expect(p1Sidecar.ops[0].params).toEqual({ ev: 0.7 });

    // PhotosStore updated with new editHash
    expect(photos.editHashOf(p1.id)).toBe(p1Sidecar.editHash);
    expect(photos.editHashOf(p2.id)).toBeTruthy();
    expect(notices.notice()?.text).toBe('Applied edits to 2 photos.');
    expect(dialogs.open()).toBeNull();
  });

  it('supports append mode and toggling a geometry op on', async () => {
    const { api, p1, p2, el, fixture } = await setup();
    await api.sidecar.saveSidecar('scan-1', p1.id, [
      { id: 'ex_1', op: 'exposure', enabled: true, params: { ev: -0.5 } },
    ]);

    // Check rotate (index 3) and choose append mode
    const rotateCb = el.querySelector<HTMLInputElement>('#pc-batch-op-3')!;
    rotateCb.click();
    const appendRadio = el.querySelector<HTMLInputElement>('#pc-batch-mode-append')!;
    appendRadio.click();
    fixture.detectChanges();

    el.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await tick();
    await fixture.whenStable();

    expect(api.sidecar.batchApplyCalls[0].mode).toBe('append');
    expect(api.sidecar.batchApplyCalls[0].ops.map((o) => o.op)).toEqual([
      'exposure',
      'contrast',
      'rotate',
    ]);
    const p1Sidecar = await api.sidecar.getSidecar('scan-1', p1.id);
    expect(p1Sidecar.ops.map((o) => o.op)).toEqual(['exposure', 'exposure', 'contrast', 'rotate']);
    expect(p2.id).toBeTruthy();
  });

  it('supports replaceAll mode replacing existing known ops', async () => {
    const { api, p1, el, fixture } = await setup();
    await api.sidecar.saveSidecar('scan-1', p1.id, [
      { id: 'ex_1', op: 'saturation', enabled: true, params: { value: 30 } },
    ]);

    const replaceAllRadio = el.querySelector<HTMLInputElement>('#pc-batch-mode-replaceAll')!;
    replaceAllRadio.click();
    fixture.detectChanges();

    el.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await tick();
    await fixture.whenStable();

    expect(api.sidecar.batchApplyCalls[0].mode).toBe('replaceAll');
    const p1Sidecar = await api.sidecar.getSidecar('scan-1', p1.id);
    expect(p1Sidecar.ops.map((o) => o.op)).toEqual(['exposure', 'contrast']);
  });

  it('targets the viewer photo and refreshes EditorStore when editor is active on it', async () => {
    const { api, p3, viewer, editor, el, fixture } = await setup();
    viewer.show(p3.id);
    editor.openEditor('edit');
    await tick();
    fixture.detectChanges();

    expect(el.textContent).toContain('Apply edits to 1 photo');

    el.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await tick();
    await fixture.whenStable();

    expect(api.sidecar.batchApplyCalls[0].photoIds).toEqual([p3.id]);
    expect(editor.ops().map((o) => o.op)).toEqual(['exposure', 'contrast']);
  });

  it('disables submit when read-only and shows inline FsError on failure', async () => {
    const ro = await setup({ writable: false });
    const submitRo = ro.el.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(submitRo.disabled).toBe(true);
    expect(ro.el.querySelector('.ro-banner')?.textContent).toContain('Read-only');

    TestBed.resetTestingModule();
    const writable = await setup({ writable: true });
    writable.api.sidecar.failBatchApply = { code: 'permission_denied', message: 'denied' };
    writable.el.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await tick();
    await writable.fixture.whenStable();

    expect(writable.el.querySelector('[role="alert"]')?.textContent).toContain('No permission');
    expect(writable.dialogs.open()).toBe('batchDevelop');
  });

  it('renders German translations cleanly and has complete EN/DE catalog parity', async () => {
    const { el, fixture } = await setup();
    expect(catalogProblems()).toEqual([]);

    setLanguage('de');
    fixture.detectChanges();
    expect(el.textContent).toContain(EXPORT_TEXTS.batchTitle);
    expect(el.textContent).toContain('Bearbeitungen einfügen');
    expect(el.textContent).toContain('Bearbeitungen auf 2 Fotos anwenden');
    expect(el.textContent).toContain('Belichtung');
    expect(el.textContent).toContain('Zuschnitt');
    expect(el.textContent).toContain('Gleiche Anpassungstypen ersetzen');
  });
});

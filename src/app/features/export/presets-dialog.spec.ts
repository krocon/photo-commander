import { TestBed } from '@angular/core/testing';
import { photo } from '../../../testing/fixtures';
import { fakes, openWith, tick } from '../../../testing/setup';
import { setLanguage } from '../../core/i18n/i18n';
import type { EditOp, EditPreset } from '../../core/sidecar/sidecar.models';
import { DialogService } from '../../shared/dialog/dialog.service';
import { NoticeService } from '../../shared/notices';
import { EditorStore } from '../editor/editor.store';
import { LibraryStore } from '../library/library.store';
import { PhotosStore } from '../photos/photos.store';
import { SelectionStore } from '../photos/selection.store';
import { ViewerStore } from '../viewer/viewer.store';
import { EditClipboardStore } from './edit-clipboard.store';
import { PresetsDialog } from './presets-dialog';

describe('PresetsDialog', () => {
  const mounted: HTMLElement[] = [];

  afterEach(() => {
    setLanguage('en');
    mounted.splice(0).forEach((el) => el.remove());
  });

  const EXISTING_PRESETS: readonly EditPreset[] = [
    {
      slug: 'warm-film',
      name: 'Warm Film',
      ops: [
        { op: 'exposure', enabled: true, params: { ev: 0.4 } },
        { op: 'whiteBalance', enabled: true, params: { temperature: 12, tint: 0 } },
      ],
      updatedAt: '2026-01-01T00:00:00Z',
    },
    {
      slug: 'crisp-bw',
      name: 'Crisp B&W',
      ops: [
        { op: 'monochrome', enabled: true, params: { red: 0.3, green: 0.59, blue: 0.11 } },
        { op: 'contrast', enabled: true, params: { value: 20 } },
      ],
      updatedAt: '2026-01-02T00:00:00Z',
    },
  ];

  const PHOTO_OPS: readonly EditOp[] = [
    { id: 'op_1', op: 'exposure', enabled: true, params: { ev: 0.6 } },
    { id: 'op_2', op: 'vibrance', enabled: true, params: { value: 18 } },
    { id: 'op_3', op: 'contrast', enabled: false, params: { value: 10 } },
  ];

  async function setup(
    options: {
      writable?: boolean;
      presetsMode?: 'apply' | 'save';
      seedCurrentOps?: readonly EditOp[];
      presets?: readonly EditPreset[];
    } = {},
  ) {
    const api = fakes({ host: 'desktop', writable: options.writable ?? true });
    TestBed.inject(LibraryStore).state.set(api.library.state);
    for (const preset of options.presets ?? EXISTING_PRESETS) {
      api.sidecar.presets.push(structuredClone(preset));
    }
    const p1 = photo('IMG_001.jpg');
    const p2 = photo('IMG_002.jpg');
    await openWith(api.photos, [p1, p2]);
    if (options.seedCurrentOps && options.seedCurrentOps.length > 0) {
      await api.sidecar.saveSidecar('scan-1', p1.id, options.seedCurrentOps);
    }

    const photos = TestBed.inject(PhotosStore);
    const selection = TestBed.inject(SelectionStore);
    const clipboard = TestBed.inject(EditClipboardStore);
    const dialogs = TestBed.inject(DialogService);
    const notices = TestBed.inject(NoticeService);
    const viewer = TestBed.inject(ViewerStore);
    const editor = TestBed.inject(EditorStore);

    photos.setCursor(p1.id);
    selection.selectAll([p1.id, p2.id]);
    clipboard.presetsMode.set(options.presetsMode ?? 'apply');
    dialogs.show('presets');

    const fixture = TestBed.createComponent(PresetsDialog);
    const el = fixture.nativeElement as HTMLElement;
    document.body.append(el);
    mounted.push(el);
    await tick();
    await fixture.whenStable();

    return {
      api,
      p1,
      p2,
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

  it('lists saved presets with op counts and localized op badges', async () => {
    const { el } = await setup({ seedCurrentOps: PHOTO_OPS });

    const cards = [...el.querySelectorAll('.preset-card')];
    expect(cards).toHaveLength(2);
    expect(cards[0].textContent).toContain('Warm Film');
    expect(cards[0].textContent).toContain('2 steps');
    expect(cards[0].textContent).toContain('Exposure');
    expect(cards[0].textContent).toContain('White balance');
    expect(cards[1].textContent).toContain('Crisp B&W');
    expect(cards[1].textContent).toContain('Black & White');
  });

  it('saves a new preset from the current photo ops and focuses name input in save mode', async () => {
    const { api, notices, el, fixture } = await setup({
      presetsMode: 'save',
      seedCurrentOps: PHOTO_OPS,
    });

    const input = el.querySelector<HTMLInputElement>('#pc-preset-name')!;
    expect(document.activeElement).toBe(input);
    expect(el.textContent).toContain('2 active edits will be saved.');

    const saveBtn = el.querySelector<HTMLButtonElement>('.save-btn')!;
    expect(saveBtn.disabled).toBe(true);

    input.value = 'Sunset Glow';
    input.dispatchEvent(new Event('input'));
    fixture.detectChanges();
    expect(saveBtn.disabled).toBe(false);

    el.querySelector('.save-form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await tick();
    await fixture.whenStable();

    expect(api.sidecar.presets.map((p) => p.name)).toContain('Sunset Glow');
    const saved = api.sidecar.presets.find((p) => p.slug === 'sunset-glow')!;
    // Disabled op (contrast) is excluded from templates
    expect(saved.ops.map((o) => o.op)).toEqual(['exposure', 'vibrance']);
    expect(el.querySelectorAll('.preset-card')).toHaveLength(3);
    expect(input.value).toBe('');
    expect(notices.notice()?.text).toBe('Preset “Sunset Glow” saved.');
  });

  it('applies a preset to selected photos using the chosen mode, updates PhotosStore, and closes', async () => {
    const { api, p1, p2, photos, dialogs, notices, el, fixture } = await setup({
      seedCurrentOps: PHOTO_OPS,
    });

    const appendRadio = el.querySelector<HTMLInputElement>('#pc-preset-mode-append')!;
    appendRadio.click();
    fixture.detectChanges();

    const applyButtons = [...el.querySelectorAll<HTMLButtonElement>('.apply-btn')];
    expect(applyButtons[0].textContent?.trim()).toBe('Apply to 2 photos');

    applyButtons[0].click();
    await tick();
    await fixture.whenStable();

    expect(api.sidecar.batchApplyCalls).toHaveLength(1);
    expect(api.sidecar.batchApplyCalls[0].photoIds).toEqual([p1.id, p2.id]);
    expect(api.sidecar.batchApplyCalls[0].mode).toBe('append');
    expect(api.sidecar.batchApplyCalls[0].ops.map((o) => o.op)).toEqual([
      'exposure',
      'whiteBalance',
    ]);
    expect(photos.editHashOf(p2.id)).toBeTruthy();
    expect(notices.notice()?.text).toBe('Applied “Warm Film” to 2 photos.');
    expect(dialogs.open()).toBeNull();
  });

  it('deletes a preset and removes it from the list', async () => {
    const { api, notices, el, fixture } = await setup();

    const deleteButtons = [...el.querySelectorAll<HTMLButtonElement>('.delete-btn')];
    expect(deleteButtons).toHaveLength(2);
    deleteButtons[0].click();
    await tick();
    await fixture.whenStable();

    expect(api.sidecar.presets.map((p) => p.slug)).toEqual(['crisp-bw']);
    expect(el.querySelectorAll('.preset-card')).toHaveLength(1);
    expect(notices.notice()?.text).toBe('Preset “Warm Film” deleted.');
  });

  it('disables save, apply, and delete in read-only mode', async () => {
    const { api, el } = await setup({ writable: false, seedCurrentOps: PHOTO_OPS });

    expect(el.querySelector('.ro-banner')?.textContent).toContain('Read-only');
    const nameInput = el.querySelector<HTMLInputElement>('#pc-preset-name')!;
    const saveBtn = el.querySelector<HTMLButtonElement>('.save-btn')!;
    const applyBtns = [...el.querySelectorAll<HTMLButtonElement>('.apply-btn')];
    const deleteBtns = [...el.querySelectorAll<HTMLButtonElement>('.delete-btn')];

    expect(nameInput.disabled).toBe(true);
    expect(saveBtn.disabled).toBe(true);
    expect(applyBtns.every((b) => b.disabled)).toBe(true);
    expect(deleteBtns.every((b) => b.disabled)).toBe(true);
    expect(api.sidecar.batchApplyCalls).toHaveLength(0);
  });

  it('shows inline FsError alert when saving a preset fails', async () => {
    const { api, el, fixture } = await setup({ seedCurrentOps: PHOTO_OPS });
    api.sidecar.failSavePreset = { code: 'io', message: 'disk full' };

    const input = el.querySelector<HTMLInputElement>('#pc-preset-name')!;
    input.value = 'Fail Preset';
    input.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    el.querySelector('.save-form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await tick();
    await fixture.whenStable();

    expect(el.querySelector('[role="alert"]')?.textContent).toContain('Reading failed.');
  });
});

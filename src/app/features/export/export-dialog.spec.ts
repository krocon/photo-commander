import { TestBed } from '@angular/core/testing';
import { vi } from 'vitest';
import { photo } from '../../../testing/fixtures';
import { fakes, openWith, tick } from '../../../testing/setup';
import type { Host } from '../../core/backend/host';
import { ERROR_TEXTS } from '../../core/errors/fs-error-texts';
import { setLanguage } from '../../core/i18n/i18n';
import { SettingsStore } from '../../core/settings/settings.store';
import { DialogService } from '../../shared/dialog/dialog.service';
import { LibraryStore } from '../library/library.store';
import { PhotosStore } from '../photos/photos.store';
import { SelectionStore } from '../photos/selection.store';
import { ExportDialog } from './export-dialog';

describe('ExportDialog', () => {
  const mounted: HTMLElement[] = [];

  afterEach(() => {
    vi.restoreAllMocks();
    setLanguage('en');
    mounted.splice(0).forEach((el) => el.remove());
  });

  async function setup(
    options: {
      host?: Host;
      writable?: boolean;
      rejectedIds?: readonly string[];
      settings?: Record<string, unknown>;
      manualExport?: boolean;
    } = {},
  ) {
    const api = fakes({
      host: options.host ?? 'desktop',
      writable: options.writable,
    });
    TestBed.inject(LibraryStore).state.set(api.library.state);
    if (options.settings) {
      api.settings.stored = { ...options.settings };
    }
    api.sidecar.manualExport = options.manualExport ?? false;

    const settings = TestBed.inject(SettingsStore);
    await settings.init();

    const p1 = photo('IMG_001.jpg');
    const p2 = photo('IMG_002.jpg');
    const p3 = photo('IMG_003.jpg');
    await openWith(api.photos, [p1, p2, p3]);

    const photos = TestBed.inject(PhotosStore);
    const selection = TestBed.inject(SelectionStore);
    const dialogs = TestBed.inject(DialogService);

    if (options.rejectedIds && options.rejectedIds.length > 0) {
      await photos.setTags(options.rejectedIds, { rejected: true });
    }
    selection.selectAll([p1.id, p2.id, p3.id]);
    dialogs.show('export');

    const fixture = TestBed.createComponent(ExportDialog);
    const el = fixture.nativeElement as HTMLElement;
    document.body.append(el);
    mounted.push(el);
    await fixture.whenStable();

    return { api, p1, p2, p3, photos, selection, dialogs, settings, fixture, el };
  }

  it('shows desktop destination radios (subfolder & folder picker) and conflict policy', async () => {
    const { api, el, fixture } = await setup({
      host: 'desktop',
      settings: { 'editor.defaultExportSubfolder': 'web-export' },
    });

    const subRadio = el.querySelector<HTMLInputElement>('#pc-export-dest-subfolder')!;
    const folderRadio = el.querySelector<HTMLInputElement>('#pc-export-dest-folder')!;
    expect(subRadio.checked).toBe(true);
    expect(folderRadio.checked).toBe(false);
    expect(el.querySelector<HTMLInputElement>('#pc-export-subfolder')!.value).toBe('web-export');
    expect(el.querySelector('#pc-export-conflict-unique')).not.toBeNull();

    // Switch to custom folder — submit disabled until folder picked
    folderRadio.click();
    fixture.detectChanges();
    const submitBtn = el.querySelector<HTMLButtonElement>('button[type="submit"]')!;
    expect(submitBtn.disabled).toBe(true);

    api.sidecar.pickedExportFolder = '/Users/me/Exports';
    el.querySelector<HTMLButtonElement>('.folder-row button')!.click();
    await tick();
    fixture.detectChanges();

    expect(el.querySelector('.folder-path')?.textContent?.trim()).toBe('/Users/me/Exports');
    expect(submitBtn.disabled).toBe(false);
  });

  it('shows direct browser download in server read-only mode and hides conflict policy', async () => {
    const { el } = await setup({ host: 'web', writable: false });

    expect(el.querySelector('#pc-export-dest-subfolder')).toBeNull();
    expect(el.querySelector('#pc-export-dest-folder')).toBeNull();
    expect(el.querySelector('#pc-export-conflict-unique')).toBeNull();
    expect(el.textContent).toContain('Download in browser (file / ZIP)');
    expect(el.textContent).toContain('Read-only mode');
    expect(el.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(false);
  });

  it('shows download (default) and subfolder radios in server writable mode', async () => {
    const { el, fixture } = await setup({ host: 'web', writable: true });

    const dlRadio = el.querySelector<HTMLInputElement>('#pc-export-dest-download')!;
    const subRadio = el.querySelector<HTMLInputElement>('#pc-export-dest-subfolder')!;
    expect(dlRadio.checked).toBe(true);
    expect(el.querySelector('#pc-export-conflict-unique')).toBeNull();

    subRadio.click();
    fixture.detectChanges();
    expect(el.querySelector('#pc-export-subfolder')).not.toBeNull();
    expect(el.querySelector('#pc-export-conflict-unique')).not.toBeNull();
  });

  it('excludes rejected photos by default, updates count on toggle, and disables export when effective count is 0', async () => {
    const { api, p1, p2, p3, photos, el, fixture } = await setup({
      host: 'desktop',
      rejectedIds: ['id-IMG_003.jpg'],
    });

    const toggle = el.querySelector<HTMLInputElement>('#pc-export-exclude-rejected')!;
    expect(toggle.checked).toBe(true);
    expect(el.querySelector('.target-summary')?.textContent?.trim()).toBe(
      '2 of 3 selected photos (1 rejected excluded)',
    );
    expect(el.querySelector<HTMLButtonElement>('button[type="submit"]')!.textContent?.trim()).toBe(
      'Export 2 photos',
    );

    // Unchecking includes all 3 photos
    toggle.click();
    fixture.detectChanges();
    expect(el.querySelector('.target-summary')?.textContent?.trim()).toBe('3 photos selected');
    expect(el.querySelector<HTMLButtonElement>('button[type="submit"]')!.textContent?.trim()).toBe(
      'Export 3 photos',
    );

    // Re-check and mark all photos rejected -> Export button disabled
    toggle.click();
    await photos.setTags([p1.id, p2.id, p3.id], { rejected: true });
    fixture.detectChanges();
    expect(el.querySelector<HTMLButtonElement>('button[type="submit"]')!.disabled).toBe(true);

    // Unreject p1 -> exports only p1
    await photos.setTags([p1.id], { rejected: false });
    fixture.detectChanges();
    el.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await tick();
    expect(api.sidecar.exportRuns[0].request.photoIds).toEqual([p1.id]);
  });

  it('toggles quality slider vs bit depth radios by format and sends configured options', async () => {
    const { api, el, fixture } = await setup({
      host: 'desktop',
      settings: { 'editor.defaultExportFormat': 'webp', 'editor.defaultExportQuality': 85 },
    });

    // Initialized from settings: webp + quality 85
    expect(el.querySelector<HTMLInputElement>('#pc-export-format-webp')!.checked).toBe(true);
    expect(el.querySelector<HTMLInputElement>('#pc-export-quality')!.value).toBe('85');
    expect(el.querySelector('#pc-export-bitdepth-8')).toBeNull();

    // Switch to TIFF -> quality hidden, bit depth radios shown
    el.querySelector<HTMLInputElement>('#pc-export-format-tiff')!.click();
    fixture.detectChanges();
    expect(el.querySelector('#pc-export-quality')).toBeNull();
    const depth16 = el.querySelector<HTMLInputElement>('#pc-export-bitdepth-16')!;
    expect(depth16).not.toBeNull();
    depth16.click();

    // Custom size + Display P3 + uncheck EXIF + overwrite conflict
    const sizeSelect = el.querySelector<HTMLSelectElement>('#pc-export-size')!;
    sizeSelect.value = 'custom';
    sizeSelect.dispatchEvent(new Event('change'));
    fixture.detectChanges();

    const customInput = el.querySelector<HTMLInputElement>('#pc-export-custom-size')!;
    customInput.value = '1600';
    customInput.dispatchEvent(new Event('input'));
    el.querySelector<HTMLInputElement>('#pc-export-colorspace-displayP3')!.click();
    el.querySelector<HTMLInputElement>('#pc-export-keep-exif')!.click();
    el.querySelector<HTMLInputElement>('#pc-export-conflict-overwrite')!.click();
    fixture.detectChanges();

    el.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await tick();

    const req = api.sidecar.exportRuns[0].request;
    expect(req.format).toBe('tiff');
    expect(req.bitDepth).toBe(16);
    expect(req.maxSide).toBe(1600);
    expect(req.colorSpace).toBe('displayP3');
    expect(req.keepExif).toBe(false);
    expect(req.conflict).toBe('overwrite');
    expect(req.destination).toEqual({ kind: 'subfolder', name: 'jpg-out' });
  });

  it('tracks live progress events, blocks accidental close while running, and shows summary on done', async () => {
    const { api, dialogs, el, fixture } = await setup({ host: 'desktop', manualExport: true });

    el.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await tick();
    fixture.detectChanges();

    const progress = el.querySelector<HTMLProgressElement>('#pc-export-progress')!;
    expect(progress).not.toBeNull();
    expect(progress.hasAttribute('value')).toBe(false);

    // Escape during running export does not close dialog accidentally
    el.querySelector('app-modal')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    fixture.detectChanges();
    expect(dialogs.open()).toBe('export');

    const run = api.sidecar.exportRuns[0];
    run.emit({ kind: 'started', total: 3 });
    run.emit({
      kind: 'fileDone',
      id: 'id-IMG_001.jpg',
      outputName: 'IMG_001.jpg',
      done: 1,
      total: 3,
    });
    fixture.detectChanges();

    expect(progress.getAttribute('max')).toBe('3');
    expect(progress.getAttribute('value')).toBe('1');
    expect(el.querySelector('.progress-detail')?.textContent?.trim()).toBe('1 / 3 · IMG_001.jpg');

    run.emit({ kind: 'done', written: 3, skipped: 0, failed: 0, durationMs: 42 });
    fixture.detectChanges();

    expect(el.querySelector('.result-heading')?.textContent?.trim()).toBe('Export complete');
    expect(el.querySelector('.result-summary')?.textContent?.trim()).toBe('3 exported');

    // Close button closes dialog cleanly
    el.querySelector<HTMLButtonElement>('.buttons button')!.click();
    expect(dialogs.open()).toBeNull();
  });

  it('cancels an active export via the Cancel button and aborts the stream signal', async () => {
    const { api, el, fixture } = await setup({ host: 'desktop', manualExport: true });

    el.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await tick();
    fixture.detectChanges();

    const run = api.sidecar.exportRuns[0];
    run.emit({ kind: 'started', total: 3 });
    run.emit({
      kind: 'fileDone',
      id: 'id-IMG_001.jpg',
      outputName: 'IMG_001.jpg',
      done: 1,
      total: 3,
    });
    fixture.detectChanges();

    expect(run.signal?.aborted).toBe(false);
    el.querySelector<HTMLButtonElement>('.buttons button')!.click();
    fixture.detectChanges();

    expect(run.signal?.aborted).toBe(true);
    expect(el.querySelector('.result-summary')?.textContent?.trim()).toBe(
      'Export cancelled (1 file written).',
    );
  });

  it('displays per-file FsError messages on fileFailed (e.g. would_overwrite_original)', async () => {
    const { api, el, fixture } = await setup({ host: 'desktop', manualExport: true });

    el.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await tick();
    fixture.detectChanges();

    const run = api.sidecar.exportRuns[0];
    run.emit({ kind: 'started', total: 1 });
    run.emit({
      kind: 'fileFailed',
      id: 'id-IMG_001.jpg',
      error: { code: 'would_overwrite_original', message: 'would overwrite' },
      done: 1,
      total: 1,
    });
    run.emit({ kind: 'done', written: 0, skipped: 0, failed: 1, durationMs: 5 });
    fixture.detectChanges();

    const errorList = el.querySelector('.error-list')!;
    expect(errorList.textContent).toContain('IMG_001.jpg');
    expect(errorList.textContent).toContain(ERROR_TEXTS.would_overwrite_original);
  });

  it('triggers browser download automatically on downloadToken and renders a manual Download again link', async () => {
    const clickedHrefs: string[] = [];
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
      this: HTMLAnchorElement,
    ) {
      clickedHrefs.push(this.getAttribute('href') ?? '');
    });

    const { el, fixture } = await setup({ host: 'web', writable: false, manualExport: false });

    el.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await tick();
    await fixture.whenStable();

    expect(clickedHrefs).toEqual(['export/tok-test-123']);
    const link = el.querySelector<HTMLAnchorElement>('a.download-link')!;
    expect(link).not.toBeNull();
    expect(link.getAttribute('href')).toBe('export/tok-test-123');
    expect(link.textContent?.trim()).toBe('Download again');
  });

  it('applies built-in export profiles, saves/deletes custom profiles, and sends outputSharpen & watermark', async () => {
    const { api, el, fixture } = await setup({ host: 'desktop' });
    await tick();
    fixture.detectChanges();

    // Built-in Client Preview profile populates size 1600, JPEG 82, outputSharpen 20 & watermark
    const select = el.querySelector<HTMLSelectElement>('#pc-export-profile')!;
    select.value = 'client-preview';
    select.dispatchEvent(new Event('change'));
    fixture.detectChanges();

    expect(el.querySelector<HTMLInputElement>('#pc-export-quality')!.value).toBe('82');
    expect(el.querySelector<HTMLInputElement>('#pc-export-sharpen')!.value).toBe('20');
    expect(el.querySelector<HTMLInputElement>('#pc-export-wm-enable')!.checked).toBe(true);
    expect(el.querySelector<HTMLInputElement>('#pc-export-wm-text')!.value).toBe('PREVIEW');

    // Customize watermark text + tiled position and save as custom profile
    const wmText = el.querySelector<HTMLInputElement>('#pc-export-wm-text')!;
    wmText.value = '© Studio Test';
    wmText.dispatchEvent(new Event('input'));
    el.querySelector<HTMLInputElement>('#pc-export-wm-pos-tiled')!.click();
    fixture.detectChanges();

    const nameInput = el.querySelector<HTMLInputElement>('#pc-export-profile-name')!;
    nameInput.value = 'Studio Proof';
    nameInput.dispatchEvent(new Event('input'));
    fixture.detectChanges();

    const saveBtn = Array.from(
      el.querySelectorAll<HTMLButtonElement>('button[type="button"]'),
    ).find((b) => b.textContent?.trim() === 'Save profile')!;
    saveBtn.click();
    await tick();
    fixture.detectChanges();

    expect(api.sidecar.exportProfiles.some((p) => p.slug === 'studio-proof')).toBe(true);

    // Submit export -> sends outputSharpen + watermark
    el.querySelector('form')!.dispatchEvent(new Event('submit', { cancelable: true }));
    await tick();
    const req = api.sidecar.exportRuns[0].request;
    expect(req.outputSharpen).toBe(20);
    expect(req.watermark).toEqual({
      text: '© Studio Test',
      position: 'tiled',
      opacity: 60,
      scale: 1,
    });
  });
});

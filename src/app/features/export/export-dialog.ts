import { DOCUMENT } from '@angular/common';
import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  inject,
  signal,
} from '@angular/core';
import { HOST } from '../../core/backend/host';
import { startDownload } from '../../core/download';
import { describeFsError, toFsError } from '../../core/errors/fs-error';
import type { PhotoEntry } from '../../core/photos/photos.models';
import { SettingsStore } from '../../core/settings/settings.store';
import { SidecarApi } from '../../core/sidecar/sidecar-api';
import {
  CONFLICT_POLICIES,
  ConflictPolicy,
  EXPORT_COLOR_SPACES,
  EXPORT_FORMATS,
  ExportColorSpace,
  ExportDestination,
  ExportEvent,
  ExportFormat,
  ExportProfile,
  ExportRequest,
  WATERMARK_POSITIONS,
  WatermarkPosition,
  WatermarkSpec,
} from '../../core/sidecar/sidecar.models';
import { DialogService } from '../../shared/dialog/dialog.service';
import { Modal } from '../../shared/dialog/modal';
import { NoticeService } from '../../shared/notices';
import { LibraryStore } from '../library/library.store';
import { PhotosStore } from '../photos/photos.store';
import { SelectionStore } from '../photos/selection.store';
import { ViewerStore } from '../viewer/viewer.store';
import { EXPORT_TEXTS } from './export-texts';

export type SizePreset = 'original' | '1280' | '1920' | '2048' | '3840' | 'custom';
type DestKind = 'subfolder' | 'folder' | 'download';
type ExportPhase = 'idle' | 'running' | 'done' | 'cancelled' | 'error';

export interface ExportFileError {
  readonly id: string;
  readonly name: string;
  readonly message: string;
}

const SIZE_PIXELS = [1280, 1920, 2048, 3840] as const;
const MIN_CUSTOM_SIDE = 64;
const MAX_CUSTOM_SIDE = 16_384;

function isValidSubfolder(raw: string): boolean {
  const trimmed = raw.trim();
  return (
    trimmed.length > 0 &&
    trimmed !== '.' &&
    trimmed !== '..' &&
    !trimmed.includes('/') &&
    !trimmed.includes('\\') &&
    !/\p{Cc}/u.test(trimmed)
  );
}

/**
 * Photo export dialog (`E33`, `A56`, `A57`):
 * configures format, quality/bit-depth, size limit, color space, EXIF preservation, host- and
 * permission-aware destination, conflict policy, live progress bar and stream cancellation.
 */
@Component({
  selector: 'app-export-dialog',
  imports: [Modal],
  templateUrl: './export-dialog.html',
  styleUrl: './export-dialog.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class ExportDialog {
  protected readonly dialogs = inject(DialogService);
  protected readonly library = inject(LibraryStore);
  private readonly host = inject(HOST);
  private readonly sidecar = inject(SidecarApi);
  private readonly photos = inject(PhotosStore);
  private readonly selection = inject(SelectionStore);
  private readonly viewer = inject(ViewerStore);
  private readonly settings = inject(SettingsStore);
  private readonly notices = inject(NoticeService);
  private readonly doc = inject(DOCUMENT);

  protected readonly t = EXPORT_TEXTS;
  protected readonly formats = EXPORT_FORMATS;
  protected readonly colorSpaces = EXPORT_COLOR_SPACES;
  protected readonly conflicts = CONFLICT_POLICIES;
  protected readonly watermarkPositions = WATERMARK_POSITIONS;
  protected readonly sizePixels = SIZE_PIXELS;
  protected readonly isDesktop = this.host === 'desktop';

  // Export profiles (`A87`)
  protected readonly profiles = signal<readonly ExportProfile[]>([]);
  protected readonly selectedProfileSlug = signal<string>('');
  protected readonly newProfileName = signal('');
  protected readonly savingProfile = signal(false);

  protected readonly selectedProfile = computed<ExportProfile | null>(
    () => this.profiles().find((p) => p.slug === this.selectedProfileSlug()) ?? null,
  );
  protected readonly canDeleteSelectedProfile = computed(() => {
    const p = this.selectedProfile();
    return p !== null && !p.builtin && !this.savingProfile();
  });

  // Target selection & rejected exclusion (`E33`: ON by default)
  protected readonly excludeRejected = signal(true);

  protected readonly rawTargets = computed<readonly PhotoEntry[]>(() => {
    if (this.viewer.open()) {
      const photo = this.viewer.photo();
      return photo ? [photo] : [];
    }
    const ids = this.selection.effectiveTargetIds(this.photos.currentPhoto()?.id ?? null);
    const entries: PhotoEntry[] = [];
    for (const id of ids) {
      const entry = this.photos.photoById(id);
      if (entry) entries.push(entry);
    }
    return entries;
  });

  protected readonly effectiveTargets = computed<readonly PhotoEntry[]>(() => {
    const all = this.rawTargets();
    if (!this.excludeRejected()) return all;
    return all.filter((photo) => !this.photos.tagsOf(photo.id).rejected);
  });

  protected readonly excludedCount = computed(
    () => this.rawTargets().length - this.effectiveTargets().length,
  );

  // Format & quality options (seeded from SettingsStore)
  protected readonly format = signal<ExportFormat>(this.settings.get('editor.defaultExportFormat'));
  protected readonly quality = signal<number>(this.settings.get('editor.defaultExportQuality'));
  protected readonly bitDepth = signal<8 | 16>(8);
  protected readonly sizePreset = signal<SizePreset>('original');
  protected readonly customSizeText = signal('2048');
  protected readonly colorSpace = signal<ExportColorSpace>('srgb');
  protected readonly keepExif = signal(true);
  protected readonly outputSharpen = signal(0);

  // Pure-Rust text watermark (`A87`)
  protected readonly watermarkEnabled = signal(false);
  protected readonly watermarkText = signal('');
  protected readonly watermarkPosition = signal<WatermarkPosition>('bottomRight');
  protected readonly watermarkOpacity = signal(65);
  protected readonly watermarkScale = signal(1.0);
  protected readonly watermarkScalePct = computed(() => Math.round(this.watermarkScale() * 100));

  protected readonly watermarkTextInvalid = computed(() => {
    if (!this.watermarkEnabled()) return false;
    const trimmed = this.watermarkText().trim();
    return trimmed.length === 0 || trimmed.length > 80 || /\p{Cc}/u.test(trimmed);
  });

  protected readonly showQuality = computed(
    () => this.format() === 'jpeg' || this.format() === 'webp',
  );
  protected readonly showBitDepth = computed(
    () => this.format() === 'png' || this.format() === 'tiff',
  );

  protected readonly customSizeValue = computed<number | null>(() => {
    const raw = this.customSizeText().trim();
    if (!/^\d+$/.test(raw)) return null;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < MIN_CUSTOM_SIDE || n > MAX_CUSTOM_SIDE) return null;
    return n;
  });

  protected readonly customSizeInvalid = computed(
    () => this.sizePreset() === 'custom' && this.customSizeValue() === null,
  );

  protected readonly resolvedMaxSide = computed<number | null>(() => {
    const preset = this.sizePreset();
    if (preset === 'original') return null;
    if (preset === 'custom') return this.customSizeValue();
    return Number(preset);
  });

  // Destination (host & writable aware, `E33`)
  private readonly selectedDestKind = signal<DestKind>(this.isDesktop ? 'subfolder' : 'download');
  protected readonly subfolder = signal<string>(this.settings.get('editor.defaultExportSubfolder'));
  protected readonly customFolder = signal<string | null>(null);
  protected readonly conflict = signal<ConflictPolicy>('unique');
  protected readonly pickingFolder = signal(false);

  protected readonly serverReadOnly = computed(() => !this.isDesktop && !this.library.writable());
  protected readonly serverWritable = computed(() => !this.isDesktop && this.library.writable());

  protected readonly destKind = computed<DestKind>(() => {
    const chosen = this.selectedDestKind();
    if (this.isDesktop) return chosen === 'folder' ? 'folder' : 'subfolder';
    if (!this.library.writable()) return 'download';
    return chosen === 'subfolder' ? 'subfolder' : 'download';
  });

  protected readonly showConflict = computed(() => this.destKind() !== 'download');
  protected readonly subfolderInvalid = computed(
    () => this.destKind() === 'subfolder' && !isValidSubfolder(this.subfolder()),
  );

  protected readonly canExport = computed(() => {
    if (this.phase() !== 'idle') return false;
    if (!this.photos.opened()) return false;
    if (this.effectiveTargets().length === 0) return false;
    if (this.customSizeInvalid()) return false;
    if (this.watermarkTextInvalid()) return false;
    const dest = this.destKind();
    if (dest === 'subfolder' && !isValidSubfolder(this.subfolder())) return false;
    if (dest === 'folder' && !this.customFolder()) return false;
    return true;
  });

  // Run & progress state
  protected readonly phase = signal<ExportPhase>('idle');
  protected readonly started = signal(false);
  protected readonly doneCount = signal(0);
  protected readonly totalCount = signal(0);
  protected readonly writtenCount = signal(0);
  protected readonly skippedCount = signal(0);
  protected readonly failedCount = signal(0);
  protected readonly lastOutputName = signal('');
  protected readonly fileErrors = signal<readonly ExportFileError[]>([]);
  protected readonly downloadToken = signal<string | null>(null);
  protected readonly error = signal<string | null>(null);

  protected readonly downloadUrl = computed(() => {
    const token = this.downloadToken();
    return token ? this.sidecar.exportDownloadUrl(token) : null;
  });

  protected readonly progressText = computed(() => {
    if (!this.started()) return this.t.exportStarting;
    return this.t.exportProgressText(this.doneCount(), this.totalCount(), this.lastOutputName());
  });

  private controller: AbortController | null = null;
  private destroyed = false;

  constructor() {
    void this.loadProfiles();
    inject(DestroyRef).onDestroy(() => {
      this.destroyed = true;
      this.controller?.abort();
      this.controller = null;
    });
  }

  private async loadProfiles(): Promise<void> {
    try {
      const list = await this.sidecar.listExportProfiles();
      if (!this.destroyed) this.profiles.set(list);
    } catch {
      // ignore non-fatal profile load failures
    }
  }

  protected onProfileSelect(event: Event): void {
    const slug = (event.target as HTMLSelectElement).value;
    this.selectedProfileSlug.set(slug);
    const prof = this.profiles().find((p) => p.slug === slug);
    if (!prof) return;
    this.format.set(prof.format);
    this.quality.set(prof.quality);
    if (prof.bitDepth === 8 || prof.bitDepth === 16) this.bitDepth.set(prof.bitDepth);
    if (prof.maxSide == null) {
      this.sizePreset.set('original');
    } else if ((SIZE_PIXELS as readonly number[]).includes(prof.maxSide)) {
      this.sizePreset.set(String(prof.maxSide) as SizePreset);
    } else {
      this.sizePreset.set('custom');
      this.customSizeText.set(String(prof.maxSide));
    }
    this.colorSpace.set(prof.colorSpace);
    this.keepExif.set(prof.keepExif);
    this.outputSharpen.set(prof.outputSharpen ?? 0);
    if (prof.watermark) {
      this.watermarkEnabled.set(true);
      this.watermarkText.set(prof.watermark.text);
      this.watermarkPosition.set(prof.watermark.position);
      this.watermarkOpacity.set(Math.round(prof.watermark.opacity));
      this.watermarkScale.set(prof.watermark.scale);
    } else {
      this.watermarkEnabled.set(false);
    }
  }

  protected onNewProfileNameInput(event: Event): void {
    this.newProfileName.set((event.target as HTMLInputElement).value);
  }

  protected async saveCurrentProfile(): Promise<void> {
    const name = this.newProfileName().trim();
    if (!name || this.savingProfile() || this.watermarkTextInvalid() || this.customSizeInvalid()) {
      return;
    }
    this.savingProfile.set(true);
    this.error.set(null);
    try {
      const saved = await this.sidecar.saveExportProfile({
        name,
        format: this.format(),
        quality: this.quality(),
        ...(this.showBitDepth() ? { bitDepth: this.bitDepth() } : {}),
        maxSide: this.resolvedMaxSide(),
        colorSpace: this.colorSpace(),
        keepExif: this.keepExif(),
        ...(this.outputSharpen() > 0 ? { outputSharpen: this.outputSharpen() } : {}),
        ...(this.buildWatermark() ? { watermark: this.buildWatermark() } : {}),
      });
      if (this.destroyed) return;
      const list = await this.sidecar.listExportProfiles();
      if (this.destroyed) return;
      this.profiles.set(list);
      this.selectedProfileSlug.set(saved.slug);
      this.newProfileName.set('');
      this.notices.show(this.t.exportProfileSaved(saved.name), 'info');
    } catch (err) {
      if (!this.destroyed) this.error.set(describeFsError(toFsError(err)));
    } finally {
      if (!this.destroyed) this.savingProfile.set(false);
    }
  }

  protected async deleteSelectedProfile(): Promise<void> {
    const prof = this.selectedProfile();
    if (!prof || prof.builtin || this.savingProfile()) return;
    this.savingProfile.set(true);
    this.error.set(null);
    try {
      await this.sidecar.deleteExportProfile(prof.slug);
      if (this.destroyed) return;
      const list = await this.sidecar.listExportProfiles();
      if (this.destroyed) return;
      this.profiles.set(list);
      this.selectedProfileSlug.set('');
      this.notices.show(this.t.exportProfileDeleted(prof.name), 'info');
    } catch (err) {
      if (!this.destroyed) this.error.set(describeFsError(toFsError(err)));
    } finally {
      if (!this.destroyed) this.savingProfile.set(false);
    }
  }

  protected onOutputSharpenInput(event: Event): void {
    const v = Number((event.target as HTMLInputElement).value);
    if (Number.isFinite(v)) this.outputSharpen.set(Math.max(0, Math.min(100, Math.round(v))));
  }

  protected onWatermarkToggle(event: Event): void {
    const checked = (event.target as HTMLInputElement).checked;
    this.watermarkEnabled.set(checked);
    if (checked && !this.watermarkText().trim()) {
      this.watermarkText.set('PREVIEW');
    }
  }

  protected onWatermarkTextInput(event: Event): void {
    this.watermarkText.set((event.target as HTMLInputElement).value);
  }

  protected setWatermarkPosition(pos: WatermarkPosition): void {
    this.watermarkPosition.set(pos);
  }

  protected onWatermarkOpacityInput(event: Event): void {
    const v = Number((event.target as HTMLInputElement).value);
    if (Number.isFinite(v)) this.watermarkOpacity.set(Math.max(5, Math.min(100, Math.round(v))));
  }

  protected onWatermarkScaleInput(event: Event): void {
    const v = Number((event.target as HTMLInputElement).value);
    if (Number.isFinite(v)) this.watermarkScale.set(Math.max(0.5, Math.min(2.0, v / 100)));
  }

  private buildWatermark(): WatermarkSpec | null {
    if (!this.watermarkEnabled()) return null;
    const text = this.watermarkText().trim();
    if (!text) return null;
    return {
      text,
      position: this.watermarkPosition(),
      opacity: this.watermarkOpacity(),
      scale: this.watermarkScale(),
    };
  }

  protected onModalClose(): void {
    // Prevent accidental close while an export is actively running.
    if (this.phase() === 'running') return;
    this.dialogs.close();
  }

  protected onExcludeRejectedChange(event: Event): void {
    this.excludeRejected.set((event.target as HTMLInputElement).checked);
  }

  protected setFormat(format: ExportFormat): void {
    this.format.set(format);
  }

  protected onQualityInput(event: Event): void {
    const value = Number((event.target as HTMLInputElement).value);
    if (Number.isFinite(value)) this.quality.set(Math.max(60, Math.min(100, Math.round(value))));
  }

  protected setBitDepth(depth: 8 | 16): void {
    this.bitDepth.set(depth);
  }

  protected onSizePresetChange(event: Event): void {
    this.sizePreset.set((event.target as HTMLSelectElement).value as SizePreset);
  }

  protected onCustomSizeInput(event: Event): void {
    this.customSizeText.set((event.target as HTMLInputElement).value);
  }

  protected setColorSpace(space: ExportColorSpace): void {
    this.colorSpace.set(space);
  }

  protected onKeepExifChange(event: Event): void {
    this.keepExif.set((event.target as HTMLInputElement).checked);
  }

  protected setDestKind(kind: DestKind): void {
    this.selectedDestKind.set(kind);
  }

  protected onSubfolderInput(event: Event): void {
    this.subfolder.set((event.target as HTMLInputElement).value);
  }

  protected setConflict(policy: ConflictPolicy): void {
    this.conflict.set(policy);
  }

  protected async browseFolder(): Promise<void> {
    if (!this.isDesktop || this.pickingFolder() || this.phase() !== 'idle') return;
    this.pickingFolder.set(true);
    this.error.set(null);
    try {
      const picked = await this.sidecar.pickExportFolder(this.customFolder());
      if (this.destroyed) return;
      if (picked) {
        this.customFolder.set(picked);
        this.selectedDestKind.set('folder');
      }
    } catch (err) {
      if (!this.destroyed) this.error.set(describeFsError(toFsError(err)));
    } finally {
      if (!this.destroyed) this.pickingFolder.set(false);
    }
  }

  protected async startExport(event: Event): Promise<void> {
    event.preventDefault();
    if (!this.canExport()) return;
    const scanId = this.photos.opened()?.scanId;
    const targets = this.effectiveTargets();
    if (!scanId || targets.length === 0) return;

    const destination = this.buildDestination();
    if (!destination) return;

    const watermark = this.buildWatermark();
    const request: ExportRequest = {
      scanId,
      photoIds: targets.map((p) => p.id),
      format: this.format(),
      quality: this.quality(),
      ...(this.showBitDepth() ? { bitDepth: this.bitDepth() } : {}),
      maxSide: this.resolvedMaxSide(),
      colorSpace: this.colorSpace(),
      keepExif: this.keepExif(),
      destination,
      conflict: this.showConflict() ? this.conflict() : 'unique',
      ...(this.outputSharpen() > 0 ? { outputSharpen: this.outputSharpen() } : {}),
      ...(watermark ? { watermark } : {}),
    };

    const controller = new AbortController();
    this.controller = controller;
    this.phase.set('running');
    this.started.set(false);
    this.doneCount.set(0);
    this.totalCount.set(targets.length);
    this.writtenCount.set(0);
    this.skippedCount.set(0);
    this.failedCount.set(0);
    this.lastOutputName.set('');
    this.fileErrors.set([]);
    this.downloadToken.set(null);
    this.error.set(null);

    try {
      const res = await this.sidecar.exportPhotos(request, {
        onEvent: (ev) => this.handleEvent(ev, controller),
        onLost: () => this.handleLost(controller),
        signal: controller.signal,
      });
      if (!this.destroyed && !controller.signal.aborted && this.phase() === 'running') {
        this.totalCount.set(res.total);
      }
    } catch (err) {
      if (this.destroyed || controller.signal.aborted) return;
      this.controller = null;
      this.phase.set('error');
      this.error.set(describeFsError(toFsError(err)));
    }
  }

  protected cancelExport(): void {
    if (this.phase() !== 'running') return;
    const controller = this.controller;
    this.controller = null;
    controller?.abort();
    this.phase.set('cancelled');
  }

  private buildDestination(): ExportDestination | null {
    const dest = this.destKind();
    if (dest === 'download') return { kind: 'download' };
    if (dest === 'subfolder') {
      const name = this.subfolder().trim();
      return isValidSubfolder(name) ? { kind: 'subfolder', name } : null;
    }
    const path = this.customFolder();
    return path ? { kind: 'folder', path } : null;
  }

  private handleEvent(event: ExportEvent, controller: AbortController): void {
    if (this.destroyed || controller.signal.aborted) return;
    switch (event.kind) {
      case 'started':
        this.started.set(true);
        this.totalCount.set(event.total);
        return;
      case 'fileDone':
        this.started.set(true);
        this.doneCount.set(event.done);
        this.totalCount.set(event.total);
        this.writtenCount.update((n) => n + 1);
        this.lastOutputName.set(event.outputName);
        return;
      case 'fileSkipped':
        this.started.set(true);
        this.doneCount.set(event.done);
        this.totalCount.set(event.total);
        this.skippedCount.update((n) => n + 1);
        return;
      case 'fileFailed': {
        this.started.set(true);
        this.doneCount.set(event.done);
        this.totalCount.set(event.total);
        this.failedCount.update((n) => n + 1);
        const name = this.photos.photoById(event.id)?.name ?? event.id;
        const message = describeFsError(toFsError(event.error));
        this.fileErrors.update((list) => [...list, { id: event.id, name, message }]);
        return;
      }
      case 'done': {
        this.controller = null;
        this.started.set(true);
        this.doneCount.set(this.totalCount());
        this.writtenCount.set(event.written);
        this.skippedCount.set(event.skipped);
        this.failedCount.set(event.failed);
        this.phase.set('done');
        this.notices.show(
          this.t.exportSummary(event.written, event.skipped, event.failed),
          event.failed > 0 && event.written === 0 ? 'error' : 'info',
        );
        if (event.downloadToken) {
          this.downloadToken.set(event.downloadToken);
          startDownload(this.doc, this.sidecar.exportDownloadUrl(event.downloadToken));
        }
        return;
      }
      case 'cancelled':
        this.controller = null;
        this.writtenCount.set(event.written);
        this.phase.set('cancelled');
        return;
    }
  }

  private handleLost(controller: AbortController): void {
    if (this.destroyed || controller.signal.aborted || this.phase() !== 'running') return;
    this.controller = null;
    this.phase.set('error');
    this.error.set(this.t.exportLostConnection);
  }
}

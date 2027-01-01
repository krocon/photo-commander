import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  inject,
  signal,
} from '@angular/core';
import { describeFsError, toFsError } from '../../core/errors/fs-error';
import { SidecarApi } from '../../core/sidecar/sidecar-api';
import {
  BATCH_OP_MODES,
  BatchOpMode,
  EditOpTemplate,
  EditPreset,
} from '../../core/sidecar/sidecar.models';
import { DialogService } from '../../shared/dialog/dialog.service';
import { Modal } from '../../shared/dialog/modal';
import { Icon } from '../../shared/icon';
import { NoticeService } from '../../shared/notices';
import { cloneOps } from '../editor/action-chain.logic';
import { EditorStore } from '../editor/editor.store';
import { LibraryStore } from '../library/library.store';
import { PhotosStore } from '../photos/photos.store';
import { SelectionStore } from '../photos/selection.store';
import { ViewerStore } from '../viewer/viewer.store';
import { EditClipboardStore } from './edit-clipboard.store';
import { EXPORT_TEXTS } from './export-texts';
import { opDisplayName, opDisplaySummary, opsToTemplates } from './op-format';

/**
 * Presets manager dialog (`E32`): save the current photo's active edits as a reusable preset,
 * inspect saved presets, apply any preset to the selected photos, or delete presets.
 */
@Component({
  selector: 'app-presets-dialog',
  imports: [Modal, Icon],
  templateUrl: './presets-dialog.html',
  styleUrl: './presets-dialog.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class PresetsDialog {
  protected readonly dialogs = inject(DialogService);
  protected readonly clipboard = inject(EditClipboardStore);
  protected readonly library = inject(LibraryStore);
  private readonly sidecar = inject(SidecarApi);
  private readonly photos = inject(PhotosStore);
  private readonly selection = inject(SelectionStore);
  private readonly viewer = inject(ViewerStore);
  private readonly editor = inject(EditorStore);
  private readonly notices = inject(NoticeService);

  protected readonly t = EXPORT_TEXTS;
  protected readonly modes = BATCH_OP_MODES;

  protected readonly presets = signal<readonly EditPreset[]>([]);
  protected readonly loading = signal(true);
  protected readonly currentOps = signal<readonly EditOpTemplate[]>([]);
  protected readonly loadingCurrentOps = signal(false);
  protected readonly presetName = signal('');
  protected readonly mode = signal<BatchOpMode>('replaceTypes');
  protected readonly saving = signal(false);
  protected readonly busySlug = signal<string | null>(null);
  protected readonly error = signal<string | null>(null);

  protected readonly busy = computed(() => this.saving() || this.busySlug() !== null);

  protected readonly targetIds = computed<readonly string[]>(() => {
    if (this.viewer.open()) {
      const photo = this.viewer.photo();
      return photo ? [photo.id] : [];
    }
    return this.selection.effectiveTargetIds(this.photos.currentPhoto()?.id ?? null);
  });

  protected readonly canSave = computed(
    () =>
      this.library.writable() &&
      !this.busy() &&
      !this.loadingCurrentOps() &&
      this.presetName().trim().length > 0 &&
      this.currentOps().length > 0,
  );

  protected readonly canApply = computed(
    () =>
      this.library.writable() &&
      !this.busy() &&
      this.photos.opened() !== null &&
      this.targetIds().length > 0,
  );

  private destroyed = false;

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      this.destroyed = true;
    });
    void this.loadPresets();
    void this.loadCurrentPhotoOps();
  }

  protected opName(op: string): string {
    return opDisplayName(op);
  }

  protected opSummary(op: EditOpTemplate): string {
    return opDisplaySummary(op);
  }

  protected onNameInput(event: Event): void {
    this.presetName.set((event.target as HTMLInputElement).value);
  }

  protected setMode(mode: BatchOpMode): void {
    this.mode.set(mode);
  }

  protected async savePreset(event: Event): Promise<void> {
    event.preventDefault();
    if (!this.canSave()) return;
    const name = this.presetName().trim();
    const ops = this.currentOps();
    if (!name || ops.length === 0) return;

    this.saving.set(true);
    this.error.set(null);
    try {
      const saved = await this.sidecar.savePreset(name, ops);
      if (this.destroyed) return;
      this.presets.update((list) => {
        const idx = list.findIndex((p) => p.slug === saved.slug);
        if (idx >= 0) return list.map((p, i) => (i === idx ? saved : p));
        return [...list, saved];
      });
      this.presetName.set('');
      this.notices.show(this.t.presetSaved(saved.name));
    } catch (err) {
      if (!this.destroyed) this.error.set(describeFsError(toFsError(err)));
    } finally {
      if (!this.destroyed) this.saving.set(false);
    }
  }

  protected async applyPreset(preset: EditPreset): Promise<void> {
    if (!this.canApply()) return;
    const scanId = this.photos.opened()?.scanId;
    const targets = this.targetIds();
    if (!scanId || targets.length === 0) return;

    this.busySlug.set(preset.slug);
    this.error.set(null);
    try {
      if (this.editor.active() && this.editor.dirty()) {
        await this.editor.flushSave();
      }
      const updated = await this.sidecar.batchApplyOps(scanId, targets, preset.ops, this.mode());
      this.photos.applyItemStates(updated);

      const activeEditorPhotoId = this.editor.active() ? this.editor.photoId() : null;
      if (activeEditorPhotoId && targets.includes(activeEditorPhotoId)) {
        try {
          const refreshed = await this.sidecar.getSidecar(scanId, activeEditorPhotoId);
          this.editor.ops.set(cloneOps(refreshed.ops));
          this.editor.dirty.set(false);
          this.editor.selectedOpId.set(null);
        } catch {
          // Sidecar already written by batchApplyOps.
        }
      }

      this.notices.show(this.t.presetApplied(preset.name, targets.length));
      this.dialogs.close();
    } catch (err) {
      if (!this.destroyed) this.error.set(describeFsError(toFsError(err)));
    } finally {
      if (!this.destroyed) this.busySlug.set(null);
    }
  }

  protected async deletePreset(preset: EditPreset): Promise<void> {
    if (!this.library.writable() || this.busy()) return;
    this.busySlug.set(preset.slug);
    this.error.set(null);
    try {
      await this.sidecar.deletePreset(preset.slug);
      if (this.destroyed) return;
      this.presets.update((list) => list.filter((p) => p.slug !== preset.slug));
      this.notices.show(this.t.presetDeleted(preset.name));
    } catch (err) {
      if (!this.destroyed) this.error.set(describeFsError(toFsError(err)));
    } finally {
      if (!this.destroyed) this.busySlug.set(null);
    }
  }

  private async loadPresets(): Promise<void> {
    this.loading.set(true);
    try {
      const list = await this.sidecar.listPresets();
      if (!this.destroyed) this.presets.set(list);
    } catch (err) {
      if (!this.destroyed) this.error.set(describeFsError(toFsError(err)));
    } finally {
      if (!this.destroyed) this.loading.set(false);
    }
  }

  private async loadCurrentPhotoOps(): Promise<void> {
    const current = this.viewer.open() ? this.viewer.photo() : this.photos.currentPhoto();
    if (!current) {
      this.currentOps.set([]);
      return;
    }
    if (this.editor.active() && this.editor.photoId() === current.id) {
      this.currentOps.set(opsToTemplates(this.editor.ops()));
      return;
    }
    const scanId = this.photos.opened()?.scanId;
    if (!scanId) {
      this.currentOps.set([]);
      return;
    }
    this.loadingCurrentOps.set(true);
    try {
      const sidecar = await this.sidecar.getSidecar(scanId, current.id);
      if (!this.destroyed) this.currentOps.set(opsToTemplates(sidecar.ops));
    } catch {
      if (!this.destroyed) this.currentOps.set([]);
    } finally {
      if (!this.destroyed) this.loadingCurrentOps.set(false);
    }
  }
}

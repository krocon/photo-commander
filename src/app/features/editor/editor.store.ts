import { computed, DestroyRef, effect, inject, Injectable, signal, untracked } from '@angular/core';
import { describeFsError, toFsError } from '../../core/errors/fs-error';
import { SidecarApi } from '../../core/sidecar/sidecar-api';
import type { EditOp } from '../../core/sidecar/sidecar.models';
import { NoticeService } from '../../shared/notices';
import type { Bins } from '../inspector/histogram-math';
import { LibraryStore } from '../library/library.store';
import { PhotosStore } from '../photos/photos.store';
import { LayoutStore } from '../shell/layout.store';
import { ViewerStore } from '../viewer/viewer.store';
import {
  activeKnownOpCount,
  activeSliderParams,
  addOp,
  addRotateStep,
  cloneOps,
  defaultParams,
  EditHistory,
  isNeutralParams,
  KnownOpType,
  moveOp,
  opsEqual,
  removeOp,
  resetAllKnown,
  toggleFlipAxis,
  toggleOp,
  upsertFromSlider,
} from './action-chain.logic';

export type DockTab = 'info' | 'edit' | 'actions';
export type CompareMode = 'off' | 'original' | 'split';

export interface CropParams {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly angle: number;
  readonly aspect?: string;
}

const DEFAULT_CROP_PARAMS: CropParams = {
  x: 0,
  y: 0,
  width: 1,
  height: 1,
  angle: 0,
  aspect: 'free',
};

export const SAVE_DEBOUNCE_MS = 300;

/**
 * Non-destructive photo editor state (`A52`, `E28`–`E31`):
 * loads the current photo's full sidecar ops on entry, exposes immutable chain operations with
 * per-photo undo/redo + gesture coalescing, debounces writes to `SidecarApi.saveSidecar` and
 * flushes immediately on photo change or editor close.
 */
@Injectable({ providedIn: 'root' })
export class EditorStore {
  private readonly sidecar = inject(SidecarApi);
  private readonly photos = inject(PhotosStore);
  private readonly library = inject(LibraryStore);
  private readonly viewer = inject(ViewerStore);
  private readonly layout = inject(LayoutStore);
  private readonly notices = inject(NoticeService);

  readonly active = signal(false);
  readonly dockTab = signal<DockTab>('info');
  readonly photoId = signal<string | null>(null);
  readonly ops = signal<readonly EditOp[]>([]);
  readonly selectedOpId = signal<string | null>(null);
  readonly compareMode = signal<CompareMode>('off');
  readonly splitPos = signal(0.5);
  readonly cropMode = signal(false);
  /** Stable initial crop snapshot captured once on `openCrop()` for the overlay's `[initial]` input. */
  readonly cropInitial = signal<CropParams>(DEFAULT_CROP_PARAMS);
  /** Transient straighten angle preview while the crop overlay is open. */
  readonly cropPreview = signal<CropParams | null>(null);
  readonly loading = signal(false);
  readonly dirty = signal(false);
  readonly saving = signal(false);
  readonly saveError = signal<string | null>(null);
  readonly liveHistogramBins = signal<Bins | null>(null);

  private readonly history = new EditHistory();
  private readonly historyTick = signal(0);

  readonly canUndo = computed(() => {
    this.historyTick();
    return this.library.writable() && this.history.canUndo;
  });
  readonly canRedo = computed(() => {
    this.historyTick();
    return this.library.writable() && this.history.canRedo;
  });
  readonly writable = this.library.writable;
  readonly activeOpCount = computed(() => activeKnownOpCount(this.ops()));
  readonly hasKnownOps = computed(() => this.ops().some((o) => o.op !== '' && o.enabled));
  readonly hasAnyOps = computed(() => this.ops().length > 0);

  /** Ops rendered on the live canvas (excludes the active crop op while adjusting crop frame). */
  readonly renderOps = computed<readonly EditOp[]>(() => {
    if (this.compareMode() === 'original') return [];
    const current = this.ops();
    if (!this.cropMode()) return current;
    const cropId = this.editingCropOpId();
    const preview = this.cropPreview();
    const base = cropId ? current.filter((o) => o.id !== cropId) : current;
    if (preview && Math.abs(preview.angle) > 1e-4) {
      return [
        ...base,
        {
          id: '__crop_preview__',
          op: 'crop',
          enabled: true,
          params: { x: 0, y: 0, width: 1, height: 1, angle: preview.angle },
        },
      ];
    }
    return base;
  });

  private readonly editingCropOpId = signal<string | null>(null);
  private saveTimer: ReturnType<typeof setTimeout> | undefined;
  private loadedScanId: string | null = null;
  private loadedPhotoId: string | null = null;
  private loadSeq = 0;

  constructor() {
    inject(DestroyRef).onDestroy(() => {
      clearTimeout(this.saveTimer);
    });

    // Follow viewer open/close & current photo changes.
    effect(() => {
      const open = this.viewer.open();
      const active = this.active();
      const scanId = this.photos.opened()?.scanId ?? null;
      const photo = this.viewer.photo();
      const nextPhotoId = photo?.id ?? null;

      untracked(() => {
        if (!open) {
          if (active || this.dirty()) {
            void this.closeEditor(false);
          } else {
            this.dockTab.set('info');
            this.liveHistogramBins.set(null);
          }
          return;
        }
        if (!active) return;

        if (nextPhotoId !== this.loadedPhotoId || scanId !== this.loadedScanId) {
          // Flush any pending unsaved edits for the previous photo right away.
          void this.flushSave();
          this.cropMode.set(false);
          this.cropInitial.set(DEFAULT_CROP_PARAMS);
          this.cropPreview.set(null);
          this.editingCropOpId.set(null);
          this.compareMode.set('off');
          this.selectedOpId.set(null);
          this.liveHistogramBins.set(null);
          this.history.reset();
          this.bumpHistory();
          this.photoId.set(nextPhotoId);
          if (scanId && nextPhotoId) {
            void this.loadPhoto(scanId, nextPhotoId);
          } else {
            this.loadedScanId = scanId;
            this.loadedPhotoId = nextPhotoId;
            this.ops.set([]);
            this.dirty.set(false);
          }
        }
      });
    });
  }

  // ---- Lifecycle & Dock Tabs ----------------------------------------------------------------

  openEditor(tab: 'edit' | 'actions' = 'edit'): void {
    if (!this.viewer.open()) return;
    this.dockTab.set(tab);
    this.active.set(true);
    this.layout.show('inspector');
  }

  toggleEditor(): void {
    if (!this.viewer.open()) return;
    if (this.active() && this.layout.inspector()) {
      void this.closeEditor(true);
    } else {
      this.openEditor('edit');
    }
  }

  setDockTab(tab: DockTab): void {
    this.dockTab.set(tab);
    if (tab !== 'info' && this.viewer.open()) {
      this.active.set(true);
      this.layout.show('inspector');
    } else if (tab === 'info' && this.dirty()) {
      void this.flushSave();
    }
  }

  async closeEditor(hideInspector = false): Promise<void> {
    this.cropMode.set(false);
    this.cropInitial.set(DEFAULT_CROP_PARAMS);
    this.cropPreview.set(null);
    this.editingCropOpId.set(null);
    this.compareMode.set('off');
    await this.flushSave();
    this.active.set(false);
    this.dockTab.set('info');
    this.liveHistogramBins.set(null);
    this.loadedPhotoId = null;
    this.loadedScanId = null;
    this.photoId.set(null);
    this.ops.set([]);
    this.selectedOpId.set(null);
    this.history.reset();
    this.bumpHistory();
    if (hideInspector) this.layout.hide('inspector');
  }

  // ---- Compare & Crop Mode ------------------------------------------------------------------

  toggleCompare(): void {
    if (!this.viewer.open()) return;
    if (!this.active()) this.openEditor('edit');
    this.compareMode.update((m) => (m === 'original' ? 'off' : 'original'));
  }

  toggleSplitCompare(): void {
    if (!this.viewer.open()) return;
    if (!this.active()) this.openEditor('edit');
    this.compareMode.update((m) => (m === 'split' ? 'off' : 'split'));
  }

  setSplitPos(pos: number): void {
    this.splitPos.set(Math.max(0.1, Math.min(0.9, pos)));
  }

  openCrop(): void {
    if (!this.viewer.open() || !this.writable()) return;
    if (!this.active()) this.openEditor('edit');
    this.viewer.fit();
    this.compareMode.set('off');
    const existing = this.findLastCropOp();
    const initial = this.initialCropParams();
    this.editingCropOpId.set(existing?.id ?? null);
    this.cropInitial.set(initial);
    this.cropPreview.set(initial);
    this.cropMode.set(true);
  }

  cancelCrop(): void {
    this.cropMode.set(false);
    this.cropInitial.set(DEFAULT_CROP_PARAMS);
    this.cropPreview.set(null);
    this.editingCropOpId.set(null);
  }

  updateCropPreview(params: CropParams): void {
    this.cropPreview.set(params);
  }

  applyCrop(params: CropParams): void {
    if (!this.writable()) return;
    const before = this.ops();
    const editingId = this.editingCropOpId();
    const cleanParams: Record<string, unknown> = {
      x: round4(params.x),
      y: round4(params.y),
      width: round4(params.width),
      height: round4(params.height),
      angle: round2(params.angle),
      ...(params.aspect ? { aspect: params.aspect } : {}),
    };
    let next: EditOp[];
    let activeId: string | null = null;
    if (isNeutralParams('crop', cleanParams)) {
      next = editingId ? removeOp(before, editingId) : [...before];
    } else if (editingId && before.some((o) => o.id === editingId)) {
      next = before.map((o) =>
        o.id === editingId ? { ...o, enabled: true, params: cleanParams } : o,
      );
      activeId = editingId;
    } else {
      const res = addOp(before, 'crop', cleanParams);
      next = res.ops;
      activeId = res.activeOpId;
    }
    this.cropMode.set(false);
    this.cropInitial.set(DEFAULT_CROP_PARAMS);
    this.cropPreview.set(null);
    this.editingCropOpId.set(null);
    this.applyDiscreteMutation(before, next, activeId);
  }

  initialCropParams(): CropParams {
    const existing = this.findLastCropOp();
    if (!existing) return DEFAULT_CROP_PARAMS;
    const p = existing.params;
    return {
      x: typeof p['x'] === 'number' ? p['x'] : 0,
      y: typeof p['y'] === 'number' ? p['y'] : 0,
      width: typeof p['width'] === 'number' ? p['width'] : 1,
      height: typeof p['height'] === 'number' ? p['height'] : 1,
      angle: typeof p['angle'] === 'number' ? p['angle'] : 0,
      aspect: typeof p['aspect'] === 'string' ? p['aspect'] : 'free',
    };
  }

  // ---- Action Chain Mutations ---------------------------------------------------------------

  sliderParams(opType: KnownOpType): Record<string, unknown> {
    return activeSliderParams(this.ops(), opType, this.selectedOpId());
  }

  beginGesture(): void {
    if (!this.writable()) return;
    this.history.beginGesture(this.ops());
  }

  updateSlider(opType: KnownOpType, params: Record<string, unknown>): void {
    if (!this.writable()) return;
    const before = this.ops();
    const { ops, activeOpId } = upsertFromSlider(before, opType, params, this.selectedOpId());
    if (opsEqual(before, ops)) return;
    if (!this.history.inGesture) {
      this.history.record(before, ops);
      this.bumpHistory();
    }
    this.ops.set(ops);
    this.selectedOpId.set(activeOpId);
    this.markDirtyAndScheduleSave();
  }

  commitGesture(): void {
    if (!this.writable()) return;
    if (this.history.commitGesture(this.ops())) {
      this.bumpHistory();
    }
    if (this.dirty()) {
      this.scheduleSave();
    }
  }

  addStep(opType: KnownOpType, params: Record<string, unknown> = defaultParams(opType)): void {
    if (!this.writable()) return;
    const before = this.ops();
    const { ops, activeOpId } = addOp(before, opType, params);
    this.applyDiscreteMutation(before, ops, activeOpId);
  }

  removeStep(id: string): void {
    if (!this.writable()) return;
    const before = this.ops();
    const next = removeOp(before, id);
    const nextSel = this.selectedOpId() === id ? null : this.selectedOpId();
    this.applyDiscreteMutation(before, next, nextSel);
  }

  toggleStep(id: string): void {
    if (!this.writable()) return;
    const before = this.ops();
    const next = toggleOp(before, id);
    this.applyDiscreteMutation(before, next, this.selectedOpId());
  }

  moveStep(id: string, toIndex: number): void {
    if (!this.writable()) return;
    const before = this.ops();
    const next = moveOp(before, id, toIndex);
    this.applyDiscreteMutation(before, next, id);
  }

  rotate(delta: 90 | 270): void {
    if (!this.writable()) return;
    const before = this.ops();
    const { ops, activeOpId } = addRotateStep(before, delta);
    this.applyDiscreteMutation(before, ops, activeOpId);
  }

  flip(axis: 'horizontal' | 'vertical'): void {
    if (!this.writable()) return;
    const before = this.ops();
    const { ops, activeOpId } = toggleFlipAxis(before, axis);
    this.applyDiscreteMutation(before, ops, activeOpId);
  }

  toggleMonochrome(): void {
    if (!this.writable()) return;
    const before = this.ops();
    const existing = before.find((o) => o.op === 'monochrome' && o.enabled);
    if (existing) {
      this.removeStep(existing.id);
    } else {
      const disabled = before.find((o) => o.op === 'monochrome' && !o.enabled);
      if (disabled) {
        this.toggleStep(disabled.id);
      } else {
        this.addStep('monochrome', defaultParams('monochrome'));
      }
    }
  }

  resetAll(): void {
    if (!this.writable()) return;
    const before = this.ops();
    const next = resetAllKnown(before);
    this.cropMode.set(false);
    this.cropInitial.set(DEFAULT_CROP_PARAMS);
    this.cropPreview.set(null);
    this.editingCropOpId.set(null);
    this.applyDiscreteMutation(before, next, null);
  }

  selectOp(id: string | null): void {
    this.selectedOpId.set(id);
  }

  undo(): void {
    if (!this.writable()) return;
    const prev = this.history.undo(this.ops());
    if (!prev) return;
    this.ops.set(prev);
    this.selectedOpId.set(null);
    this.bumpHistory();
    this.markDirtyAndScheduleSave();
  }

  redo(): void {
    if (!this.writable()) return;
    const next = this.history.redo(this.ops());
    if (!next) return;
    this.ops.set(next);
    this.selectedOpId.set(null);
    this.bumpHistory();
    this.markDirtyAndScheduleSave();
  }

  // ---- Persistence --------------------------------------------------------------------------

  async flushSave(): Promise<void> {
    clearTimeout(this.saveTimer);
    this.saveTimer = undefined;
    if (!this.dirty() || !this.writable()) return;
    const scanId = this.loadedScanId;
    const photoId = this.loadedPhotoId;
    if (!scanId || !photoId) return;

    const opsSnapshot = cloneOps(this.ops());
    this.dirty.set(false);
    this.saving.set(true);
    this.saveError.set(null);
    try {
      const saved = await this.sidecar.saveSidecar(scanId, photoId, opsSnapshot);
      const count = activeKnownOpCount(saved.ops);
      this.photos.applyEditState(photoId, saved.editHash ?? null, count);
    } catch (e) {
      const msg = describeFsError(toFsError(e));
      this.saveError.set(msg);
      this.notices.show(msg, 'error');
    } finally {
      this.saving.set(false);
    }
  }

  private async loadPhoto(scanId: string, photoId: string): Promise<void> {
    this.loadedScanId = scanId;
    this.loadedPhotoId = photoId;
    const seq = ++this.loadSeq;
    this.loading.set(true);
    this.saveError.set(null);
    try {
      const sidecar = await this.sidecar.getSidecar(scanId, photoId);
      if (seq !== this.loadSeq) return;
      this.ops.set(cloneOps(sidecar.ops));
      this.dirty.set(false);
      this.history.reset();
      this.bumpHistory();
    } catch (e) {
      if (seq !== this.loadSeq) return;
      const msg = describeFsError(toFsError(e));
      this.saveError.set(msg);
      this.ops.set([]);
    } finally {
      if (seq === this.loadSeq) this.loading.set(false);
    }
  }

  private applyDiscreteMutation(
    before: readonly EditOp[],
    after: EditOp[],
    selectedId: string | null,
  ): void {
    if (opsEqual(before, after)) return;
    this.history.record(before, after);
    this.bumpHistory();
    this.ops.set(after);
    this.selectedOpId.set(selectedId);
    this.markDirtyAndScheduleSave();
  }

  private markDirtyAndScheduleSave(): void {
    this.dirty.set(true);
    this.saveError.set(null);
    if (!this.history.inGesture) {
      this.scheduleSave();
    }
  }

  private scheduleSave(): void {
    clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      void this.flushSave();
    }, SAVE_DEBOUNCE_MS);
  }

  private findLastCropOp(): EditOp | undefined {
    const selected = this.selectedOpId();
    const ops = this.ops();
    if (selected) {
      const sel = ops.find((o) => o.id === selected && o.op === 'crop');
      if (sel) return sel;
    }
    for (let i = ops.length - 1; i >= 0; i--) {
      if (ops[i].op === 'crop' && ops[i].enabled) return ops[i];
    }
    return undefined;
  }

  private bumpHistory(): void {
    this.historyTick.update((n) => n + 1);
  }
}

function round4(n: number): number {
  return Math.round(n * 10_000) / 10_000;
}

function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

import {
  ChangeDetectionStrategy,
  Component,
  computed,
  inject,
  linkedSignal,
  signal,
} from '@angular/core';
import { describeFsError, toFsError } from '../../core/errors/fs-error';
import { SidecarApi } from '../../core/sidecar/sidecar-api';
import { BATCH_OP_MODES, BatchOpMode, EditOpTemplate } from '../../core/sidecar/sidecar.models';
import { DialogService } from '../../shared/dialog/dialog.service';
import { Modal } from '../../shared/dialog/modal';
import { NoticeService } from '../../shared/notices';
import { cloneOps } from '../editor/action-chain.logic';
import { EditorStore } from '../editor/editor.store';
import { LibraryStore } from '../library/library.store';
import { PhotosStore } from '../photos/photos.store';
import { SelectionStore } from '../photos/selection.store';
import { ViewerStore } from '../viewer/viewer.store';
import { EditClipboardStore } from './edit-clipboard.store';
import { EXPORT_TEXTS } from './export-texts';
import { isGeometryOp, opDisplayName, opDisplaySummary } from './op-format';

interface IndexedOp {
  readonly index: number;
  readonly op: EditOpTemplate;
  readonly geometry: boolean;
}

/**
 * Batch develop / paste edits dialog (`E32`): lets the user choose which copied edit operations
 * (geometry unchecked by default) and which merge mode to apply to the current selection.
 */
@Component({
  selector: 'app-batch-develop-dialog',
  imports: [Modal],
  templateUrl: './batch-develop-dialog.html',
  styleUrl: './batch-develop-dialog.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class BatchDevelopDialog {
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

  protected readonly targetIds = computed<readonly string[]>(() => {
    if (this.viewer.open()) {
      const photo = this.viewer.photo();
      return photo ? [photo.id] : [];
    }
    return this.selection.effectiveTargetIds(this.photos.currentPhoto()?.id ?? null);
  });

  protected readonly indexedOps = computed<readonly IndexedOp[]>(() =>
    this.clipboard.ops().map((op, index) => ({
      index,
      op,
      geometry: isGeometryOp(op.op),
    })),
  );

  protected readonly adjustmentOps = computed(() =>
    this.indexedOps().filter((item) => !item.geometry),
  );
  protected readonly geometryOps = computed(() =>
    this.indexedOps().filter((item) => item.geometry),
  );

  /** Geometry ops (`crop`, `rotate`, `flip`) start unchecked (`E32`). */
  protected readonly selectedIndices = linkedSignal<readonly EditOpTemplate[], ReadonlySet<number>>(
    {
      source: this.clipboard.ops,
      computation: (ops) => {
        const next = new Set<number>();
        ops.forEach((op, index) => {
          if (!isGeometryOp(op.op)) next.add(index);
        });
        return next;
      },
    },
  );

  protected readonly selectedOps = computed(() => {
    const selected = this.selectedIndices();
    return this.clipboard.ops().filter((_, index) => selected.has(index));
  });

  protected readonly mode = signal<BatchOpMode>('replaceTypes');
  protected readonly busy = signal(false);
  protected readonly error = signal<string | null>(null);

  protected readonly canSubmit = computed(
    () =>
      this.library.writable() &&
      !this.busy() &&
      this.photos.opened() !== null &&
      this.targetIds().length > 0 &&
      this.selectedOps().length > 0,
  );

  protected readonly allSelected = computed(() => {
    const total = this.clipboard.ops().length;
    return total > 0 && this.selectedIndices().size === total;
  });

  protected readonly noneSelected = computed(() => this.selectedIndices().size === 0);

  protected opName(op: string): string {
    return opDisplayName(op);
  }

  protected opSummary(op: EditOpTemplate): string {
    return opDisplaySummary(op);
  }

  protected isSelected(index: number): boolean {
    return this.selectedIndices().has(index);
  }

  protected toggleIndex(index: number): void {
    this.selectedIndices.update((current) => {
      const next = new Set(current);
      if (next.has(index)) next.delete(index);
      else next.add(index);
      return next;
    });
  }

  protected selectAll(): void {
    this.selectedIndices.set(new Set(this.clipboard.ops().map((_, i) => i)));
  }

  protected deselectAll(): void {
    this.selectedIndices.set(new Set());
  }

  protected setMode(mode: BatchOpMode): void {
    this.mode.set(mode);
  }

  protected async apply(event: Event): Promise<void> {
    event.preventDefault();
    if (!this.canSubmit()) return;
    const scanId = this.photos.opened()?.scanId;
    const targets = this.targetIds();
    const ops = this.selectedOps();
    if (!scanId || targets.length === 0 || ops.length === 0) return;

    this.busy.set(true);
    this.error.set(null);
    try {
      if (this.editor.active() && this.editor.dirty()) {
        await this.editor.flushSave();
      }
      const updated = await this.sidecar.batchApplyOps(scanId, targets, ops, this.mode());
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

      this.notices.show(this.t.appliedBatch(targets.length));
      this.dialogs.close();
    } catch (err) {
      this.error.set(describeFsError(toFsError(err)));
    } finally {
      this.busy.set(false);
    }
  }
}

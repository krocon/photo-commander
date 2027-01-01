import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { SIDECAR_TEXTS } from '../../core/sidecar/sidecar-texts';
import { DialogService } from '../../shared/dialog/dialog.service';
import { Modal } from '../../shared/dialog/modal';
import { PhotosStore } from './photos.store';

/** Modal dialog to edit a development variant's human-readable label (E24). */
@Component({
  selector: 'app-rename-variant-dialog',
  imports: [Modal],
  templateUrl: './rename-variant-dialog.html',
  styleUrl: './rename-variant-dialog.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class RenameVariantDialog {
  protected readonly dialogs = inject(DialogService);
  private readonly photos = inject(PhotosStore);
  protected readonly st = SIDECAR_TEXTS;

  protected readonly photo = this.photos.currentPhoto();
  protected readonly label = signal(
    this.photo ? (this.photos.variantLabelOf(this.photo) ?? '') : '',
  );
  protected readonly saving = signal(false);

  protected readonly contextText = computed(() => {
    const p = this.photo;
    if (!p || p.variant === null) return '';
    return `${this.st.variantBadge(p.variant)} · ${p.name}`;
  });

  protected onInput(e: Event): void {
    this.label.set((e.target as HTMLInputElement).value);
  }

  protected async save(e: Event): Promise<void> {
    e.preventDefault();
    if (!this.photo || this.photo.variant === null || this.saving()) return;
    this.saving.set(true);
    const ok = await this.photos.renameVariant(this.photo.id, this.label());
    this.saving.set(false);
    if (ok) this.dialogs.close();
  }
}

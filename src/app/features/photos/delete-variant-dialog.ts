import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { SIDECAR_TEXTS } from '../../core/sidecar/sidecar-texts';
import { DialogService } from '../../shared/dialog/dialog.service';
import { Modal } from '../../shared/dialog/modal';
import { PhotosStore } from './photos.store';

/** Confirmation dialog before deleting a development variant sidecar (never touches originals). */
@Component({
  selector: 'app-delete-variant-dialog',
  imports: [Modal],
  templateUrl: './delete-variant-dialog.html',
  styleUrl: './delete-variant-dialog.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class DeleteVariantDialog {
  protected readonly dialogs = inject(DialogService);
  private readonly photos = inject(PhotosStore);
  protected readonly st = SIDECAR_TEXTS;

  protected readonly photo = this.photos.currentPhoto();
  protected readonly deleting = signal(false);

  protected readonly question = computed(() => {
    const p = this.photo;
    if (!p || p.variant === null) return '';
    const label = this.photos.variantLabelOf(p);
    return label
      ? this.st.deleteVariantQuestionNamed(p.variant, label, p.name)
      : this.st.deleteVariantQuestion(p.variant, p.name);
  });

  protected async confirm(): Promise<void> {
    if (!this.photo || this.photo.variant === null || this.deleting()) return;
    this.deleting.set(true);
    const ok = await this.photos.deleteVariant(this.photo.id);
    this.deleting.set(false);
    if (ok) this.dialogs.close();
  }
}

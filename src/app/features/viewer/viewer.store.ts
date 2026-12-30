import { computed, inject, Injectable, signal } from '@angular/core';
import { PhotosStore } from '../photos/photos.store';

/**
 * The large view (root store): a layer over the grid (A31). It shows the photo with the cursor,
 * so that closing it leaves the grid at the photo seen last.
 */
@Injectable({ providedIn: 'root' })
export class ViewerStore {
  private readonly photos = inject(PhotosStore);

  private readonly shown = signal(false);
  readonly photo = this.photos.currentPhoto;
  /** Open, and there is a photo to show (the last one may vanish while it is open). */
  readonly open = computed(() => this.shown() && this.photo() !== null);
  /** Larger than "fit": `Esc` goes back to it before anything else. */
  readonly zoomed = signal(false);

  fit(): void {
    this.zoomed.set(false);
  }

  /** Opens at `id`, else at the current, the last or the first photo; `false` = there is none. */
  show(id?: string): boolean {
    const start = id ?? this.photos.startPhoto()?.id;
    if (start === undefined) return false;
    this.photos.setCursor(start);
    this.shown.set(true);
    return true;
  }

  close(): void {
    this.shown.set(false);
  }
}

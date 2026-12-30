import { effect, inject, Injectable, signal, untracked } from '@angular/core';
import { FsError, toFsError } from '../../core/errors/fs-error';
import { PhotosApi } from '../../core/photos/photos-api';
import { PhotoEntry, PhotoInfo } from '../../core/photos/photos.models';
import { PhotosStore } from '../photos/photos.store';

/** Moving on quickly asks for nothing (ms). */
export const INFO_DELAY_MS = 120;
const MAX_KEPT = 200;

/** Metadata of the photo with the cursor, for the status bar and the inspector (root store). */
@Injectable({ providedIn: 'root' })
export class PhotoInfoStore {
  private readonly api = inject(PhotosApi);
  private readonly photos = inject(PhotosStore);
  private readonly kept = new Map<string, PhotoInfo>();

  /** Belongs to the photo with the cursor; `null` = none, or not read yet. */
  readonly info = signal<PhotoInfo | null>(null);
  readonly error = signal<FsError | null>(null);

  constructor() {
    effect((onCleanup) => {
      const photo = this.photos.currentPhoto();
      const scanId = this.photos.opened()?.scanId;
      untracked(() => {
        const known = photo && this.kept.get(keyOf(photo));
        this.info.set(known ?? null);
        this.error.set(null);
        if (!photo || !scanId || known) return;
        let current = true;
        const timer = setTimeout(async () => {
          try {
            const info = await this.api.info(scanId, photo.id);
            this.keep(keyOf(photo), info);
            if (current) this.info.set(info);
          } catch (e) {
            if (current) this.error.set(toFsError(e));
          }
        }, INFO_DELAY_MS);
        onCleanup(() => {
          current = false;
          clearTimeout(timer);
        });
      });
    });
  }

  private keep(key: string, info: PhotoInfo): void {
    this.kept.set(key, info);
    if (this.kept.size > MAX_KEPT) this.kept.delete(this.kept.keys().next().value!);
  }
}

function keyOf(photo: PhotoEntry): string {
  return `${photo.id} ${photo.modifiedMs} ${photo.size}`;
}

import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { ImagesApi } from '../../core/photos/images-api';
import { PhotosStore } from '../photos/photos.store';
import { ViewerStore } from './viewer.store';

/** The large view, first cut (package W3 replaces it). */
@Component({
  selector: 'app-viewer',
  template: `<img [src]="src()" [alt]="viewer.photo()?.name" crossorigin="anonymous" />`,
  styles: `
    :host {
      display: grid;
      background: var(--color-viewer-bg);
    }
    img {
      width: 100%;
      height: 100%;
      object-fit: contain;
    }
  `,
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class Viewer {
  protected readonly viewer = inject(ViewerStore);
  private readonly photos = inject(PhotosStore);
  private readonly images = inject(ImagesApi);
  protected readonly src = computed(() => {
    const photo = this.viewer.photo();
    const scanId = this.photos.opened()?.scanId;
    return photo && scanId ? this.images.photoUrl(scanId, photo, 2560) : null;
  });
}

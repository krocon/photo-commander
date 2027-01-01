import { computed, DestroyRef, inject, Injectable, untracked } from '@angular/core';
import { FolderNode } from '../../core/library/library.models';
import { ImagesApi, thumbSizeFor, versionOf } from '../../core/photos/images-api';
import { PhotoEntry } from '../../core/photos/photos.models';
import { SettingsStore } from '../../core/settings/settings.store';
import { FolderCache } from '../library/folder-cache';
import { PhotosStore } from '../photos/photos.store';
import { PortraitQualityStore } from '../photos/portrait-quality.store';
import { SelectionStore } from '../photos/selection.store';
import { GRID_TEXTS } from './grid-texts';
import { TileContext } from './tile-renderer';
import { TileRetries } from './tile-retries';

/**
 * What the tiles of both layouts show and where their images come from. Provided by the grid, so
 * failed images and learned shapes outlast a change of the layout.
 */
@Injectable()
export class TileSource {
  private readonly store = inject(PhotosStore);
  private readonly quality = inject(PortraitQualityStore);
  private readonly selection = inject(SelectionStore);
  private readonly images = inject(ImagesApi);
  private readonly folders = inject(FolderCache);
  private readonly settings = inject(SettingsStore);
  private readonly retries = new TileRetries();
  /** Shapes seen in thumbnails, by photo and version, until the metadata tell. */
  private readonly seen = new Map<string, number>();

  /** The tiles have to be drawn again when one of these changes. */
  readonly shown = computed(
    () => [
      this.settings.values()['grid.badges'],
      // the number of photos below a folder is a text
      this.settings.values()['general.language'],
      this.store.opened()?.scanId,
      this.store.editedVersion(),
      ...this.store.folders().map((f) => this.folders.count(f)),
    ],
    { equal: (a, b) => a.length === b.length && a.every((value, i) => value === b[i]) },
  );

  constructor() {
    inject(DestroyRef).onDestroy(() => this.retries.dispose());
  }

  /** @param longSide of a tile, in device pixels */
  context(longSide: (photo: PhotoEntry) => number): TileContext {
    const url = (photo: PhotoEntry) => this.thumbUrl(photo, longSide(photo));
    return {
      src: (photo) => this.retries.src(url(photo)),
      failed: (photo, again) => this.imageFailed(url(photo), again),
      names: () => untracked(this.settings.values)['grid.names'],
      badges: () => untracked(this.settings.values)['grid.badges'],
      tagBadges: () => untracked(this.settings.values)['grid.tagBadges'],
      tags: (photo) => untracked(() => this.store.tagsOf(photo.id)),
      variantLabel: (photo) => untracked(() => this.store.variantLabelOf(photo)),
      stack: (photo) => untracked(() => this.store.stackOf(photo.id)),
      quality: (photo) => untracked(() => this.quality.reportOf(photo.id)),
      isSharpest: (photo) => untracked(() => this.quality.sharpestPhotoId() === photo.id),
      selected: (photo) => untracked(() => this.selection.isSelected(photo.id)),
      toggleStack: (sourceId) => this.store.toggleStack(sourceId),
      count: (folder) => this.count(folder),
    };
  }

  thumbUrl(photo: PhotoEntry, px: number): string {
    const scanId = untracked(this.store.opened)?.scanId ?? '';
    const editHash = untracked(() => this.store.editHashOf(photo.id));
    return this.images.thumbUrl(scanId, photo, thumbSizeFor(px), editHash);
  }

  count(folder: FolderNode): string {
    const n = untracked(() => this.folders.count(folder));
    return n === null ? '' : GRID_TEXTS.photos(n);
  }

  /** Width by height of a photo, from its metadata or its thumbnail; `NaN` = not known yet. */
  ratioOf(photo: PhotoEntry): number {
    const meta = untracked(() => this.store.metaOf(photo.id));
    if (meta?.width && meta.height) return meta.width / meta.height;
    return this.seen.get(this.seenKey(photo)) ?? NaN;
  }

  see(photo: PhotoEntry, width: number, height: number): void {
    if (width > 0 && height > 0) this.seen.set(this.seenKey(photo), width / height);
  }

  private seenKey(photo: PhotoEntry): string {
    const editHash = untracked(() => this.store.editHashOf(photo.id));
    return `${photo.id} ${versionOf(photo, editHash)}`;
  }

  private imageFailed(url: string, again: () => void): void {
    const scanId = untracked(this.store.opened)?.scanId;
    if (!this.retries.failed(url, again) || !scanId) return;
    // an error does not tell its reason: a forgotten scan is the one we can do something about
    this.store.imagesLost(scanId);
  }
}

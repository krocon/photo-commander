import { DOCUMENT } from '@angular/common';
import {
  computed,
  DestroyRef,
  effect,
  inject,
  Injectable,
  InjectionToken,
  signal,
  untracked,
} from '@angular/core';
import { toFsError } from '../../core/errors/fs-error';
import {
  ImagesApi,
  photoWidthFor,
  PhotoWidth,
  SharpWidth,
  thumbSizeFor,
  versionOf,
} from '../../core/photos/images-api';
import { PhotosApi } from '../../core/photos/photos-api';
import { PhotoEntry } from '../../core/photos/photos.models';
import { SettingsStore } from '../../core/settings/settings.store';
import { RETRIES, RETRY_MS } from '../grid/tile-retries';
import { PhotoInfoStore } from '../inspector/photo-info.store';
import { PhotosStore } from '../photos/photos.store';
import { PictureSize, ViewerStore } from './viewer.store';
import { Size } from './zoom-math';

export const CREATE_IMAGE = new InjectionToken<() => HTMLImageElement>('CREATE_IMAGE', {
  factory: () => {
    const doc = inject(DOCUMENT);
    return () => doc.createElement('img');
  },
});

/** Two photos within this time (ms): somebody holds the key … */
export const HURRY_MS = 250;
/** … and the sharp image waits until nothing has moved for this long (ms). */
export const SETTLE_MS = 150;
/** Only a RAW somebody looks at for this long (ms) is developed for the stage (A42). */
export const DEVELOP_MS = 300;

/** Sharp images loaded ahead, in this order; no more of them are kept. */
const AHEAD = [1, -1, 2];
/** Thumbnails around the photo: they have to be there while a key is held. */
const THUMBS_AHEAD = [1, -1, 2, -2, 3, -3];

/** A thumbnail lies below the sharp image and is no larger than the tiles of the grid. */
type Width = PhotoWidth | SharpWidth | 'thumb';

interface Picture {
  /** The photo and its version. */
  readonly photo: string;
  readonly width: Width;
  readonly img: HTMLImageElement;
  readonly state: 'loading' | 'ready' | 'failed';
  readonly failures: number;
}

/** Why there is a message in the place of the photo, or below it. */
export type Problem = 'failed' | 'gone' | 'smaller';

/**
 * The images of the large view: at once the thumbnail, then the sharp image over it, in full
 * resolution once the zoom needs it; the neighbours ahead. An image belongs to its photo and is
 * shown only while that has the cursor, so a late one can never appear under another name.
 * Provided by the view and gone with it.
 */
@Injectable()
export class ViewerImages {
  private readonly photos = inject(PhotosStore);
  private readonly viewer = inject(ViewerStore);
  private readonly urls = inject(ImagesApi);
  private readonly api = inject(PhotosApi);
  private readonly info = inject(PhotoInfoStore);
  private readonly settings = inject(SettingsStore);
  private readonly create = inject(CREATE_IMAGE);

  private readonly pictures = new Map<string, Picture>();
  private readonly version = signal(0);
  /** The photo at which the paging has come to rest. */
  private readonly restingAt = signal<string | null>(null);
  private readonly lookedAt = signal<string | null>(null);
  private readonly gone = signal<string | null>(null);
  /** Photos whose failure was reported (A14). */
  private readonly reported = new Set<string>();

  /** The long side of the stage in device pixels; 0 = not measured yet. */
  private readonly stagePx = computed(() => long(this.viewer.stage()) * this.viewer.dpr());

  /** Everything there is of the current photo, the largest last. */
  private readonly own = computed<readonly Picture[]>(() => {
    this.version();
    const photo = this.viewer.photo();
    if (!photo) return [];
    const key = this.keyOf(photo);
    return [...this.pictures.values()]
      .filter((p) => p.photo === key)
      .sort((a, b) => rank(a.width) - rank(b.width));
  });
  private readonly ready = computed(() => this.own().filter((p) => p.state === 'ready'));
  private readonly sharp = computed(
    () =>
      this.ready()
        .filter((p) => p.width !== 'thumb')
        .at(-1) ?? null,
  );

  /** The images to lay over each other, the best on top. */
  readonly layers = computed<readonly HTMLImageElement[]>(() => this.ready().map((p) => p.img), {
    equal: (a, b) => a.length === b.length && a.every((img, i) => img === b[i]),
  });

  /** The true size in pixels, upright; `null` = not known (yet). */
  private readonly size = computed<Size | null>(() => {
    const photo = this.viewer.photo();
    if (!photo) return null;
    for (const known of [this.info.info(), this.photos.metaOf(photo.id)]) {
      if (known?.width && known.height) return { width: known.width, height: known.height };
    }
    const sharp = this.sharp();
    if (!sharp) return null;
    const size = natural(sharp.img);
    // smaller than asked for: nobody scaled it (the preview inside a RAW file says nothing)
    const whole = !!size && photo.format !== 'raw' && long(size) < Number(sharp.width);
    return sharp.width === 0 || whole ? size : null;
  });

  private readonly picture = computed<PictureSize | null>(() => {
    const size = this.size();
    if (size) return { size, exact: true };
    const top = this.ready().at(-1);
    const shape = top && natural(top.img);
    // large enough to fill any stage
    return shape
      ? { size: { width: shape.width * 1024, height: shape.height * 1024 }, exact: false }
      : null;
  });

  /** The step the photo needs now: full resolution once the zoom asks for more than there is. */
  private readonly needed = computed<PhotoWidth | SharpWidth | null>(() => {
    const photo = this.viewer.photo();
    const fit = photo && this.fitWidth(photo);
    if (!photo || !fit) return fit;
    const size = this.size();
    const sharp = this.sharp();
    if (sharp?.width === 0) return 0;
    if (!size) {
      // the metadata do not tell: the photo itself does
      const info = this.info.info();
      const unknown = this.info.error() !== null || (info !== null && !info.width);
      return unknown && sharp ? 0 : fit;
    }
    const step = this.sharpened(photo, fit, size);
    if (!this.viewer.zoomed()) return step;
    const there = (sharp && natural(sharp.img)) ?? { width: fit, height: fit };
    return long(size) * Math.min(1, this.viewer.zoom()) > long(there) + 1 ? 0 : step;
  });
  private readonly target = computed(
    () => this.own().find((p) => p.width === this.needed()) ?? null,
  );

  /** The photo is there, or it is clear that it will not come at once. */
  readonly settled = computed(() => this.sharp() !== null || (this.target()?.failures ?? 0) > 0);

  readonly problem = computed<Problem | null>(() => {
    const target = this.target();
    if (!target || target.failures === 0 || target.state === 'ready') return null;
    const thumb = this.own().find((p) => p.width === 'thumb');
    const something = this.layers().length > 0;
    // nothing to look at: say so at once; else only when it is certain
    if (something ? target.failures <= RETRIES : thumb?.state === 'loading') return null;
    if (this.gone() === target.photo) return 'gone';
    return something ? 'smaller' : 'failed';
  });

  constructor() {
    let changedAt = -Infinity;
    let lastPhotoId: string | null = null;
    const key = computed(() => {
      const photo = this.viewer.photo();
      return photo && this.keyOf(photo);
    });
    effect((onCleanup) => {
      const now = key();
      const photoId = untracked(this.viewer.photo)?.id ?? null;
      const samePhoto = photoId !== null && photoId === lastPhotoId;
      lastPhotoId = photoId;
      if (samePhoto) return this.restingAt.set(now);
      const hurry = Date.now() - changedAt < HURRY_MS;
      changedAt = Date.now();
      if (!hurry) return this.restingAt.set(now);
      const timer = setTimeout(() => this.restingAt.set(now), SETTLE_MS);
      onCleanup(() => clearTimeout(timer));
    });
    effect((onCleanup) => {
      const resting = this.restingAt();
      const timer = setTimeout(() => this.lookedAt.set(resting), DEVELOP_MS);
      onCleanup(() => clearTimeout(timer));
    });
    effect(() => this.sync());
    effect(() => this.viewer.picture.set(this.picture()));
    effect((onCleanup) => {
      const target = this.target();
      if (target?.state !== 'failed') return;
      const timer = untracked(() => this.recover(target));
      onCleanup(() => clearTimeout(timer));
    });
    inject(DestroyRef).onDestroy(() => {
      for (const id of [...this.pictures.keys()]) this.drop(id);
      this.viewer.picture.set(null);
    });
  }

  /** The step that fills the stage; `null` = not measured yet. */
  private fitWidth(photo: PhotoEntry): PhotoWidth | null {
    const px = this.stagePx();
    if (px <= 0) return null;
    // the picture inside a RAW comes at once with any step, all its pixels take time
    return photoWidthFor(px) || (photo.format === 'raw' ? 3840 : 0);
  }

  /** A RAW whose embedded picture is too small for the stage, once somebody looks at it (A42). */
  private sharpened(
    photo: PhotoEntry,
    fit: Exclude<PhotoWidth, 0>,
    size: Size,
  ): PhotoWidth | SharpWidth {
    const embedded = this.info.info()?.preview;
    if (!embedded || this.lookedAt() !== this.keyOf(photo) || !this.sharp()) return fit;
    const px = this.stagePx();
    if (Math.min(px, long(size)) <= long(embedded) + 1) return fit;
    return photoWidthFor(px) === 0 ? 0 : `${fit}s`;
  }

  /** Loads what is needed now and lets go of everything else. */
  private sync(): void {
    this.photos.editedVersion();
    const photo = this.viewer.photo();
    const scanId = this.photos.opened()?.scanId;
    const at = this.photos.photoIndex();
    const all = this.photos.visible();
    const needed = this.needed();
    // the neighbours go by it below
    this.stagePx();
    const resting = !!photo && this.restingAt() === this.keyOf(photo);
    const settled = this.settled();
    if (!photo || !scanId) return;
    untracked(() => {
      const keep = new Set(this.own().map((p) => idOf(p.photo, p.width)));
      const want = (entry: PhotoEntry | undefined, width: Width | null, load: boolean) => {
        if (!entry || width === null) return;
        const id = idOf(this.keyOf(entry), width);
        keep.add(id);
        if (load && !this.pictures.has(id)) this.load(scanId, entry, width, entry === photo);
      };
      want(photo, 'thumb', true);
      want(photo, needed, resting);
      for (const by of THUMBS_AHEAD) want(all[at + by], 'thumb', true);
      for (const by of AHEAD) {
        const next = all[at + by];
        if (next) want(next, this.fitWidth(next), resting && settled);
      }
      for (const id of [...this.pictures.keys()]) if (!keep.has(id)) this.drop(id);
    });
  }

  private load(
    scanId: string,
    photo: PhotoEntry,
    width: Width,
    current: boolean,
    failures = 0,
  ): void {
    const editHash = this.photos.editHashOf(photo.id);
    const photoKey = `${photo.id} ${versionOf(photo, editHash)}`;
    const id = idOf(photoKey, width);
    const url =
      width === 'thumb'
        ? this.urls.thumbUrl(scanId, photo, this.thumbSize(), editHash)
        : this.urls.photoUrl(scanId, photo, width, editHash);
    const img = this.create();
    // a small image is decoded with the frame that shows it: no gap between two photos
    if (width === 'thumb') img.decoding = 'sync';
    img.draggable = false;
    img.fetchPriority = current ? 'high' : 'low';
    const picture: Picture = { photo: photoKey, width, img, state: 'loading', failures };
    const done = (state: 'ready' | 'failed') => {
      if (this.pictures.get(id)?.img !== img) return;
      const failed = failures + (state === 'failed' ? 1 : 0);
      this.put(id, { ...picture, state, failures: failed });
    };
    img.onload = () => {
      if (!img.decode) return done('ready');
      // a damaged end of the file: shown as far as it goes
      img.decode().then(
        () => done('ready'),
        () => done('ready'),
      );
    };
    img.onerror = () => done('failed');
    this.put(id, picture);
    img.src = failures ? `${url}${url.includes('?') ? '&' : '?'}retry=${failures}` : url;
  }

  private thumbSize() {
    return thumbSizeFor(this.settings.get('grid.tileWidth') * this.viewer.dpr());
  }

  /**
   * The current photo did not come. An `<img>` tells no reason: the backend may have forgotten the
   * scan (A14), be busy, the file may be gone or broken. Asks again after a pause, twice.
   */
  private recover(failed: Picture): ReturnType<typeof setTimeout> | undefined {
    const photo = this.viewer.photo();
    const scanId = this.photos.opened()?.scanId;
    if (!photo || !scanId) return undefined;
    if (!this.reported.has(failed.photo)) {
      this.reported.add(failed.photo);
      this.photos.imagesLost(scanId);
      this.api.info(scanId, photo.id).catch((e) => {
        if (['not_found', 'unknown_photo'].includes(toFsError(e).code)) {
          this.gone.set(failed.photo);
        }
      });
    }
    if (failed.failures > RETRIES) return undefined;
    return setTimeout(() => {
      const scan = this.photos.opened()?.scanId ?? scanId;
      this.load(scan, photo, failed.width, true, failed.failures);
    }, RETRY_MS * failed.failures);
  }

  private put(id: string, picture: Picture): void {
    this.pictures.set(id, picture);
    this.version.update((v) => v + 1);
  }

  private keyOf(photo: PhotoEntry): string {
    return `${photo.id} ${versionOf(photo, this.photos.editHashOf(photo.id))}`;
  }

  /** Without an address the browser stops loading and frees the pixels. */
  private drop(id: string): void {
    const img = this.pictures.get(id)?.img;
    this.pictures.delete(id);
    if (!img) return;
    img.onload = img.onerror = null;
    img.removeAttribute('src');
  }
}

function idOf(photo: string, width: Width): string {
  return `${photo} ${width}`;
}

function rank(width: Width): number {
  if (width === 'thumb') return 0;
  // sharper than any step of the embedded picture
  if (typeof width === 'string') return 10_000 + parseInt(width, 10);
  return width || Infinity;
}

function long(size: Size): number {
  return Math.max(size.width, size.height);
}

function natural(img: HTMLImageElement): Size | null {
  const { naturalWidth: width, naturalHeight: height } = img;
  return width > 0 && height > 0 ? { width, height } : null;
}

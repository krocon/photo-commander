import { Injectable } from '@angular/core';
import { imageUrl } from '../backend/image-url';
import { PhotoEntry } from './photos.models';

/** The steps Rust makes (A24, A25). */
export const THUMB_SIZES = [256, 512, 1024] as const;
export type ThumbSize = (typeof THUMB_SIZES)[number];
/** `0` = full resolution. */
export const PHOTO_WIDTHS = [1600, 2560, 3840] as const;
export type PhotoWidth = 0 | (typeof PHOTO_WIDTHS)[number];

/** The smallest step that covers `px` device pixels. */
export function thumbSizeFor(px: number): ThumbSize {
  return THUMB_SIZES.find((s) => s >= px) ?? 1024;
}

/** `0` (full resolution) when even the largest step is too small. */
export function photoWidthFor(px: number): PhotoWidth {
  return PHOTO_WIDTHS.find((s) => s >= px) ?? 0;
}

/**
 * The addresses of the images (design 001 §4.3): ids of the scan and the photo, never a path.
 * `?v=<mtime>`: a changed photo gets a new address, everything else stays in the cache.
 */
export abstract class ImagesApi {
  abstract thumbUrl(scanId: string, photo: PhotoEntry, size: ThumbSize): string;
  abstract photoUrl(scanId: string, photo: PhotoEntry, width: PhotoWidth): string;
  /** Browser only: the original as a download. */
  abstract downloadUrl(scanId: string, photo: PhotoEntry): string;
}

@Injectable()
export class BackendImagesApi extends ImagesApi {
  thumbUrl(scanId: string, photo: PhotoEntry, size: ThumbSize): string {
    return `${imageUrl('thumb', `${scanId}.${photo.id}.${size}`)}?v=${photo.modifiedMs ?? 0}`;
  }

  photoUrl(scanId: string, photo: PhotoEntry, width: PhotoWidth): string {
    return `${imageUrl('photo', `${scanId}.${photo.id}.${width}`)}?v=${photo.modifiedMs ?? 0}`;
  }

  downloadUrl(scanId: string, photo: PhotoEntry): string {
    return `download/${scanId}.${photo.id}`;
  }
}

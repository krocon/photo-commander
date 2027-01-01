import { Injectable } from '@angular/core';
import { imageUrl } from '../backend/image-url';
import { PhotoEntry } from './photos.models';

/** The steps Rust makes (A24, A25). */
export const THUMB_SIZES = [256, 512, 1024] as const;
export type ThumbSize = (typeof THUMB_SIZES)[number];
/** `0` = full resolution. */
export const PHOTO_WIDTHS = [1600, 2560, 3840] as const;
type Step = (typeof PHOTO_WIDTHS)[number];
export type PhotoWidth = 0 | Step;
/** The same step from the sensor data of a RAW: slower, sharper than its embedded picture (A42). */
export type SharpWidth = `${Step}s`;
/** Unedited working image for the live editor (A55): bypasses sidecar ops and stays stably cached. */
export type UneditedWidth = '1600u' | '2560u';

/** The smallest step that covers `px` device pixels. */
export function thumbSizeFor(px: number): ThumbSize {
  return THUMB_SIZES.find((s) => s >= px) ?? 1024;
}

/** `0` (full resolution) when even the largest step is too small. */
export function photoWidthFor(px: number): PhotoWidth {
  return PHOTO_WIDTHS.find((s) => s >= px) ?? 0;
}

/**
 * Tells a changed photo (or edit recipe) from the one before. Some programs keep the time of a
 * file they change. Pass `editHash` explicitly (including `null` to omit) to override `photo.editHash`.
 */
export function versionOf(photo: PhotoEntry, editHash?: string | null): string {
  const base = `${photo.modifiedMs ?? 0}-${photo.size}`;
  const hash = editHash !== undefined ? editHash : photo.editHash;
  return hash ? `${base}-${hash}` : base;
}

function isUneditedWidth(width: PhotoWidth | SharpWidth | UneditedWidth): width is UneditedWidth {
  return typeof width === 'string' && width.endsWith('u');
}

/**
 * The addresses of the images (design 001 §4.3): ids of the scan and the photo, never a path.
 * `?v=<mtime>-<size>[-<editHash>]`: a changed photo or sidecar edit gets a new address, everything
 * else stays in the cache. Unedited (`1600u`/`2560u`) URLs always omit `editHash`.
 */
export abstract class ImagesApi {
  abstract thumbUrl(
    scanId: string,
    photo: PhotoEntry,
    size: ThumbSize,
    editHash?: string | null,
  ): string;
  abstract photoUrl(
    scanId: string,
    photo: PhotoEntry,
    width: PhotoWidth | SharpWidth | UneditedWidth,
    editHash?: string | null,
  ): string;
  /** Unedited working image (`1600u` or `2560u`) for the editor; never carries `editHash`. */
  abstract uneditedUrl(scanId: string, photo: PhotoEntry, width: 1600 | 2560): string;
  /** Browser only: the original as a download. */
  abstract downloadUrl(scanId: string, photo: PhotoEntry): string;
}

@Injectable()
export class BackendImagesApi extends ImagesApi {
  thumbUrl(scanId: string, photo: PhotoEntry, size: ThumbSize, editHash?: string | null): string {
    return `${imageUrl('thumb', `${scanId}.${photo.id}.${size}`)}?v=${versionOf(photo, editHash)}`;
  }

  photoUrl(
    scanId: string,
    photo: PhotoEntry,
    width: PhotoWidth | SharpWidth | UneditedWidth,
    editHash?: string | null,
  ): string {
    const version = isUneditedWidth(width) ? versionOf(photo, null) : versionOf(photo, editHash);
    return `${imageUrl('photo', `${scanId}.${photo.id}.${width}`)}?v=${version}`;
  }

  uneditedUrl(scanId: string, photo: PhotoEntry, width: 1600 | 2560): string {
    return this.photoUrl(scanId, photo, `${width}u`);
  }

  downloadUrl(scanId: string, photo: PhotoEntry): string {
    return `download/${scanId}.${photo.id}`;
  }
}

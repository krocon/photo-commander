import { Injectable } from '@angular/core';
import { cancelled, FsError } from '../app/core/errors/fs-error';
import {
  ImagesApi,
  PhotoWidth,
  SharpWidth,
  ThumbSize,
  UneditedWidth,
  versionOf,
} from '../app/core/photos/images-api';
import { PhotosApi } from '../app/core/photos/photos-api';
import {
  MetaEvent,
  OpenedFolder,
  PhotoEntry,
  PhotoInfo,
  ScanEvent,
} from '../app/core/photos/photos.models';
import { openedFolder, photoInfo, stats } from './fixtures';

export interface FakeScan {
  readonly path: string;
  readonly recursive: boolean;
  readonly signal: AbortSignal;
  readonly opened: OpenedFolder;
  emit(event: ScanEvent): void;
  /** The photos at once and the end of the scan. */
  finish(photos: PhotoEntry[]): void;
}

/** Test double of `PhotosApi` (never import in app code): the test sends the events. */
@Injectable()
export class FakePhotosApi extends PhotosApi {
  readonly calls: string[] = [];
  readonly scans: FakeScan[] = [];
  readonly metaRuns: { scanId: string; signal: AbortSignal; emit: (e: MetaEvent) => void }[] = [];
  failOpen: FsError | null = null;
  failInfo: FsError | null = null;
  failExternal: FsError | null = null;
  /** Photo id → what `info` answers. */
  readonly infos = new Map<string, PhotoInfo>();

  open(
    path: string,
    recursive: boolean,
    onEvent: (event: ScanEvent) => void,
    signal: AbortSignal,
  ): Promise<OpenedFolder> {
    this.calls.push(`open ${path}${recursive ? ' recursive' : ''}`);
    if (signal.aborted) return Promise.reject(cancelled());
    if (this.failOpen) return Promise.reject(this.failOpen);
    const opened = openedFolder(path, recursive, `scan-${this.scans.length + 1}`);
    this.scans.push({
      path,
      recursive,
      signal,
      opened,
      emit: onEvent,
      finish: (photos) => {
        onEvent({ kind: 'batch', photos });
        onEvent({ kind: 'done', scannedAt: 0, stats: stats({ photos: photos.length }) });
      },
    });
    return Promise.resolve(opened);
  }

  readMetadata(
    scanId: string,
    onEvent: (event: MetaEvent) => void,
    signal: AbortSignal,
  ): Promise<number> {
    this.calls.push(`meta ${scanId}`);
    this.metaRuns.push({ scanId, signal, emit: onEvent });
    return Promise.resolve(0);
  }

  info(scanId: string, photoId: string): Promise<PhotoInfo> {
    this.calls.push(`info ${scanId} ${photoId}`);
    return this.failInfo
      ? Promise.reject(this.failInfo)
      : Promise.resolve(this.infos.get(photoId) ?? photoInfo());
  }

  reveal(scanId: string, photoId: string): Promise<void> {
    this.calls.push(`reveal ${scanId} ${photoId}`);
    return this.failExternal ? Promise.reject(this.failExternal) : Promise.resolve();
  }

  openExternal(scanId: string, photoId: string): Promise<void> {
    this.calls.push(`openExternal ${scanId} ${photoId}`);
    return this.failExternal ? Promise.reject(this.failExternal) : Promise.resolve();
  }

  /** The scan opened last. */
  get last(): FakeScan {
    const scan = this.scans.at(-1);
    if (!scan) throw new Error('nothing opened');
    return scan;
  }
}

/** Addresses that say what was asked for; nothing is loaded in jsdom. */
@Injectable()
export class FakeImagesApi extends ImagesApi {
  thumbUrl(scanId: string, photo: PhotoEntry, size: ThumbSize, editHash?: string | null): string {
    return `thumb/${scanId}.${photo.id}.${size}?v=${versionOf(photo, editHash)}`;
  }

  photoUrl(
    scanId: string,
    photo: PhotoEntry,
    width: PhotoWidth | SharpWidth | UneditedWidth,
    editHash?: string | null,
  ): string {
    const version =
      typeof width === 'string' && width.endsWith('u')
        ? versionOf(photo, null)
        : versionOf(photo, editHash);
    return `photo/${scanId}.${photo.id}.${width}?v=${version}`;
  }

  uneditedUrl(scanId: string, photo: PhotoEntry, width: 1600 | 2560): string {
    return this.photoUrl(scanId, photo, `${width}u`);
  }

  downloadUrl(scanId: string, photo: PhotoEntry): string {
    return `download/${scanId}.${photo.id}`;
  }
}

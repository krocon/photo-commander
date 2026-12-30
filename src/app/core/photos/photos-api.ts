import { Injectable } from '@angular/core';
import { call, callStream } from '../backend/call';
import { backendUnavailable } from '../errors/fs-error';
import { MetaEvent, OpenedFolder, PhotoInfo, ScanEvent } from './photos.models';

/** Typed facade of the photos of a folder; tests bind `FakePhotosApi`. */
export abstract class PhotosApi {
  /** Lists a folder; the photos arrive as events until `signal` ends our listening (A5). */
  abstract open(
    path: string,
    recursive: boolean,
    onEvent: (event: ScanEvent) => void,
    signal: AbortSignal,
  ): Promise<OpenedFolder>;
  /** Reads what is missing for sorting by date taken (E3); resolves with the number of photos. */
  abstract readMetadata(
    scanId: string,
    onEvent: (event: MetaEvent) => void,
    signal: AbortSignal,
  ): Promise<number>;
  abstract info(scanId: string, photoId: string): Promise<PhotoInfo>;
  /** Desktop only. */
  abstract reveal(scanId: string, photoId: string): Promise<void>;
  /** Desktop only. */
  abstract openExternal(scanId: string, photoId: string): Promise<void>;
}

@Injectable()
export class BackendPhotosApi extends PhotosApi {
  open(
    path: string,
    recursive: boolean,
    onEvent: (event: ScanEvent) => void,
    signal: AbortSignal,
  ): Promise<OpenedFolder> {
    let cached = false;
    let over = false;
    return callStream<OpenedFolder, ScanEvent>(
      'open_folder',
      { path, recursive },
      {
        signal,
        onEvent: (e) => {
          if (e.kind === 'cached') cached = true;
          else if (e.kind === 'done' || e.kind === 'cancelled' || e.kind === 'failed') over = true;
          onEvent(e);
        },
        // the connection is gone: a scan that was not over has failed for us
        onLost: () => {
          if (!over) onEvent({ kind: 'failed', error: backendUnavailable(), cacheKept: cached });
        },
      },
    );
  }

  readMetadata(
    scanId: string,
    onEvent: (event: MetaEvent) => void,
    signal: AbortSignal,
  ): Promise<number> {
    let over = false;
    return callStream<number, MetaEvent>(
      'read_metadata',
      { scanId },
      {
        signal,
        onEvent: (e) => {
          over = e.kind === 'done';
          onEvent(e);
        },
        onLost: () => {
          if (!over) onEvent({ kind: 'done', cancelled: true });
        },
      },
    );
  }

  info(scanId: string, photoId: string): Promise<PhotoInfo> {
    return call<PhotoInfo>('photo_info', { scanId, photoId });
  }

  reveal(scanId: string, photoId: string): Promise<void> {
    return call<void>('reveal_photo', { scanId, photoId });
  }

  openExternal(scanId: string, photoId: string): Promise<void> {
    return call<void>('open_photo_external', { scanId, photoId });
  }
}

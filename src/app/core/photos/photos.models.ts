import type { FsError } from '../errors/fs-error';
import type { FolderRef } from '../library/library.models';
import type { ItemState } from '../sidecar/sidecar.models';

/** Mirror of Rust `model.rs` (design 001 §4.1); every change on both sides. */

/** The answer of `open_folder`; the photos follow as events. */
export interface OpenedFolder {
  readonly scanId: string;
  readonly folder: FolderRef;
  /** From the root down to the folder itself. */
  readonly crumbs: readonly FolderRef[];
  readonly parent: string | null;
  readonly recursive: boolean;
}

export type PhotoFormat =
  | 'jpeg'
  | 'png'
  | 'gif'
  | 'webp'
  | 'bmp'
  | 'tiff'
  | 'heic'
  | 'avif'
  | 'raw'
  | 'jxl'
  | 'psd'
  | 'hdr'
  | 'tga'
  | 'ico'
  | 'qoi'
  | 'pnm';

export interface PhotoEntry {
  readonly id: string;
  /** Always the id of the base original photo (A49). */
  readonly sourceId: string;
  /** `null` for the base photo, `"01"`, `"02"`, … for development variants (E24). */
  readonly variant: string | null;
  readonly variantLabel?: string;
  readonly name: string;
  /** Below the opened folder, for display, filter and sort only. */
  readonly rel: string;
  /** Upper case extension, the text of the badge (`NEF`). */
  readonly ext: string;
  readonly format: PhotoFormat;
  readonly size: number;
  readonly modifiedMs: number | null;
  readonly editHash?: string;
}

/** Short metadata: status bar and sorting. */
export interface PhotoMeta {
  /** Upright size in pixels. */
  readonly width: number | null;
  readonly height: number | null;
  /** The clock of the camera, without a time zone: format it with UTC (`cameraTime`). */
  readonly takenMs: number | null;
  readonly camera?: string;
  readonly focalMm?: number;
  readonly aperture?: number;
  /** Ready for display: `1/250`, `2.5`. */
  readonly exposure?: string;
  readonly iso?: number;
}

/** Everything the inspector shows. */
export interface PhotoInfo extends PhotoMeta {
  /** Desktop: the full path; server: the name of the root + `rel`. */
  readonly location: string;
  readonly make?: string;
  readonly model?: string;
  readonly lens?: string;
  readonly focal35Mm?: number;
  readonly bias?: number;
  readonly whiteBalance?: 'auto' | 'manual';
  readonly flash?: boolean;
  readonly orientation?: number;
  readonly colorSpace?: string;
  /**
   * Of a RAW whose sensor data can be developed (A42): the picture the camera put into it. Then
   * `width` and `height` are those of the sensor.
   */
  readonly preview?: { readonly width: number; readonly height: number };
}

export interface ScanStats {
  readonly photos: number;
  readonly dirs: number;
  readonly unreadableDirs: number;
  readonly skipped: number;
  /** The scan stopped at the limit (A12): photos are missing. */
  readonly truncated: boolean;
  readonly durationMs: number;
}

export interface FolderCount {
  readonly path: string;
  readonly photos: number;
}

/** Events of `open_folder`; at most 2 000 photos each. */
export type ScanEvent =
  | { kind: 'cached'; photos: PhotoEntry[]; scannedAt: number; complete: boolean }
  | { kind: 'cachedMore'; photos: PhotoEntry[]; complete: boolean }
  | { kind: 'started'; firstScan: boolean }
  | { kind: 'batch'; photos: PhotoEntry[] }
  | { kind: 'progress'; photos: number; dirs: number }
  | { kind: 'diff'; added: PhotoEntry[]; removed: string[]; changed: PhotoEntry[] }
  | { kind: 'counts'; items: FolderCount[] }
  | { kind: 'states'; items: ItemState[] }
  | { kind: 'done'; scannedAt: number; stats: ScanStats }
  | { kind: 'cancelled' }
  | { kind: 'failed'; error: FsError; cacheKept: boolean };

/** Events of `read_metadata`. */
export type MetaEvent =
  | { kind: 'progress'; done: number; total: number }
  | { kind: 'items'; items: { id: string; meta: PhotoMeta }[] }
  | { kind: 'done'; cancelled: boolean };

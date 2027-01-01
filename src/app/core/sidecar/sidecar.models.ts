import type { PhotoEntry } from '../photos/photos.models';

/** Mirror of Rust `model.rs` / `sidecar.rs` (design 002 §5.1); every change on both sides. */

export type ColorLabel = 'red' | 'yellow' | 'green' | 'blue';
export const COLOR_LABELS: readonly ColorLabel[] = ['red', 'yellow', 'green', 'blue'];

export type Rating = 0 | 1 | 2 | 3 | 4 | 5;
export const RATINGS: readonly Rating[] = [0, 1, 2, 3, 4, 5];

/** Tags attached to a photo or development variant (E21–E23). */
export interface PhotoTags {
  readonly rating: Rating;
  readonly color: ColorLabel | null;
  readonly rejected: boolean;
  readonly updatedAt?: string;
}

/** Partial tag update sent to `set_tags`: omitted fields stay unchanged, `color: null` clears it. */
export interface PhotoTagsPatch {
  readonly rating?: Rating;
  readonly color?: ColorLabel | null;
  readonly rejected?: boolean;
}

/** Per-item tag and edit state, kept beside `PhotoEntry` to preserve object identity (A30). */
export interface ItemState {
  readonly id: string;
  readonly tags: PhotoTags;
  readonly editHash?: string;
  readonly opCount: number;
  readonly variantLabel?: string;
}

/** Result of `create_variant` (design 002 §5.3). */
export interface CreatedVariant {
  readonly entry: PhotoEntry;
  readonly state: ItemState;
}

/** Single non-destructive edit operation in a sidecar recipe (design 002 §4, A50, A52). */
export interface EditOp {
  readonly id: string;
  readonly op: string;
  readonly enabled: boolean;
  readonly label?: string;
  readonly params: Record<string, unknown>;
  readonly [extra: string]: unknown;
}

/** Full photo or variant sidecar loaded by `get_sidecar` / saved by `save_sidecar`. */
export interface PhotoSidecar {
  readonly source: string;
  readonly variant: string | null;
  readonly label: string | null;
  readonly tags: PhotoTags;
  readonly ops: EditOp[];
  readonly editHash: string | null;
  readonly updatedAt: string | null;
}

/** Reusable edit op template without photo-local `id` (presets & `batch_apply_ops`, A58). */
export interface EditOpTemplate {
  readonly op: string;
  readonly enabled: boolean;
  readonly label?: string;
  readonly params: Record<string, unknown>;
}

/** Saved edit preset stored in `<config>/presets/<slug>.json` (A58). */
export interface EditPreset {
  readonly slug: string;
  readonly name: string;
  readonly ops: EditOpTemplate[];
  readonly updatedAt: string;
}

export const BATCH_OP_MODES = ['replaceTypes', 'append', 'replaceAll'] as const;
export type BatchOpMode = (typeof BATCH_OP_MODES)[number];

export const EXPORT_FORMATS = ['jpeg', 'png', 'webp', 'tiff'] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

export const EXPORT_COLOR_SPACES = ['srgb', 'displayP3', 'original'] as const;
export type ExportColorSpace = (typeof EXPORT_COLOR_SPACES)[number];

export const CONFLICT_POLICIES = ['unique', 'skip', 'overwrite'] as const;
export type ConflictPolicy = (typeof CONFLICT_POLICIES)[number];

export type ExportDestination =
  | { readonly kind: 'subfolder'; readonly name: string }
  | { readonly kind: 'folder'; readonly path: string }
  | { readonly kind: 'download' };

/** Parameters for `export_photos` (A56, A57, E33). */
export interface ExportRequest {
  readonly scanId: string;
  readonly photoIds: readonly string[];
  readonly format: ExportFormat;
  readonly quality: number;
  readonly bitDepth?: 8 | 16;
  readonly maxSide?: number | null;
  readonly colorSpace: ExportColorSpace;
  readonly keepExif: boolean;
  readonly destination: ExportDestination;
  readonly conflict: ConflictPolicy;
  readonly nameTemplate?: string;
}

export interface ExportStarted {
  readonly total: number;
}

export type ExportEvent =
  | { readonly kind: 'started'; readonly total: number }
  | {
      readonly kind: 'fileDone';
      readonly id: string;
      readonly outputName: string;
      readonly done: number;
      readonly total: number;
    }
  | {
      readonly kind: 'fileSkipped';
      readonly id: string;
      readonly reason: string;
      readonly done: number;
      readonly total: number;
    }
  | {
      readonly kind: 'fileFailed';
      readonly id: string;
      readonly error: {
        readonly code: string;
        readonly message: string;
        readonly path?: string | null;
      };
      readonly done: number;
      readonly total: number;
    }
  | {
      readonly kind: 'done';
      readonly written: number;
      readonly skipped: number;
      readonly failed: number;
      readonly durationMs: number;
      readonly downloadToken?: string;
    }
  | { readonly kind: 'cancelled'; readonly written: number };

export const EMPTY_TAGS: PhotoTags = Object.freeze({
  rating: 0,
  color: null,
  rejected: false,
});

export function emptyItemState(id: string): ItemState {
  return { id, tags: EMPTY_TAGS, opCount: 0 };
}

export function applyTagsPatch(current: PhotoTags, patch: PhotoTagsPatch): PhotoTags {
  return {
    rating: patch.rating !== undefined ? patch.rating : current.rating,
    color: patch.color !== undefined ? patch.color : current.color,
    rejected: patch.rejected !== undefined ? patch.rejected : current.rejected,
    ...(current.updatedAt !== undefined ? { updatedAt: current.updatedAt } : {}),
  };
}

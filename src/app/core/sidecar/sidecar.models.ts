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

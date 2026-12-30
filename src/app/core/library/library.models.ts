/** Mirror of Rust `model.rs` (design 001 §4.1); every change on both sides. */

/** `path` is opaque: never split, joined or shown as a path here. */
export interface FolderRef {
  readonly path: string;
  readonly name: string;
}

export interface RecentFolder {
  readonly id: string;
  readonly name: string;
  /** The path for display. */
  readonly display: string;
}

export interface LibraryState {
  /** The top nodes of the tree. */
  readonly roots: readonly FolderRef[];
  /** Start folders used before (desktop only). */
  readonly recent: readonly RecentFolder[];
  /** A native folder dialog exists. */
  readonly canPick: boolean;
}

export interface FolderNode extends FolderRef {
  /** Photos in the whole subtree; `null` = not known (A9). */
  readonly photos: number | null;
}

export interface FolderListing {
  readonly path: string;
  /** Where the folder lies, for display; `''` for the list of the roots. */
  readonly location: string;
  readonly parent: string | null;
  readonly folders: readonly FolderNode[];
  readonly truncated: boolean;
}

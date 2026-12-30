import { computed, inject, Injectable, linkedSignal } from '@angular/core';
import { FsError } from '../../core/errors/fs-error';
import { FolderListing, FolderNode, FolderRef } from '../../core/library/library.models';
import { OpenedFolder } from '../../core/photos/photos.models';
import { PhotosStore } from '../photos/photos.store';
import { FolderCache } from './folder-cache';
import { LibraryStore } from './library.store';

export interface FolderRow {
  readonly kind: 'folder';
  readonly path: string;
  readonly name: string;
  /** 1 = a start folder. */
  readonly level: number;
  /** Place among its siblings, from 1, and how many there are. */
  readonly at: number;
  readonly of: number;
  readonly parent: string | null;
  readonly count: number | null;
  /** Its subfolders are shown, or being read. */
  readonly open: boolean;
  /** It is known that there are no subfolders. */
  readonly leaf: boolean;
  /** Its subfolders are wanted and not there yet. */
  readonly pending: boolean;
  /** Why it could not be read. */
  readonly error: FsError | null;
}

/** Below the subfolders of a folder with too many of them. */
export interface CutRow {
  readonly kind: 'cut';
  readonly path: string;
  readonly level: number;
  readonly shown: number;
}

export type TreeRow = FolderRow | CutRow;

/** What the rows are made of; `FolderCache` in the app. */
export interface TreeSource {
  listing(path: string): FolderListing | undefined;
  error(path: string): FsError | undefined;
  count(folder: FolderNode): number | null;
}

/** The visible rows from top to bottom. */
export function treeRows(
  roots: readonly FolderRef[],
  expanded: ReadonlySet<string>,
  source: TreeSource,
): TreeRow[] {
  const rows: TreeRow[] = [];
  const add = (folders: readonly FolderNode[], level: number, parent: string | null) => {
    folders.forEach((folder, i) => {
      const { path, name } = folder;
      const listing = source.listing(path);
      const error = source.error(path) ?? null;
      const leaf = listing?.folders.length === 0;
      const wanted = expanded.has(path) && !leaf;
      const open = wanted && (listing !== undefined || error === null);
      rows.push({
        kind: 'folder',
        path,
        name,
        level,
        at: i + 1,
        of: folders.length,
        parent,
        count: source.count(folder),
        open,
        leaf,
        pending: open && listing === undefined,
        error,
      });
      if (!open || !listing) return;
      add(listing.folders, level + 1, path);
      if (listing.truncated) {
        rows.push({ kind: 'cut', path, level: level + 1, shown: listing.folders.length });
      }
    });
  };
  add(
    roots.map((root) => ({ ...root, photos: null })),
    1,
    null,
  );
  return rows;
}

/**
 * What is open in the folder tree and where its cursor is (root store: hiding the sidebar forgets
 * nothing). Another start folder begins with a closed tree.
 */
@Injectable({ providedIn: 'root' })
export class FolderTreeStore {
  private readonly library = inject(LibraryStore);
  private readonly photos = inject(PhotosStore);
  private readonly cache = inject(FolderCache);

  private readonly expanded = linkedSignal<readonly FolderRef[], ReadonlySet<string>>({
    source: this.library.roots,
    computation: () => new Set(),
  });
  /** The folder the tree was opened for last. */
  private readonly revealed = linkedSignal<readonly FolderRef[], string | null>({
    source: this.library.roots,
    computation: () => null,
  });
  private readonly wanted = linkedSignal<readonly FolderRef[], string | null>({
    source: this.library.roots,
    computation: () => null,
  });

  readonly rows = computed(() => treeRows(this.library.roots(), this.expanded(), this.cache));
  readonly folders = computed(() => this.rows().filter((r) => r.kind === 'folder'));

  /** The folder with the cursor: the one tab stop of the tree. */
  readonly active = computed<FolderRow | null>(() => {
    const folders = this.folders();
    const find = (path: string | null | undefined) => folders.find((r) => r.path === path);
    const chosen = find(this.wanted());
    if (chosen) return chosen;
    // not there (yet): the folder closest to the opened one
    for (const crumb of [...(this.photos.opened()?.crumbs ?? [])].reverse()) {
      const row = find(crumb.path);
      if (row) return row;
    }
    return folders[0] ?? null;
  });

  setActive(path: string): void {
    this.wanted.set(path);
  }

  /** Moves the cursor by rows, `±Infinity` = to the end. */
  move(by: number): void {
    const folders = this.folders();
    const at = folders.findIndex((r) => r.path === this.active()?.path);
    const to = folders[Math.min(folders.length - 1, Math.max(0, at + by))];
    if (to) this.wanted.set(to.path);
  }

  /** `→`: shows the subfolders, then goes to the first one. */
  expandOrEnter(): void {
    const row = this.active();
    if (!row || row.leaf) return;
    if (!row.open) this.open(row);
    else if (this.cache.listing(row.path)) this.move(1);
  }

  /** `←`: hides the subfolders, then goes to the parent. */
  collapseOrLeave(): void {
    const row = this.active();
    if (row?.open) this.close(row);
    else if (row?.parent) this.wanted.set(row.parent);
  }

  toggle(row: FolderRow): void {
    if (row.open) this.close(row);
    else this.open(row);
  }

  /** Reads a folder that could not be read once more. */
  retry(path: string): void {
    void this.cache.load(path, true);
  }

  /** Reads what is open and not there yet; the cache answers a second request with the first. */
  loadPending(): void {
    for (const row of this.folders()) if (row.pending) void this.cache.load(row.path);
  }

  /**
   * Opens the tree down to the folder that is shown now – once for every folder: what somebody
   * closes afterwards stays closed. A start folder shows its subfolders as well.
   */
  reveal({ folder, crumbs }: OpenedFolder): void {
    if (this.revealed() === folder.path) return;
    this.revealed.set(folder.path);
    this.wanted.set(folder.path);
    const open = crumbs.length > 1 ? crumbs.slice(0, -1) : crumbs;
    this.expanded.update((before) => new Set([...before, ...open.map((c) => c.path)]));
    // all at once instead of level by level
    for (const { path } of open) void this.cache.load(path);
  }

  private open(row: FolderRow): void {
    this.expanded.update((before) => new Set(before).add(row.path));
    if (row.error) this.retry(row.path);
  }

  private close(row: FolderRow): void {
    this.expanded.update((before) => {
      const next = new Set(before);
      next.delete(row.path);
      return next;
    });
    // the cursor was somewhere below
    if (!this.folders().some((r) => r.path === this.wanted())) this.wanted.set(row.path);
  }
}

import { inject, Injectable, signal } from '@angular/core';
import { FsError, toFsError } from '../../core/errors/fs-error';
import { LibraryApi } from '../../core/library/library-api';
import { FolderListing, FolderNode } from '../../core/library/library.models';
import { FolderCount } from '../../core/photos/photos.models';

/**
 * The folders read so far, shared by the tree, the folder tiles and the folder picker: one
 * `list_folders` per folder, never the whole tree (sleeping drives stay asleep). The numbers of
 * photos come from finished scans (A9).
 */
@Injectable({ providedIn: 'root' })
export class FolderCache {
  private readonly api = inject(LibraryApi);
  private readonly lists = signal<ReadonlyMap<string, FolderListing>>(new Map());
  private readonly counts = signal<ReadonlyMap<string, number>>(new Map());
  private readonly failures = signal<ReadonlyMap<string, FsError>>(new Map());
  private readonly running = new Map<string, Promise<FolderListing | null>>();
  /** Bumped by `clear`: an answer that comes later belongs to the old start folder. */
  private generation = 0;

  /** What was read of `path`; `undefined` = nothing yet. Reactive. */
  listing(path: string): FolderListing | undefined {
    return this.lists().get(path);
  }

  /** Why reading `path` failed the last time. Reactive. */
  error(path: string): FsError | undefined {
    return this.failures().get(path);
  }

  /** Photos in the whole subtree, `null` = not known. Reactive. */
  count(folder: FolderNode): number | null {
    return this.counts().get(folder.path) ?? folder.photos;
  }

  /** Reads `path` unless it is there already (`fresh`: again). `null` = it failed. */
  load(path: string, fresh = false): Promise<FolderListing | null> {
    const known = this.lists().get(path);
    if (known && !fresh) return Promise.resolve(known);
    let run = this.running.get(path);
    if (!run) {
      run = this.read(path, this.generation).finally(() => this.running.delete(path));
      this.running.set(path, run);
    }
    return run;
  }

  setCounts(items: readonly FolderCount[]): void {
    if (items.length === 0) return;
    const next = new Map(this.counts());
    for (const { path, photos } of items) next.set(path, photos);
    this.counts.set(next);
  }

  /** Another start folder. */
  clear(): void {
    this.generation++;
    this.running.clear();
    this.lists.set(new Map());
    this.counts.set(new Map());
    this.failures.set(new Map());
  }

  private async read(path: string, generation: number): Promise<FolderListing | null> {
    try {
      const listing = await this.api.listFolders(path);
      if (generation !== this.generation) return null;
      this.lists.update((m) => new Map(m).set(path, listing));
      if (this.failures().has(path)) this.fail(path, undefined);
      return listing;
    } catch (e) {
      if (generation === this.generation) this.fail(path, toFsError(e));
      return null;
    }
  }

  private fail(path: string, error: FsError | undefined): void {
    this.failures.update((m) => {
      const next = new Map(m);
      if (error) next.set(path, error);
      else next.delete(path);
      return next;
    });
  }
}

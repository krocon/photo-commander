import { Injectable } from '@angular/core';
import { FsError } from '../app/core/errors/fs-error';
import { LibraryApi } from '../app/core/library/library-api';
import { FolderListing, FolderNode, LibraryState } from '../app/core/library/library.models';
import { folder, listing, ref } from './fixtures';

/** Test double of `LibraryApi` (never import in app code): a folder tree in memory. */
@Injectable()
export class FakeLibraryApi extends LibraryApi {
  readonly calls: string[] = [];
  state: LibraryState = {
    roots: [ref('/photos')],
    recent: [],
    canPick: false,
    capabilities: { writable: false, canPick: false, canExportToFolder: false },
  };
  /** Path → its folders. */
  tree: Record<string, readonly FolderNode[]> = {
    '/photos': [folder('/photos/2024', 42), folder('/photos/2025', 60)],
    '/photos/2025': [folder('/photos/2025/Bergtour', 38), folder('/photos/2025/Reise')],
  };
  /** What the folder dialog answers; `null` = cancelled. */
  picked: LibraryState | null = null;
  failLoad: FsError | null = null;
  failPick: FsError | null = null;
  /** Paths that cannot be read. */
  readonly failList = new Map<string, FsError>();

  load(): Promise<LibraryState> {
    this.calls.push('load');
    return this.failLoad ? Promise.reject(this.failLoad) : Promise.resolve(this.state);
  }

  pickStartFolder(): Promise<LibraryState | null> {
    this.calls.push('pick');
    return this.failPick ? Promise.reject(this.failPick) : Promise.resolve(this.picked);
  }

  useRecent(id: string): Promise<LibraryState> {
    this.calls.push(`recent ${id}`);
    return this.failPick
      ? Promise.reject(this.failPick)
      : Promise.resolve(this.picked ?? this.state);
  }

  listFolders(path: string | null): Promise<FolderListing> {
    this.calls.push(`list ${path}`);
    if (path === null) {
      return Promise.resolve(
        listing(
          '',
          this.state.roots.map((r) => folder(r.path)),
        ),
      );
    }
    const error = this.failList.get(path);
    return error ? Promise.reject(error) : Promise.resolve(listing(path, this.tree[path] ?? []));
  }
}

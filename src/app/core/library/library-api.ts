import { Injectable } from '@angular/core';
import { call } from '../backend/call';
import { FolderListing, LibraryState } from './library.models';

/** Typed facade of the start folder and the folder tree; tests bind `FakeLibraryApi`. */
export abstract class LibraryApi {
  abstract load(): Promise<LibraryState>;
  /** Desktop: the folder dialog of the system; `null` = closed without a choice. */
  abstract pickStartFolder(): Promise<LibraryState | null>;
  /** Desktop: one of `LibraryState.recent`. */
  abstract useRecent(id: string): Promise<LibraryState>;
  /** The folders in `path`, `null` = the roots. Reads one folder, never the tree. */
  abstract listFolders(path: string | null): Promise<FolderListing>;
}

@Injectable()
export class BackendLibraryApi extends LibraryApi {
  load(): Promise<LibraryState> {
    return call<LibraryState>('load_library');
  }

  pickStartFolder(): Promise<LibraryState | null> {
    return call<LibraryState | null>('pick_start_folder');
  }

  useRecent(id: string): Promise<LibraryState> {
    return call<LibraryState>('use_recent_folder', { id });
  }

  listFolders(path: string | null): Promise<FolderListing> {
    return call<FolderListing>('list_folders', { path });
  }
}

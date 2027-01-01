import { computed, inject, Injectable, signal } from '@angular/core';
import { FsError, toFsError } from '../../core/errors/fs-error';
import { LibraryApi } from '../../core/library/library-api';
import { LibraryState } from '../../core/library/library.models';
import { SettingsStore } from '../../core/settings/settings.store';
import { PhotosStore } from '../photos/photos.store';
import { FolderCache } from './folder-cache';

interface Visit {
  readonly path: string;
  /** Where the cursor was when the folder was left. */
  cursor: string | null;
}

/** Visited folders that are remembered. */
const MAX_HISTORY = 100;

/**
 * Which folder is shown (root store): the start folder(s), the way through the folders with
 * back and forward, and the recursive mode. The photos themselves are in `PhotosStore`.
 */
@Injectable({ providedIn: 'root' })
export class LibraryStore {
  private readonly api = inject(LibraryApi);
  private readonly settings = inject(SettingsStore);
  private readonly photos = inject(PhotosStore);
  private readonly folders = inject(FolderCache);

  readonly state = signal<LibraryState | null>(null);
  /** The start folder could not be loaded or chosen. */
  readonly error = signal<FsError | null>(null);
  /** The library was asked for; without a start folder the app offers "Open folder". */
  readonly loaded = signal(false);

  readonly roots = computed(() => this.state()?.roots ?? []);
  readonly writable = computed(() => this.state()?.capabilities.writable ?? false);
  readonly recursive = computed(() => this.settings.values()['library.recursive']);

  private readonly visits = signal<readonly Visit[]>([]);
  private readonly at = signal(-1);
  /** The folder that is shown or being opened; `null` = none yet. */
  readonly path = computed(() => this.visits()[this.at()]?.path ?? null);
  readonly canBack = computed(() => this.at() > 0);
  readonly canForward = computed(() => this.at() < this.visits().length - 1);
  readonly canUp = computed(() => !!this.photos.opened()?.parent);

  /** Loads the start folder and opens the folder of the last session, else the first root. */
  async init(): Promise<void> {
    try {
      this.state.set(await this.api.load());
    } catch (e) {
      this.error.set(toFsError(e));
      return;
    } finally {
      this.loaded.set(true);
    }
    const last = this.settings.get('library.lastFolder');
    const root = this.roots()[0]?.path;
    if (last && root) {
      await this.open(last);
      // moved, deleted, or below another start folder: the root shows something for sure
      if (this.photos.phase() !== 'failed' || this.path() !== last || last === root) return;
      this.visits.set([]);
      this.at.set(-1);
    }
    if (root) await this.open(root);
  }

  /** Shows a folder; `cursor`: the item that gets the cursor there. */
  open(path: string, cursor: string | null = null): Promise<void> {
    if (path === this.path()) {
      return this.photos.phase() === 'failed' ? this.photos.reopen() : Promise.resolve();
    }
    this.remember();
    const visits = [...this.visits().slice(0, this.at() + 1), { path, cursor }].slice(-MAX_HISTORY);
    this.visits.set(visits);
    this.at.set(visits.length - 1);
    return this.show();
  }

  back(): Promise<void> {
    return this.go(-1);
  }

  forward(): Promise<void> {
    return this.go(1);
  }

  /** One folder up, with the cursor on the tile of the folder we come from. */
  up(): Promise<void> {
    const opened = this.photos.opened();
    return opened?.parent ? this.open(opened.parent, opened.folder.path) : Promise.resolve();
  }

  rescan(): Promise<void> {
    return this.photos.reopen();
  }

  /** With or without the subfolders from now on, starting with this folder. */
  toggleRecursive(path = this.path()): Promise<void> {
    this.settings.set('library.recursive', !this.recursive());
    if (path !== null && path !== this.path()) return this.open(path);
    this.remember();
    return this.path() === null ? Promise.resolve() : this.show();
  }

  /** Desktop: the folder dialog of the system. `false` = this host has none (folder picker). */
  async pick(): Promise<boolean> {
    if (this.state()?.canPick === false) return false;
    await this.change(() => this.api.pickStartFolder());
    return true;
  }

  /** Desktop: a start folder used before. */
  useRecent(id: string): Promise<void> {
    return this.change(() => this.api.useRecent(id));
  }

  dismissError(): void {
    this.error.set(null);
  }

  private async change(ask: () => Promise<LibraryState | null>): Promise<void> {
    this.error.set(null);
    let next: LibraryState | null;
    try {
      next = await ask();
    } catch (e) {
      this.error.set(toFsError(e));
      return;
    }
    if (!next) return;
    this.state.set(next);
    this.folders.clear();
    this.visits.set([]);
    this.at.set(-1);
    const root = next.roots[0]?.path;
    if (root) await this.open(root);
  }

  private go(by: number): Promise<void> {
    const to = this.at() + by;
    if (to < 0 || to >= this.visits().length) return Promise.resolve();
    this.remember();
    this.at.set(to);
    return this.show();
  }

  private async show(): Promise<void> {
    const visit = this.visits()[this.at()];
    await this.photos.open(visit.path, this.recursive(), { cursor: visit.cursor });
    if (this.path() === visit.path && this.photos.phase() !== 'failed') {
      this.settings.set('library.lastFolder', visit.path);
    }
  }

  private remember(): void {
    const visit = this.visits()[this.at()];
    if (visit) visit.cursor = this.photos.cursor();
  }
}

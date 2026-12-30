import { ChangeDetectionStrategy, Component, computed, inject, linkedSignal } from '@angular/core';
import { FolderRef } from '../../core/library/library.models';
import { LibraryStore } from '../library/library.store';
import { PhotosStore } from '../photos/photos.store';
import { LayoutStore } from './layout.store';
import { PopupMenu } from './popup-menu';
import { SHELL_TEXTS } from './shell-texts';

/** More folders than this: those in the middle move into a menu. */
const MAX_SHOWN = 4;

/** The way from the root to the opened folder; every folder of it opens with a click. */
@Component({
  selector: 'app-breadcrumbs',
  imports: [PopupMenu],
  templateUrl: './breadcrumbs.html',
  styleUrl: './breadcrumbs.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class Breadcrumbs {
  private readonly library = inject(LibraryStore);
  private readonly photos = inject(PhotosStore);
  private readonly layout = inject(LayoutStore);
  protected readonly t = SHELL_TEXTS;

  /** While the next folder is asked for, the way to the last one stays: no empty bar in between. */
  private readonly crumbs = linkedSignal<
    { crumbs: readonly FolderRef[] | undefined; opening: boolean },
    readonly FolderRef[]
  >({
    source: () => ({
      crumbs: this.photos.opened()?.crumbs,
      opening: this.photos.phase() === 'opening',
    }),
    computation: ({ crumbs, opening }, before) => crumbs ?? (opening ? (before?.value ?? []) : []),
  });

  protected readonly current = computed(() => this.crumbs().at(-1));
  /** A narrow window shows the current folder only; the tree and "up" lead to the others. */
  private readonly above = computed(() => (this.layout.narrow() ? [] : this.crumbs().slice(0, -1)));
  private readonly folded = computed(() => this.above().length >= MAX_SHOWN);
  protected readonly first = computed(() =>
    this.folded() ? this.above().slice(0, 1) : this.above(),
  );
  protected readonly last = computed(() => (this.folded() ? this.above().slice(-1) : []));
  protected readonly between = computed(() =>
    this.folded()
      ? this.above()
          .slice(1, -1)
          .map((folder) => ({
            key: folder.path,
            label: folder.name,
            run: () => this.open(folder),
          }))
      : [],
  );

  /** Shows a folder further up, with the cursor on the tile that leads back here. */
  protected open(folder: FolderRef): void {
    const crumbs = this.crumbs();
    const at = crumbs.findIndex((c) => c.path === folder.path);
    void this.library.open(folder.path, crumbs[at + 1]?.path ?? null);
  }
}

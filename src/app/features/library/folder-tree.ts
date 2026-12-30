import {
  afterRenderEffect,
  ChangeDetectionStrategy,
  Component,
  DestroyRef,
  effect,
  ElementRef,
  inject,
  untracked,
} from '@angular/core';
import { ActionService } from '../../core/actions/action.service';
import { describeFsError } from '../../core/errors/fs-error';
import { num } from '../../core/i18n/format';
import { NoticeService } from '../../shared/notices';
import { GRID_TEXTS } from '../grid/grid-texts';
import {
  anchorAt,
  byKeyboard,
  ContextMenuService,
  MenuAnchor,
  pointOf,
} from '../menus/context-menu.service';
import { PhotosStore } from '../photos/photos.store';
import { LayoutStore } from '../shell/layout.store';
import { FolderCache } from './folder-cache';
import { FolderRow, FolderTreeStore } from './folder-tree.store';
import { LIBRARY_TEXTS } from './library-texts';
import { LibraryStore } from './library.store';

/**
 * The folder tree (WAI-ARIA APG "tree view"), from files-and-folders-tauri
 * `imageoverview/folder-tree.ts`: several roots, folders read when they are opened, numbers of
 * photos where they are known (E4). One tab stop; the keys are the actions `tree.*` (A33), which
 * the dispatcher picks while the focus is inside `[role=tree]`. Letters are shortcuts, not a
 * search.
 */
@Component({
  selector: 'app-folder-tree',
  templateUrl: './folder-tree.html',
  styleUrl: './folder-tree.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class FolderTree {
  protected readonly tree = inject(FolderTreeStore);
  protected readonly library = inject(LibraryStore);
  private readonly cache = inject(FolderCache);
  private readonly layout = inject(LayoutStore);
  private readonly notices = inject(NoticeService);
  private readonly menus = inject(ContextMenuService);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  protected readonly t = LIBRARY_TEXTS;
  protected readonly describe = describeFsError;
  protected readonly num = num;

  constructor() {
    const photos = inject(PhotosStore);
    effect(() => {
      const opened = photos.opened();
      if (opened) untracked(() => this.tree.reveal(opened));
    });
    effect(() => {
      this.tree.rows();
      untracked(() => this.tree.loadPending());
    });
    // the cursor moved: the focus goes along if it is in the tree, the row comes into view
    afterRenderEffect(() => {
      if (!this.tree.active()?.path) return;
      const row = this.activeElement();
      const focused = this.host.nativeElement.ownerDocument.activeElement;
      // pressed with the mouse: scrolling now would move it away from under the pointer
      if (!row || row === focused) return;
      if (this.host.nativeElement.contains(focused)) row.focus({ preventScroll: true });
      row.scrollIntoView?.({ block: 'nearest' });
    });
    inject(ActionService).registerAll(
      {
        'tree.up': { run: () => this.tree.move(-1) },
        'tree.down': { run: () => this.tree.move(1) },
        'tree.first': { run: () => this.tree.move(-Infinity) },
        'tree.last': { run: () => this.tree.move(Infinity) },
        'tree.collapse': { run: () => this.tree.collapseOrLeave() },
        'tree.expand': { run: () => this.expand() },
        'tree.open': {
          run: () => {
            const row = this.tree.active();
            if (row) this.show(row);
          },
        },
        'tree.menu': { run: () => this.menuAtCursor() },
      },
      inject(DestroyRef),
    );
  }

  /** Puts the keyboard into the tree. */
  focus(): void {
    this.activeElement()?.focus();
  }

  protected name(row: FolderRow): string {
    return row.count === null ? row.name : `${row.name}, ${GRID_TEXTS.photos(row.count)}`;
  }

  protected show(row: FolderRow): void {
    this.tree.setActive(row.path);
    void this.library.open(row.path);
    if (!this.layout.narrow()) return;
    // the sidebar lies over the photos somebody wants to see
    this.layout.closeOverlay();
    this.layout.focusGrid();
  }

  protected toggle(row: FolderRow, e: Event): void {
    e.stopPropagation();
    this.tree.toggle(row);
  }

  protected retry(row: FolderRow, e: Event): void {
    e.stopPropagation();
    this.tree.retry(row.path);
  }

  /** A click on the arrow focuses the row as well: the cursor follows. */
  protected onFocus(e: Event): void {
    const path = (e.target as HTMLElement).dataset['path'];
    // the row stands in for one that is still being read: that one stays the goal
    if (path === undefined || path === this.tree.active()?.path) return;
    this.tree.setActive(path);
  }

  protected onContextMenu(e: MouseEvent): void {
    if (byKeyboard(e)) return this.menuAtCursor();
    const element = (e.target as Element).closest<HTMLElement>('[data-path]');
    const row = this.tree.folders().find((r) => r.path === element?.dataset['path']);
    if (element && row) this.menuOf(row, element, pointOf(e));
  }

  private menuAtCursor(): void {
    const [row, element] = [this.tree.active(), this.activeElement()];
    if (row && element) this.menuOf(row, element, anchorAt(element), true);
  }

  private menuOf(row: FolderRow, element: HTMLElement, at: MenuAnchor, keyboard = false): void {
    // the cursor follows the focus
    element.focus({ preventScroll: true });
    this.menus.folder(row, at, 'tree', keyboard);
  }

  private expand(): void {
    const row = this.tree.active();
    this.tree.expandOrEnter();
    if (!row || row.leaf || row.open) return;
    // what the eye sees at the arrow: there is nothing in it, or it cannot be read
    void this.cache.load(row.path).then((listing) => {
      const error = this.cache.error(row.path);
      if (listing?.folders.length === 0) this.notices.say(this.t.noSubfolders(row.name));
      else if (!listing && error) this.notices.say(describeFsError(error));
    });
  }

  private activeElement(): HTMLElement | null {
    return this.host.nativeElement.querySelector('[role="treeitem"][tabindex="0"]');
  }
}

import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  effect,
  ElementRef,
  inject,
  signal,
  untracked,
  viewChild,
} from '@angular/core';
import { actionDef } from '../../core/actions/action-catalog';
import { ActionService } from '../../core/actions/action.service';
import { describeFsError } from '../../core/errors/fs-error';
import { SettingsStore } from '../../core/settings/settings.store';
import { NoticeService } from '../../shared/notices';
import { LibraryStore } from '../library/library.store';
import {
  anchorAt,
  byKeyboard,
  ContextMenuService,
  MenuAnchor,
  pointOf,
} from '../menus/context-menu.service';
import { GridItem, isPhoto, keyOfItem, PhotosStore } from '../photos/photos.store';
import { SelectionStore } from '../photos/selection.store';
import { LayoutStore } from '../shell/layout.store';
import { ViewerStore } from '../viewer/viewer.store';
import { GridLayout, GridPlace } from './grid-layout';
import { GRID_TEXTS } from './grid-texts';
import { JustifiedTiles } from './justified-tiles';
import { itemOfTile, tileOfItem } from './tile-renderer';
import { TileSource } from './tile-source';
import { UniformTiles } from './uniform-tiles';

/** Moving on quickly is not announced photo by photo (ms). */
const SAY_MS = 350;

const NAVIGATION: ReadonlySet<string> = new Set(
  ['grid.move', 'grid.ends', 'grid.pages', 'grid.open']
    .flatMap((id) => actionDef(id)?.builtin ?? [])
    .map((key) => (key === 'Space' ? ' ' : key)),
);

/**
 * The photos of the folder in one of two layouts – even tiles (A28) or justified rows (A44) – and
 * what is the same for both: the messages, the keyboard focus, what a screen reader hears.
 */
@Component({
  selector: 'app-photo-grid',
  imports: [JustifiedTiles, UniformTiles],
  providers: [TileSource],
  templateUrl: './photo-grid.html',
  styleUrl: './photo-grid.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: { '(contextmenu)': 'onContextMenu($event)' },
})
export class PhotoGrid {
  protected readonly store = inject(PhotosStore);
  private readonly selection = inject(SelectionStore);
  protected readonly library = inject(LibraryStore);
  private readonly viewer = inject(ViewerStore);
  private readonly settings = inject(SettingsStore);
  private readonly notices = inject(NoticeService);
  private readonly menus = inject(ContextMenuService);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  protected readonly t = GRID_TEXTS;
  protected readonly describe = describeFsError;

  /** The layout on the screen; the setting is a step ahead while the place is handed over. */
  protected readonly justified = signal(untracked(this.settings.values)['grid.justified']);
  protected readonly start = signal<GridPlace | null>(null);
  private readonly layout = viewChild<GridLayout>('layout');
  private readonly tableApi = computed(() => this.layout()?.tableApi());
  private sayTimer: ReturnType<typeof setTimeout> | undefined;

  /** What stands in the middle of an empty grid. */
  protected readonly blank = computed(() => {
    if (this.store.items().length > 0) return null;
    const phase = this.store.phase();
    if (phase === 'failed') return 'failed';
    if (phase === 'opening' || phase === 'scanning') return 'reading';
    if (phase === 'done')
      return this.store.filtered() && this.store.total() > 0 ? 'noHits' : 'empty';
    return this.library.loaded() ? 'welcome' : null;
  });

  constructor() {
    const destroyRef = inject(DestroyRef);
    destroyRef.onDestroy(() => clearTimeout(this.sayTimer));
    const actions = inject(ActionService);
    actions.registerAll(
      {
        'grid.menu': { run: () => this.menuAtCursor() },
        'photos.selectAll': {
          run: () => this.selection.selectAll(this.store.visible().map((p) => p.id)),
          enabled: () => this.store.visible().length > 0,
        },
        'photos.clearSelection': {
          run: () => this.selection.clear(),
          enabled: () => this.selection.hasSelection(),
        },
        'photos.toggleSelect': {
          run: () => {
            const photo = this.store.currentPhoto();
            if (photo) this.selection.toggle(photo.id);
          },
          enabled: () => this.store.currentPhoto() !== null,
        },
        'grid.compareSelected': {
          run: () => actions.run('photos.compareSelected'),
          enabled: () => this.store.visible().length >= 2,
        },
      },
      destroyRef,
    );
    effect(() => {
      const justified = this.settings.values()['grid.justified'];
      untracked(() => {
        if (justified === this.justified()) return;
        this.start.set(this.layout()?.place() ?? null);
        this.justified.set(justified);
      });
    });
    effect(() => {
      const item = this.store.current();
      const index = this.store.photoIndex();
      const of = this.store.visible().length;
      clearTimeout(this.sayTimer);
      if (!item || !untracked(this.store.cursorChosen)) return;
      this.sayTimer = setTimeout(
        () =>
          this.notices.say(
            isPhoto(item) ? this.t.photo(item.name, index + 1, of) : this.t.folder(item.name),
          ),
        SAY_MS,
      );
    });
    // the keys belong to the grid: at the start, on request, back from the large view
    const layout = inject(LayoutStore);
    let answered = 0;
    effect(() => {
      const requests = layout.gridRequests();
      if (!this.tableApi()) return;
      const doc = this.host.nativeElement.ownerDocument;
      // the button that changed the layout keeps the focus
      if (requests !== answered || doc.activeElement === doc.body) setTimeout(() => this.focus());
      answered = requests;
    });
    effect((onCleanup) => {
      if (this.viewer.open()) onCleanup(() => setTimeout(() => this.focus()));
    });
  }

  /** Puts the keyboard into the grid (the table is one tab stop). */
  focus(): void {
    this.tableApi()?.getTableScope().hostElement.focus({ preventScroll: true });
  }

  /** A key of the table that was pressed while nothing had the focus; `true` = it was one. */
  takeKey(e: KeyboardEvent): boolean {
    const host = this.tableApi()?.getTableScope().hostElement;
    if (!host || !NAVIGATION.has(e.key) || host.contains(e.target as Node)) return false;
    host.focus({ preventScroll: true });
    host.dispatchEvent(new KeyboardEvent('keydown', { key: e.key, code: e.code, bubbles: true }));
    return true;
  }

  protected onContextMenu(e: MouseEvent): void {
    if (byKeyboard(e)) this.menuAtCursor();
    else this.menuOf(itemOfTile(e.target), pointOf(e));
  }

  private menuAtCursor(): void {
    const item = this.store.current();
    const grid = this.host.nativeElement;
    // scrolled away: the menu is still about the cursor
    const tile = item ? tileOfItem(grid, keyOfItem(item)) : undefined;
    this.menuOf(item ?? undefined, anchorAt(tile ?? grid, true), true);
  }

  /** As with a click, the photo or folder gets the cursor; beside the tiles nothing does. */
  private menuOf(item: GridItem | undefined, at: MenuAnchor, keyboard = false): void {
    const shown = this.store.opened()?.folder;
    if (!shown) return;
    // the keys go on here afterwards
    this.focus();
    if (item) this.store.setCursor(keyOfItem(item));
    if (isPhoto(item)) this.menus.photo(at, keyboard);
    else this.menus.folder(item ?? shown, at, item ? 'tile' : 'shown', keyboard);
  }

  protected pickFolder(): void {
    void this.library.pick();
  }
}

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
} from '@angular/core';
import { TableSignalComponent } from '@guiexpert/angular-table';
import {
  CoverGridFactory,
  FocusModel,
  FocusModelIf,
  GeCellActivateEvent,
  ShortcutActionIdMapping,
  TableApi,
  TableOptionsIf,
} from '@guiexpert/table';
import { actionDef } from '../../core/actions/action-catalog';
import { describeFsError } from '../../core/errors/fs-error';
import { ImagesApi, thumbSizeFor } from '../../core/photos/images-api';
import { PhotoEntry } from '../../core/photos/photos.models';
import { SettingsStore } from '../../core/settings/settings.store';
import { NoticeService } from '../../shared/notices';
import { FolderCache } from '../library/folder-cache';
import { LibraryStore } from '../library/library.store';
import { GridItem, isPhoto, keyOfItem, PhotosStore } from '../photos/photos.store';
import { LayoutStore } from '../shell/layout.store';
import { ViewerStore } from '../viewer/viewer.store';
import { GRID_TEXTS } from './grid-texts';
import { TileRenderer } from './tile-renderer';
import { TileRetries } from './tile-retries';
import { NAME_HEIGHT, tileRatio } from './tile-size';

/** The table has laid out its tiles anew this long after the last change of its width (ms). */
const REFLOW_MS = 150;

/** Moving on quickly is not announced photo by photo (ms). */
const SAY_MS = 350;

const NAVIGATION: ReadonlySet<string> = new Set(
  ['grid.move', 'grid.ends', 'grid.pages', 'grid.open']
    .flatMap((id) => actionDef(id)?.builtin ?? [])
    .map((key) => (key === 'Space' ? ' ' : key)),
);

/**
 * Only the keys that move and open stay with the table (A29); every other one it knows from
 * spreadsheets (`⌘C`, `⌘A`, `⌘R`, `F2` …) belongs to the app. Without an action the table lets
 * the key pass.
 */
const NOT_THE_TABLES = ['ctrl', 'meta']
  .flatMap((mod) =>
    ['a', 'shift+a', 'c', 'd', 'r', 'x', '-', 'num_add', 'num_subtract', 'alt+up', 'alt+down'].map(
      (key) => `${mod}+${key}`,
    ),
  )
  .concat('f2');
const TABLE_KEYS = {
  ...Object.fromEntries(NOT_THE_TABLES.map((chord) => [chord, undefined])),
  space: 'ACTIVATE_CELL',
} as ShortcutActionIdMapping;

/**
 * The tiles (A28): GuiExpert cover grid that fills the width and moves the cursor by itself. The
 * cursor lives in `PhotosStore` (A30); the focus of the table follows it and reports back.
 */
@Component({
  selector: 'app-photo-grid',
  imports: [TableSignalComponent],
  templateUrl: './photo-grid.html',
  styleUrl: './photo-grid.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(wheel)': 'scrolled()',
    '(pointerdown)': 'scrolled()',
  },
})
export class PhotoGrid {
  protected readonly store = inject(PhotosStore);
  protected readonly library = inject(LibraryStore);
  private readonly viewer = inject(ViewerStore);
  private readonly images = inject(ImagesApi);
  private readonly folders = inject(FolderCache);
  private readonly settings = inject(SettingsStore);
  private readonly notices = inject(NoticeService);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);
  protected readonly t = GRID_TEXTS;
  protected readonly describe = describeFsError;

  protected readonly tableApi = signal<TableApi | undefined>(undefined);
  /** The table is taking new items: a focus it moves meanwhile is nobody's choice. */
  private drawing = false;
  private readonly focusModel = new FocusModel('cell');
  private readonly retries = new TileRetries();
  /** The cursor is kept in view while photos still arrive, until somebody scrolls. */
  private follow = false;
  /** Somebody scrolled away from the cursor: another tile size does not bring it back. */
  private away = false;
  private sayTimer: ReturnType<typeof setTimeout> | undefined;

  private readonly fill = computed(() => {
    const s = this.settings.values();
    return {
      tileWidth: s['grid.tileWidth'],
      aspectRatio: tileRatio(s['grid.fit']),
      extraHeight: s['grid.names'] ? NAME_HEIGHT : 0,
    };
  });
  protected readonly fit = computed(() => this.settings.values()['grid.fit']);

  private readonly renderer = new TileRenderer({
    src: (photo) => this.retries.src(this.thumbUrl(photo)),
    failed: (photo, again) => this.imageFailed(photo, again),
    names: () => untracked(this.fill).extraHeight > 0,
    badges: () => untracked(this.settings.values)['grid.badges'],
    count: (folder) => {
      const n = untracked(() => this.folders.count(folder));
      return n === null ? '' : this.t.photos(n);
    },
  });

  protected readonly model = CoverGridFactory.createCoverGridModel<GridItem>(
    [],
    this.renderer,
    untracked(this.fill).tileWidth,
    100,
  );
  protected readonly options: TableOptionsIf = {
    ...CoverGridFactory.createCoverGridDefaultOptions(100),
    // the place in a folder is the cursor of its visit (`LibraryStore`), not a pixel position
    autoRestoreOptions: undefined,
    coverGridFill: untracked(this.fill),
    focusFrame: 'always',
    getFocusModel: () => this.focusModel,
    shortcutActionIdMapping: TABLE_KEYS,
    overlayOptions: { autoNoRows: false },
    ariaLabel: GRID_TEXTS.region,
  };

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
    destroyRef.onDestroy(() => {
      this.retries.dispose();
      clearTimeout(this.sayTimer);
    });
    // photos → table
    effect(() => {
      const items = this.store.items();
      const api = this.tableApi();
      if (api) untracked(() => this.takeItems(items as GridItem[], api));
    });
    // cursor → focus of the table
    effect(() => {
      const index = this.store.cursorIndex();
      const chosen = this.store.cursorChosen();
      if (this.tableApi()) untracked(() => this.takeCursor(index, chosen));
    });
    // size, names, badges, numbers, other images: draw the tiles again
    effect(() => {
      const fill = this.fill();
      untracked(() => {
        this.tableApi()?.setCoverGridFill(fill);
        this.showCursor();
      });
    });
    // more or fewer tiles in a row move the cursor's tile up or down
    let reflow: ReturnType<typeof setTimeout> | undefined;
    const resized = new ResizeObserver(() => {
      clearTimeout(reflow);
      reflow = setTimeout(() => this.showCursor(), REFLOW_MS);
    });
    resized.observe(this.host.nativeElement);
    destroyRef.onDestroy(() => {
      resized.disconnect();
      clearTimeout(reflow);
    });
    effect(() => {
      const shown = [
        this.settings.values()['grid.badges'],
        this.store.opened()?.scanId,
        ...this.store.folders().map((f) => this.folders.count(f)),
      ];
      if (shown) untracked(() => this.tableApi()?.repaint());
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
    effect(() => {
      const requests = layout.gridRequests();
      if (!this.tableApi()) return;
      const doc = this.host.nativeElement.ownerDocument;
      if (requests > 0 || doc.activeElement === doc.body) setTimeout(() => this.focus());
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

  protected onFocusChanged(model: FocusModelIf): void {
    if (this.drawing) return;
    this.away = false;
    const [row, column] = model.getFocus();
    const item = row < 0 ? undefined : this.model.bodyModel.getValueAt(row, column);
    if (item && keyOfItem(item) !== untracked(this.store.cursor)) {
      this.store.setCursor(keyOfItem(item));
    }
  }

  protected scrolled(): void {
    this.follow = false;
    this.away = true;
  }

  /** Enter, Space or a double click. */
  protected onActivated(e: GeCellActivateEvent): void {
    const item = e.value as GridItem | undefined;
    if (!item) return;
    if (isPhoto(item)) this.viewer.show(item.id);
    else void this.library.open(item.path);
  }

  protected pickFolder(): void {
    void this.library.pick();
  }

  private takeItems(items: GridItem[], api: TableApi): void {
    const body = this.model.bodyModel;
    const other = body.items.length === 0 || items.length === 0;
    body.items = items;
    body.filteredItems = items;
    // the table keeps its focus on the item it was on; where the cursor belongs says the store
    this.drawing = true;
    try {
      api.repaintHard(other ? { py: 0 } : undefined);
    } finally {
      this.drawing = false;
    }
    this.takeCursor(this.store.cursorIndex(), this.store.cursorChosen(), true);
  }

  private takeCursor(index: number, chosen: boolean, moved = false): void {
    const columns = this.model.getColumnCount();
    const [row, column] = index < 0 ? [-1, -1] : [Math.floor(index / columns), index % columns];
    const [oldRow, oldColumn] = this.focusModel.getFocus();
    const changed = row !== oldRow || column !== oldColumn;
    if (changed) {
      if (index < 0) this.focusModel.clear();
      else this.focusModel.setFocus(row, column);
    }
    const api = this.tableApi();
    if (!api || index < 0) return;
    // the table moved it itself: it is in view and drawn already
    if (!changed && !moved) return;
    if (chosen && (!moved || this.follow || changed)) {
      this.follow = this.store.phase() !== 'done';
      if (api.ensureRowIsVisible(row)) return;
    }
    if (changed) api.repaint();
  }

  private showCursor(): void {
    const index = untracked(this.store.cursorIndex);
    if (this.away || index < 0 || !untracked(this.store.cursorChosen)) return;
    this.tableApi()?.ensureRowIsVisible(Math.floor(index / this.model.getColumnCount()));
  }

  private thumbUrl(photo: PhotoEntry): string {
    const px = this.model.bodyModel.coverWidth * (globalThis.devicePixelRatio || 1);
    const scanId = untracked(this.store.opened)?.scanId ?? '';
    return this.images.thumbUrl(scanId, photo, thumbSizeFor(px));
  }

  private imageFailed(photo: PhotoEntry, again: () => void): void {
    const scanId = untracked(this.store.opened)?.scanId;
    if (!this.retries.failed(this.thumbUrl(photo), again) || !scanId) return;
    // an error does not tell its reason: a forgotten scan is the one we can do something about
    this.store.imagesLost(scanId);
  }
}

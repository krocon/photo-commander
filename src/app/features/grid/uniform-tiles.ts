import {
  ChangeDetectionStrategy,
  Component,
  computed,
  DestroyRef,
  effect,
  ElementRef,
  inject,
  input,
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
import { SettingsStore } from '../../core/settings/settings.store';
import { LibraryStore } from '../library/library.store';
import { GridItem, isPhoto, keyOfItem, PhotosStore } from '../photos/photos.store';
import { ViewerStore } from '../viewer/viewer.store';
import { GridLayout, GridPlace } from './grid-layout';
import { GRID_TEXTS } from './grid-texts';
import { TileRenderer } from './tile-renderer';
import { NAME_HEIGHT, tileRatio } from './tile-size';
import { TileSource } from './tile-source';

/** The table has laid out its tiles anew this long after the last change of its width (ms). */
const REFLOW_MS = 150;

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
 * Even tiles (A28): GuiExpert cover grid that fills the width and moves the cursor by itself. The
 * cursor lives in `PhotosStore` (A30); the focus of the table follows it and reports back.
 */
@Component({
  selector: 'app-uniform-tiles',
  imports: [TableSignalComponent],
  template: `
    <guiexpert-table-signal
      class="tiles"
      [class.cover]="fit() === 'cover'"
      [tableModel]="model"
      [tableOptions]="options"
      [(tableApi)]="tableApi"
      (focusChanged)="onFocusChanged($event)"
      (cellActivated)="onActivated($event)"
    />
  `,
  styleUrl: './tiles.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(wheel)': 'scrolled()',
    '(pointerdown)': 'scrolled()',
  },
})
export class UniformTiles implements GridLayout {
  /** Where the other layout was. */
  readonly start = input<GridPlace | null>(null);

  private readonly store = inject(PhotosStore);
  private readonly library = inject(LibraryStore);
  private readonly viewer = inject(ViewerStore);
  private readonly settings = inject(SettingsStore);
  private readonly source = inject(TileSource);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  readonly tableApi = signal<TableApi | undefined>(undefined);
  /** The table is taking new items: a focus it moves meanwhile is nobody's choice. */
  private drawing = false;
  private readonly focusModel = new FocusModel('cell');
  /** The cursor is kept in view while photos still arrive, until somebody scrolls. */
  private follow = false;
  /** Somebody scrolled away from the cursor: another tile size does not bring it back. */
  private away = false;
  /** The place taken over from the other layout, until somebody scrolls. */
  private placed: { place: GridPlace; top: number } | null = null;
  private started = false;

  private readonly fill = computed(() => {
    const s = this.settings.values();
    return {
      tileWidth: s['grid.tileWidth'],
      aspectRatio: tileRatio(s['grid.fit']),
      extraHeight: s['grid.names'] ? NAME_HEIGHT : 0,
    };
  });
  protected readonly fit = computed(() => this.settings.values()['grid.fit']);
  private readonly tagBadges = computed(() => this.settings.values()['grid.tagBadges']);

  private readonly renderer: TileRenderer = new TileRenderer(
    this.source.context(
      (): number => this.model.bodyModel.coverWidth * (globalThis.devicePixelRatio || 1),
    ),
  );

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

  constructor() {
    const destroyRef = inject(DestroyRef);
    // photos → table
    effect(() => {
      const items = this.store.items();
      const api = this.tableApi();
      if (!api) return;
      untracked(() => {
        this.takeItems(items as GridItem[], api);
        this.takePlace(api);
      });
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
      if (this.source.shown()) untracked(() => this.tableApi()?.repaint());
    });
    // live tag overlay updates in place without repainting tiles or recreating <img>
    effect(() => {
      this.store.statesRead();
      this.tagBadges();
      untracked(() => this.renderer.refreshTags());
    });
  }

  place(): GridPlace | null {
    const api = this.tableApi();
    if (!api) return null;
    if (this.placed?.top === api.getTableScope().scrollViewport.scrollTop) return this.placed.place;
    const row = Math.max(0, api.getFirstFullVisibleRowIndex());
    const item = this.model.bodyModel.getValueAt(row, 0);
    if (!item) return null;
    const cursor = Math.floor(this.store.cursorIndex() / this.model.getColumnCount());
    const seen = cursor >= row && cursor <= api.getLastVisibleRowIndex();
    return { key: keyOfItem(item), withCursor: seen && this.store.cursorChosen() };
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

  /** Once: what was at the top of the other layout is at the top again. */
  private takePlace(api: TableApi): void {
    if (this.started) return;
    this.started = true;
    const place = this.start();
    const index = place ? this.store.items().findIndex((i) => keyOfItem(i) === place.key) : -1;
    if (!place || index < 0) return;
    const row = Math.floor(index / this.model.getColumnCount());
    api.repaintHard({ py: row * this.model.bodyModel.coverHeight });
    this.away = !place.withCursor;
    this.showCursor();
    this.placed = { place, top: api.getTableScope().scrollViewport.scrollTop };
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
}

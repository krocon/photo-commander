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
import { GeCellActivateEvent, TableApi, TableOptions, TableOptionsIf } from '@guiexpert/table';
import { PhotoEntry } from '../../core/photos/photos.models';
import { SettingsStore } from '../../core/settings/settings.store';
import { LibraryStore } from '../library/library.store';
import { GridItem, isPhoto, keyOfItem, PhotosStore } from '../photos/photos.store';
import { PortraitQualityStore } from '../photos/portrait-quality.store';
import { SelectionStore } from '../photos/selection.store';
import { ViewerStore } from '../viewer/viewer.store';
import { GridLayout, GridPlace } from './grid-layout';
import { GRID_TEXTS } from './grid-texts';
import { JustifiedPhotoBodyModel, JustifiedPhotoTableModel, ROW_GAP } from './justified-model';
import { JustifiedPhotoRowRenderer } from './justified-renderer';
import { neighbourOf } from './justified-rows';
import { TileContext } from './tile-renderer';
import { NAME_HEIGHT, rowHeightFor } from './tile-size';
import { TileSource } from './tile-source';

/** Shapes learned from thumbnails move the photos together, not one by one (ms). */
export const LEARN_MS = 120;
/** A thumbnail shown a tenth larger than it is looks the same. */
const THUMB_SLACK = 0.9;
/** The table waits this long after a resize: for ever, the width is taken over here. */
const NEVER = 2 ** 31 - 1;

/** What keeps its place on the screen while the rows around it change. */
interface Hold {
  readonly key: string;
  /** From the top of the grid to the top of its row (px); above it: a part of the row's height. */
  readonly px: number;
  readonly cut: number;
  readonly cursor: boolean;
  /** Where the grid was scrolled to: as long as nobody moves it, this one is still held. */
  readonly at: number;
}

/**
 * Justified rows (A44): every photo in its own shape, all of a row equally high. For the table a
 * row of photos is one cell, so cursor, keys and clicks are handled here – with the same results
 * as in the even grid. The cursor lives in `PhotosStore` (A30).
 */
@Component({
  selector: 'app-justified-tiles',
  imports: [TableSignalComponent],
  template: `
    <guiexpert-table-signal
      class="tiles justified"
      [tableModel]="model"
      [tableOptions]="options"
      [(tableApi)]="tableApi"
      (cellActivated)="onActivated($event)"
    />
  `,
  styleUrl: './tiles.css',
  changeDetection: ChangeDetectionStrategy.OnPush,
  host: {
    '(wheel)': 'scrolled()',
    '(pointerdown)': 'scrolled()',
    '(click)': 'onClick($event)',
    '(keydown)': 'onKey($event)',
  },
})
export class JustifiedTiles implements GridLayout {
  /** Where the other layout was. */
  readonly start = input<GridPlace | null>(null);

  private readonly store = inject(PhotosStore);
  private readonly quality = inject(PortraitQualityStore);
  private readonly selection = inject(SelectionStore);
  private readonly library = inject(LibraryStore);
  private readonly viewer = inject(ViewerStore);
  private readonly settings = inject(SettingsStore);
  private readonly source = inject(TileSource);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  readonly tableApi = signal<TableApi | undefined>(undefined);
  private hold: Hold | null = null;
  /** Somebody scrolled away from the cursor: new rows do not bring it back. */
  private away = false;
  private cursor: string | null = null;
  private started = false;
  private learnTimer: ReturnType<typeof setTimeout> | undefined;

  private readonly look = computed(
    () => {
      const s = this.settings.values();
      return {
        targetRowHeight: rowHeightFor(s['grid.tileWidth']),
        extraHeight: s['grid.names'] ? NAME_HEIGHT : 0,
      };
    },
    // the values change with every setting
    {
      equal: (a, b) => a.targetRowHeight === b.targetRowHeight && a.extraHeight === b.extraHeight,
    },
  );
  private readonly tagBadges = computed(() => this.settings.values()['grid.tagBadges']);
  private readonly stackVariants = computed(() => this.settings.values()['grid.stackVariants']);

  private readonly context: TileContext = {
    ...this.source.context((photo) => this.longSide(photo)),
    loaded: (photo, width, height) => {
      if (!Number.isNaN(this.source.ratioOf(photo))) return;
      this.source.see(photo, width, height);
      this.learnTimer ??= setTimeout(() => {
        this.learnTimer = undefined;
        this.takeRatios();
      }, LEARN_MS);
    },
  };
  private readonly renderer = new JustifiedPhotoRowRenderer(this.context);
  private readonly body = new JustifiedPhotoBodyModel<GridItem>(
    this.renderer,
    (item) => (isPhoto(item) ? this.source.ratioOf(item) : NaN),
    untracked(this.look),
  );
  protected readonly model = new JustifiedPhotoTableModel(this.body);
  protected readonly options: TableOptionsIf = {
    ...new TableOptions(),
    horizontalBorderVisible: false,
    verticalBorderVisible: false,
    headerSeparatorBorderVisible: false,
    footerSeparatorBorderVisible: false,
    tableTopBorderVisible: false,
    tableBottomBorderVisible: false,
    hoverRowVisible: false,
    hoverColumnVisible: false,
    columnsResizable: false,
    columnsDraggable: false,
    // the frame of the table would go around the whole row
    focusFrame: 'never',
    getFocusModel: () => undefined,
    shortcutActionsDisabled: true,
    keepCellsOnScroll: true,
    // the width stays the same whether the photos fill the grid or not
    overflowY: 'scroll',
    resizeEventDebounceDelay: NEVER,
    autoRestoreOptions: undefined,
    overlayOptions: { autoNoRows: false },
    ariaLabel: GRID_TEXTS.region,
  };

  constructor() {
    const destroyRef = inject(DestroyRef);
    destroyRef.onDestroy(() => clearTimeout(this.learnTimer));
    // photos → table
    effect(() => {
      const items = this.store.items();
      const api = this.tableApi();
      if (api) untracked(() => this.takeItems(items, api));
    });
    // cursor → frame of its tile
    effect(() => {
      const key = this.store.cursor();
      const chosen = this.store.cursorChosen();
      if (this.tableApi()) untracked(() => this.takeCursor(key, chosen));
    });
    // size and names
    effect(() => {
      const look = this.look();
      untracked(() => this.relayout(() => this.body.setLook(look)));
    });
    // the shapes come with the metadata
    effect(() => {
      this.store.metaRead();
      untracked(() => this.takeRatios());
    });
    effect(() => {
      if (this.source.shown()) untracked(() => this.tableApi()?.repaint());
    });
    // live tag & variant label overlay updates in place without repainting rows or recreating <img>
    effect(() => {
      this.store.statesRead();
      this.tagBadges();
      untracked(() => this.renderer.refreshTags());
    });
    // live selection state updates in place without repainting rows or recreating <img>
    effect(() => {
      this.selection.selectedIds();
      untracked(() => this.renderer.refreshSelection());
    });
    // live stack badge updates in place
    effect(() => {
      this.stackVariants();
      this.store.expandedStacks();
      this.store.visible();
      untracked(() => this.renderer.refreshStacks());
    });
    // live eye-quality badge updates in place
    effect(() => {
      this.quality.reportsRead();
      this.quality.sharpestPhotoId();
      untracked(() => this.renderer.refreshQuality());
    });
    let size = '';
    const fit = () => {
      const { clientWidth, clientHeight } = this.host.nativeElement;
      const now = `${clientWidth} ${clientHeight}`;
      if (now === size) return;
      const first = size === '';
      size = now;
      // the table has taken the first size itself
      if (!first && clientWidth > 0) this.relayout(() => this.takeWidth());
    };
    const resized = new ResizeObserver(fit);
    resized.observe(this.host.nativeElement);
    // The table draws by itself as soon as the window changes, at the old position: the rows have to
    // be right before (capture), so it finds the same tiles in the same places.
    window.addEventListener('resize', fit, { capture: true });
    destroyRef.onDestroy(() => {
      resized.disconnect();
      window.removeEventListener('resize', fit, { capture: true });
    });
  }

  place(): GridPlace | null {
    const hold = this.holdNow(false);
    if (!hold) return null;
    const cursor = this.body.rowOf(this.store.cursorIndex());
    return { key: hold.key, withCursor: this.store.cursorChosen() && this.isSeen(cursor) };
  }

  protected scrolled(): void {
    this.away = true;
  }

  protected onClick(e: MouseEvent): void {
    if (e.target instanceof Element && e.target.closest('.pc-stack')) return;
    const prevPhotoId = untracked(this.store.currentPhoto)?.id ?? null;
    const item = this.body.itemAt(this.renderer.indexAt(e.target));
    if (!item) return;
    if (isPhoto(item)) {
      if (e.shiftKey) {
        this.selection.selectRange(
          this.store.visible().map((p) => p.id),
          item.id,
          prevPhotoId,
        );
      } else if (e.metaKey || e.ctrlKey) {
        this.selection.toggle(item.id);
      } else {
        this.selection.selectOnly(item.id);
      }
    } else if (!e.metaKey && !e.ctrlKey && !e.shiftKey) {
      this.selection.clear();
    }
    this.choose(item);
  }

  /** A double click. */
  protected onActivated(e: GeCellActivateEvent): void {
    const target = e.originalEvent?.target;
    if (target instanceof Element && target.closest('.pc-stack')) return;
    const item = this.body.itemAt(this.renderer.indexAt(target));
    if (item) this.open(item);
  }

  /** The keys that belong to the table in the even grid (A29), plus Shift+Arrow* selection. */
  protected onKey(e: KeyboardEvent): void {
    if (e.defaultPrevented || e.ctrlKey || e.metaKey || e.altKey) return;
    const index = this.store.cursorIndex();
    if (!e.shiftKey && (e.key === 'Enter' || e.key === ' ')) {
      const item = this.store.current();
      if (item && !e.repeat) this.open(item);
    } else {
      const page = (this.tableApi()?.getDisplayedRowCount() ?? 0) - 1;
      const to = neighbourOf(this.body.getLayout(), index, e.key, ROW_GAP, page);
      if (to < 0) return;
      const prevPhotoId = untracked(this.store.currentPhoto)?.id ?? null;
      const target = this.body.itemAt(to)!;
      this.choose(target);
      if (e.shiftKey && isPhoto(target)) {
        this.selection.selectRange(
          this.store.visible().map((p) => p.id),
          target.id,
          prevPhotoId,
        );
      }
    }
    e.preventDefault();
    e.stopPropagation();
  }

  private choose(item: GridItem): void {
    this.away = false;
    const key = keyOfItem(item);
    this.store.setCursor(key);
    // chosen again after it was scrolled out of view: nothing changes, but it has to be seen
    if (key === this.cursor) this.show(this.body.rowOf(this.store.cursorIndex()));
  }

  private open(item: GridItem): void {
    if (isPhoto(item)) this.viewer.show(item.id);
    else void this.library.open(item.path);
  }

  private takeItems(items: readonly GridItem[], api: TableApi): void {
    const first = this.body.getRowCount() === 0;
    if (first || items.length === 0) {
      this.hold = null;
      // one more tab stop would lead to the scroll area of the table
      api.getTableScope().scrollViewport.tabIndex = -1;
      this.body.setItems(items);
      const start = items.length > 0 ? this.takeStart(items) : null;
      api.repaintHard({ py: start ?? 0 });
      if (start !== null) this.remember(items, api);
    } else {
      this.relayout(() => this.body.setItems(items));
    }
    this.renderer.setCurrent(this.store.cursor());
    if (this.store.cursorChosen() && !this.away) {
      this.show(this.body.rowOf(this.store.cursorIndex()));
    }
  }

  /** Once: where the first item of the other layout is here; `null` = there was none. */
  private takeStart(items: readonly GridItem[]): number | null {
    const place = this.started ? null : this.start();
    this.started = true;
    const row = place ? this.body.rowOf(items.findIndex((i) => keyOfItem(i) === place.key)) : -1;
    if (!place || row < 0) return null;
    this.away = !place.withCursor;
    // it is where it was: not a move that has to be shown
    this.cursor = this.store.cursor();
    return this.body.topOf(row);
  }

  /** The item of the other layout is held: switching back leads to where it began. */
  private remember(items: readonly GridItem[], api: TableApi): void {
    const place = this.start()!;
    const row = this.body.rowOf(items.findIndex((i) => keyOfItem(i) === place.key));
    const at = viewOf(api).contentScrollTop;
    const px = Math.max(0, this.body.topOf(row) - at);
    this.hold = { key: place.key, px, cut: 0, cursor: false, at };
  }

  private takeCursor(key: string | null, chosen: boolean): void {
    this.renderer.setCurrent(key);
    if (key === this.cursor) return;
    this.cursor = key;
    this.hold = null;
    if (!chosen) return;
    this.away = false;
    this.show(this.body.rowOf(this.store.cursorIndex()));
  }

  private takeRatios(): void {
    // the check packs the rows itself: find out what is held before
    const hold = this.holdNow();
    if (this.body.refreshRatios()) this.draw(hold);
  }

  private takeWidth(): void {
    const api = this.tableApi();
    if (!api) return;
    // the scroll area gets its new size when the table draws: only its scroll bar counts here
    const { hostElement, scrollViewport } = api.getTableScope();
    const bar = Math.max(0, scrollViewport.offsetWidth - scrollViewport.clientWidth);
    const width = hostElement.clientWidth - bar;
    if (width > 0) this.body.setAvailableWidth(width);
  }

  /** Other rows for the same photos, drawn once; what is held stays where it is. */
  private relayout(change: () => void): void {
    const hold = this.holdNow();
    change();
    this.draw(hold);
  }

  private draw(hold: Hold | null): void {
    const api = this.tableApi();
    if (!api) return;
    const row = hold ? this.body.rowOf(this.indexOf(hold.key)) : -1;
    if (!hold || row < 0) {
      this.hold = null;
      api.repaintHard();
      return;
    }
    const top = this.body.topOf(row);
    const height = this.body.getRowHeight(row);
    let py = top - hold.px + hold.cut * height;
    // the cursor is seen as a whole
    if (hold.cursor) py = Math.min(Math.max(py, top + height - viewOf(api).height), top);
    api.repaintHard({ py: Math.max(0, py) });
    this.hold = { ...hold, at: viewOf(api).contentScrollTop };
  }

  /** The cursor if it is in view, else the first photo in view; at the top nothing is held. */
  private holdNow(orCursor = true): Hold | null {
    const api = this.tableApi();
    if (!api || this.body.getRowCount() === 0) return null;
    const at = viewOf(api).contentScrollTop;
    // the browser rounds the scroll position
    if (this.hold && Math.abs(this.hold.at - at) < 1 && (orCursor || !this.hold.cursor))
      return this.hold;
    const cursor = this.store.cursor();
    const cursorRow = cursor ? this.body.rowOf(this.indexOf(cursor)) : -1;
    if (orCursor && cursor && this.store.cursorChosen() && !this.away && this.isSeen(cursorRow)) {
      return { key: cursor, ...this.offsetOf(cursorRow, at), cursor: true, at };
    }
    if (orCursor && at === 0) return null;
    // for the other layout: the first row that is seen as a whole
    const row = orCursor ? api.getFirstVisibleRowIndex() : api.getFirstFullVisibleRowIndex();
    const item = this.body.getFirstPhotoOfRow(Math.max(0, row));
    return item ? { key: keyOfItem(item), ...this.offsetOf(row, at), cursor: false, at } : null;
  }

  private offsetOf(row: number, at: number): Pick<Hold, 'px' | 'cut'> {
    const px = this.body.topOf(row) - at;
    return px >= 0 ? { px, cut: 0 } : { px: 0, cut: -px / this.body.getRowHeight(row) };
  }

  /** Among the packed items: those of the store may be newer already. */
  private indexOf(key: string): number {
    const likely = this.store.cursorIndex();
    const item = this.body.itemAt(likely);
    return item && keyOfItem(item) === key
      ? likely
      : this.body.findIndex((i) => keyOfItem(i) === key);
  }

  private isSeen(row: number): boolean {
    const api = this.tableApi();
    if (!api || row < 0) return false;
    const { contentScrollTop, height } = viewOf(api);
    const top = this.body.topOf(row) - contentScrollTop;
    return top + this.body.getRowHeight(row) > 0 && top < height;
  }

  /** Scrolls no further than needed; the rows that stay in view are not drawn again. */
  private show(row: number): void {
    const api = this.tableApi();
    if (!api || row < 0) return;
    const { contentScrollTop, height } = viewOf(api);
    const top = this.body.topOf(row);
    const bottom = top + this.body.getRowHeight(row);
    if (top < contentScrollTop) api.scrollToPixel(0, top);
    else if (bottom > contentScrollTop + height + 1) {
      api.scrollToPixel(0, Math.min(top, bottom - height));
    }
  }

  /**
   * By the wanted height, not the real one, and no less than a usual photo needs: the address of
   * the image outlasts another layout and the moment its shape is known.
   */
  private longSide(photo: PhotoEntry): number {
    const ratio = Math.max(1.5, this.source.ratioOf(photo) || 0);
    const long = untracked(this.look).targetRowHeight * ratio;
    return long * (globalThis.devicePixelRatio || 1) * THUMB_SLACK;
  }
}

/** The table squeezes very long lists into the scroll bar: `scrollTop` is not where the rows are. */
function viewOf(api: TableApi): { contentScrollTop: number; height: number } {
  return api.getTableScope().getBodyViewport();
}

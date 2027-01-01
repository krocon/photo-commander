import { AreaIdent, AreaModelIf, CellRendererIf, RendererCleanupFnType } from '@guiexpert/table';
import { GridItem, isPhoto, keyOfItem } from '../photos/photos.store';
import { JustifiedRow } from './justified-rows';
import { DrawnTile, TileContext, TileRenderer } from './tile-renderer';

interface LiveTile extends DrawnTile {
  readonly item: GridItem;
  /** What it consists of: a name line or a mark more needs another tile. */
  readonly look: string;
  /** The row that shows it now, `null` = no row at the moment. */
  row: object | null;
}

/**
 * One row of photos (A44), made of the same tiles as the even grid. The table builds its rows anew
 * whenever their heights change (zoom, resize, new photos). The tiles move along into the new
 * rows, so no image is loaded or decoded a second time.
 */
export class JustifiedPhotoRowRenderer implements CellRendererIf {
  private readonly tiles = new Map<string, LiveTile>();
  private readonly draw: TileRenderer;
  private current: string | null = null;
  private sweeping = false;

  constructor(private readonly ctx: TileContext) {
    this.draw = new TileRenderer(ctx);
  }

  render(
    cell: HTMLDivElement,
    _row: number,
    _column: number,
    _area: AreaIdent,
    _model: AreaModelIf,
    value: unknown,
  ): RendererCleanupFnType | undefined {
    const row = value as JustifiedRow<GridItem> | undefined;
    if (!row) return undefined;
    const doc = cell.ownerDocument;
    const line = doc.createElement('div');
    line.className = 'pc-row';
    const drawn = row.items.map(({ item, index, width }) => {
      const tile = this.take(doc, item);
      tile.row = line;
      tile.el.style.width = `${width}px`;
      tile.el.dataset['itemIndex'] = String(index);
      return tile;
    });
    line.append(...drawn.map((tile) => tile.el));
    cell.append(line);
    return () => {
      for (const tile of drawn) if (tile.row === line) tile.row = null;
      this.sweepSoon();
    };
  }

  /** Updates tag & variant label overlays on all mounted tiles in place without recreating rows or images. */
  refreshTags(): void {
    this.draw.refreshTags();
  }

  /** Updates selection state on all mounted tiles in place without recreating rows or images. */
  refreshSelection(): void {
    this.draw.refreshSelection();
  }

  /** Updates stack badges on all mounted tiles in place without recreating rows or images. */
  refreshStacks(): void {
    this.draw.refreshStacks();
  }

  /** Updates eye-quality badges on all mounted tiles in place without recreating rows or images. */
  refreshQuality(): void {
    this.draw.refreshQuality();
  }

  /** Marks the item with the cursor – without drawing a row again. */
  setCurrent(key: string | null): void {
    if (key === this.current) return;
    this.mark(this.current, false);
    this.current = key;
    this.mark(key, true);
  }

  /** Index of the item whose tile holds this element, `-1` = beside the tiles. */
  indexAt(target: EventTarget | null | undefined): number {
    const tile =
      target instanceof Element ? target.closest<HTMLElement>('[data-item-index]') : null;
    return tile ? Number(tile.dataset['itemIndex']) : -1;
  }

  private mark(key: string | null, on: boolean): void {
    if (key !== null) this.tiles.get(key)?.el.classList.toggle('pc-current', on);
  }

  private take(doc: Document, item: GridItem): LiveTile {
    const key = keyOfItem(item);
    const look = this.lookOf(item);
    const known = this.tiles.get(key);
    if (known && known.item === item && known.look === look) {
      known.refresh?.();
      return known;
    }
    known?.cleanup?.();
    const tile: LiveTile = { ...this.draw.tile(doc, item), item, look, row: null };
    tile.el.classList.toggle('pc-current', key === this.current);
    // folders have none: their key is a path
    if (isPhoto(item)) tile.el.dataset['photoId'] = item.id;
    this.tiles.set(key, tile);
    return tile;
  }

  private lookOf(item: GridItem): string {
    return isPhoto(item) ? `${this.ctx.names()} ${this.ctx.badges()}` : this.ctx.count(item);
  }

  /** The table drops the old rows before it draws the new ones: what no row took is gone. */
  private sweepSoon(): void {
    if (this.sweeping) return;
    this.sweeping = true;
    queueMicrotask(() => {
      this.sweeping = false;
      for (const [key, tile] of this.tiles) {
        if (tile.row) continue;
        this.tiles.delete(key);
        tile.cleanup?.();
      }
    });
  }
}

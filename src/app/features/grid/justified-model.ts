import {
  AreaModel,
  AreaModelHidden,
  CellRendererIf,
  ColumnDef,
  DefaultRowHeights,
  Size,
  TableModel,
} from '@guiexpert/table';
import { JustifiedLayout, JustifiedRow, packPhotoRows } from './justified-rows';

/** Between two photos, and between the photos and the edge of the grid (px). */
export const ROW_GAP = 8;

export interface RowLook {
  readonly targetRowHeight: number;
  /** The line with the file name below the photo. */
  readonly extraHeight: number;
}

/**
 * The body of the justified grid (A44): one table row is one row of photos. Filter and order are
 * the business of `PhotosStore`, the model gets the finished list.
 */
export class JustifiedPhotoBodyModel<T> extends AreaModel {
  private items: readonly T[] = [];
  private ratios = new Float64Array(0);
  private layout: JustifiedLayout<T> = { rows: [], itemToRowIndex: new Int32Array(0) };
  /** Where each row begins; the last value is the height of all rows. */
  private tops = new Float64Array(1);
  private width = 0;

  constructor(
    private readonly renderer: CellRendererIf,
    private readonly ratioOf: (item: T) => number,
    private look: RowLook,
  ) {
    super();
    this.areaIdent = 'body';
  }

  setItems(items: readonly T[]): void {
    this.items = items;
    this.ratios = this.readRatios();
    this.pack();
  }

  setLook(look: RowLook): void {
    this.look = look;
    this.pack();
  }

  /** @param width of the table without the scroll bar */
  setAvailableWidth(width: number): void {
    if (width === this.width) return;
    this.width = width;
    this.pack();
  }

  /** More is known about the shapes of the photos; `false` = nothing that moves one. */
  refreshRatios(): boolean {
    const ratios = this.readRatios();
    // a thumbnail is rounded to whole pixels
    if (ratios.every((r, i) => Math.abs(r / this.ratios[i] - 1) < 0.01 || same(r, this.ratios[i])))
      return false;
    this.ratios = ratios;
    this.pack();
    return true;
  }

  itemAt(index: number): T | undefined {
    return this.items[index];
  }

  findIndex(test: (item: T) => boolean): number {
    return this.items.findIndex(test);
  }

  getLayout(): JustifiedLayout<T> {
    return this.layout;
  }

  /** `-1` = there is no such item, or no row yet. */
  rowOf(index: number): number {
    return index >= 0 && index < this.items.length && this.layout.rows.length > 0
      ? this.layout.itemToRowIndex[index]
      : -1;
  }

  topOf(row: number): number {
    return this.tops[row] ?? 0;
  }

  getFirstPhotoOfRow(row: number): T | undefined {
    return this.layout.rows[row]?.items[0].item;
  }

  override getRowCount(): number {
    return this.layout.rows.length;
  }

  override getRowHeight(row: number): number {
    const height = this.layout.rows[row]?.height;
    return height === undefined ? 0 : height + this.look.extraHeight + ROW_GAP;
  }

  override getYPosByRowIndex(row: number): number {
    return this.topOf(row);
  }

  /** The rows differ in height: the table adds them up. */
  override getConstantRowHeight(): number | undefined {
    return undefined;
  }

  override getValueAt(row: number): JustifiedRow<T> | undefined {
    return this.layout.rows[row];
  }

  override getRowByIndex(row: number): JustifiedRow<T> | undefined {
    return this.layout.rows[row];
  }

  override getCellRenderer(): CellRendererIf {
    return this.renderer;
  }

  /** The cursor is on a photo, not on its row. */
  override isSelectable(): boolean {
    return false;
  }

  private readRatios(): Float64Array<ArrayBuffer> {
    return Float64Array.from(this.items, (item) => this.ratioOf(item));
  }

  private pack(): void {
    let i = 0;
    this.layout = packPhotoRows(this.items, this.width - 2 * ROW_GAP, {
      // asked once for each item, in order
      ratioOf: () => this.ratios[i++],
      targetRowHeight: this.look.targetRowHeight,
      gap: ROW_GAP,
    });
    const tops = new Float64Array(this.layout.rows.length + 1);
    this.layout.rows.forEach((_, row) => (tops[row + 1] = tops[row] + this.getRowHeight(row)));
    this.tops = tops;
  }
}

function same(a: number, b: number): boolean {
  return a === b || (Number.isNaN(a) && Number.isNaN(b));
}

/** One column as wide as the table, without header and footer. */
export class JustifiedPhotoTableModel<T> extends TableModel {
  constructor(readonly body: JustifiedPhotoBodyModel<T>) {
    const column = new ColumnDef('photos', '', new Size(1, 'weight'));
    column.resizable = false;
    column.movable = false;
    super(
      new AreaModelHidden('header'),
      body,
      new AreaModelHidden('footer'),
      0,
      0,
      false,
      new DefaultRowHeights(0, 0, 0),
      [column],
      [],
      -1,
      1,
    );
  }

  /** The table asks for the height of the rows before it initialises the body: pack them first. */
  override setParentWidth(width: number): void {
    this.body.setAvailableWidth(width);
    super.setParentWidth(width);
  }

  override recalcSize(clientWidth: number): void {
    if (clientWidth > 0) this.body.setAvailableWidth(clientWidth);
    super.recalcSize(clientWidth);
  }
}

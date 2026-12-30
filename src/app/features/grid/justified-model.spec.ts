import { CellRendererIf } from '@guiexpert/table';
import { JustifiedPhotoBodyModel, JustifiedPhotoTableModel, ROW_GAP } from './justified-model';

const renderer: CellRendererIf = { render: () => undefined };

function setup(count = 40) {
  const ratios = new Map<number, number>();
  const body = new JustifiedPhotoBodyModel<number>(renderer, (n) => ratios.get(n) ?? 1.5, {
    targetRowHeight: 150,
    extraHeight: 0,
  });
  body.setItems(Array.from({ length: count }, (_, i) => i));
  return { ratios, body, table: new JustifiedPhotoTableModel(body) };
}

describe('justified table model', () => {
  it('is one column without header and footer, a row of the table is a row of photos', () => {
    const { body, table } = setup();
    table.setParentWidth(1000);
    table.init();
    expect(table.getColumnCount()).toBe(1);
    expect(table.getColumnWidth(0)).toBe(1000);
    expect(table.getAreaModel('header').getRowCount()).toBe(0);
    expect(table.getAreaModel('footer').getRowCount()).toBe(0);
    expect(table.getAreaModel('body').getRowCount()).toBe(body.getLayout().rows.length);
    expect(body.getValueAt(1)).toBe(body.getLayout().rows[1]);
    expect(body.getMaxColspan()).toBe(0);
    expect(body.getMaxRowspan()).toBe(0);
    expect(body.isSelectable()).toBe(false);
  });

  it('has the rows for a new width before the table asks for their heights', () => {
    const { body, table } = setup();
    expect(body.getRowCount()).toBe(0);
    table.setParentWidth(1000);
    const wide = body.getRowCount();
    expect(wide).toBeGreaterThan(0);
    table.recalcSize(400);
    expect(body.getRowCount()).toBeGreaterThan(wide);
    // hidden: the rows of the last width stay
    table.recalcSize(0);
    expect(body.getRowCount()).toBeGreaterThan(wide);
  });

  it('packs once per width', () => {
    const { body, table } = setup();
    table.setParentWidth(1000);
    const layout = body.getLayout();
    table.setParentWidth(1000);
    table.recalcSize(1000);
    expect(body.getLayout()).toBe(layout);
  });

  it('knows the height of every row and where it begins', () => {
    const { body } = setup();
    body.setLook({ targetRowHeight: 150, extraHeight: 24 });
    body.setAvailableWidth(1000);
    expect(body.getConstantRowHeight()).toBeUndefined();
    let top = 0;
    body.getLayout().rows.forEach((row, i) => {
      expect(body.getRowHeight(i)).toBe(row.height + 24 + ROW_GAP);
      expect(body.getYPosByRowIndex(i)).toBe(top);
      top += body.getRowHeight(i);
    });
    expect(body.getYPosByRowIndex(body.getRowCount())).toBe(top);
  });

  it('finds the row of an item', () => {
    const { body } = setup(5);
    expect(body.rowOf(0)).toBe(-1);
    body.setAvailableWidth(500);
    expect(body.rowOf(0)).toBe(0);
    expect(body.rowOf(4)).toBe(body.getRowCount() - 1);
    expect(body.rowOf(5)).toBe(-1);
    expect(body.rowOf(-1)).toBe(-1);
  });

  it('packs again when a photo turns out to have another shape, not for a rounding', () => {
    const { body, ratios } = setup();
    body.setAvailableWidth(1000);
    const layout = body.getLayout();
    ratios.set(3, 1.503);
    expect(body.refreshRatios()).toBe(false);
    expect(body.getLayout()).toBe(layout);
    ratios.set(3, 2 / 3);
    expect(body.refreshRatios()).toBe(true);
    expect(body.getLayout()).not.toBe(layout);
  });

  it('is not disturbed by photos whose shape stays unknown', () => {
    const { body, ratios } = setup();
    ratios.set(3, NaN);
    expect(body.refreshRatios()).toBe(true);
    expect(body.refreshRatios()).toBe(false);
    ratios.set(3, 0.5);
    expect(body.refreshRatios()).toBe(true);
  });
});

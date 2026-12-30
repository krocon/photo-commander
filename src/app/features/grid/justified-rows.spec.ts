import { FALLBACK_RATIO, JustifiedLayout, neighbourOf, packPhotoRows } from './justified-rows';

const PORTRAIT = 2 / 3;
const LANDSCAPE = 3 / 2;
const WIDE = 16 / 9;
const SQUARE = 1;
const PANORAMA = 4;
const MIX = [LANDSCAPE, PORTRAIT, WIDE, SQUARE, PORTRAIT, LANDSCAPE, PANORAMA, SQUARE, WIDE];

const GAP = 8;
const pack = (ratios: readonly number[], width = 1000, targetRowHeight = 150) =>
  packPhotoRows(ratios, width, { ratioOf: (r) => r, targetRowHeight, gap: GAP });
const many = (n: number) => Array.from({ length: n }, (_, i) => MIX[(i * 7) % MIX.length]);
const widthOf = (row: JustifiedLayout<number>['rows'][number]) =>
  row.items.reduce((sum, i) => sum + i.width, 0) + GAP * (row.items.length - 1);

describe('packPhotoRows', () => {
  it('puts every photo into exactly one row, in order, and finds it there', () => {
    const { rows, itemToRowIndex } = pack(many(200));
    expect(rows.flatMap((r) => r.items.map((i) => i.index))).toEqual([...Array(200).keys()]);
    rows.forEach((row, at) => {
      for (const { index } of row.items) expect(itemToRowIndex[index]).toBe(at);
    });
  });

  it('fills every row but the last to the pixel', () => {
    for (const width of [320, 777, 1000, 2543]) {
      const { rows } = pack(many(200), width);
      for (const row of rows.slice(0, -1)) expect(widthOf(row)).toBe(width);
      expect(widthOf(rows.at(-1)!)).toBeLessThanOrEqual(width);
    }
  });

  it('gives every photo the width of its shape at the full height of the row', () => {
    const { rows } = pack(many(200));
    for (const row of rows) {
      for (const { item, width } of row.items) {
        // whole pixels: the height is rounded, and the rest of the width goes to the first photos
        expect(Math.abs(width - item * row.height)).toBeLessThanOrEqual(1 + item / 2);
      }
    }
  });

  it('keeps the rows close to the wanted height', () => {
    const { rows } = pack(many(200));
    for (const row of rows) {
      expect(row.height).toBeGreaterThan(150 * 0.7);
      expect(row.height).toBeLessThan(150 / 0.7);
    }
  });

  it('does not stretch the last row', () => {
    const { rows } = pack([...Array(5).fill(LANDSCAPE), PORTRAIT]);
    const last = rows.at(-1)!;
    expect(last.height).toBe(150);
    expect(last.items.at(-1)!.width).toBe(100);
    expect(widthOf(last)).toBeLessThan(1000);
  });

  it('leaves a wide photo to the next row rather than making this one flat', () => {
    const { rows } = pack([LANDSCAPE, LANDSCAPE, LANDSCAPE, LANDSCAPE, PANORAMA, LANDSCAPE]);
    expect(rows[0].items).toHaveLength(4);
    expect(rows[1].items[0].item).toBe(PANORAMA);
  });

  it('copes with no photo, with one, and with no width', () => {
    expect(pack([]).rows).toEqual([]);
    const one = pack([PORTRAIT]);
    expect(one.rows).toEqual([{ height: 150, items: [{ item: PORTRAIT, index: 0, width: 100 }] }]);
    for (const width of [0, -5, NaN]) {
      const none = pack(MIX, width);
      expect(none.rows).toEqual([]);
      expect(none.itemToRowIndex).toHaveLength(MIX.length);
    }
  });

  it('puts at least one photo into a row, never wider than the room there is', () => {
    for (const width of [1, 40, 90]) {
      const { rows } = pack(MIX, width);
      expect(rows.flatMap((r) => r.items)).toHaveLength(MIX.length);
      for (const row of rows) {
        expect(widthOf(row)).toBeLessThanOrEqual(width);
        expect(row.height).toBeGreaterThanOrEqual(1);
        for (const item of row.items) expect(item.width).toBeGreaterThanOrEqual(1);
      }
    }
  });

  it('takes a usual shape for a photo whose size nobody knows', () => {
    for (const unknown of [NaN, 0, -1, Infinity]) {
      expect(pack([unknown]).rows[0].items[0].width).toBe(Math.floor(150 * FALLBACK_RATIO));
    }
  });

  it('keeps a strip of a few pixels visible', () => {
    const [thin] = pack([0.01]).rows[0].items;
    expect(thin.width).toBeGreaterThan(30);
    expect(pack([100]).rows[0].height).toBeGreaterThan(100);
  });
});

describe('neighbourOf', () => {
  // middles: 80, 249 | 34, 166, 298 | 50, 158
  const layout = pack([LANDSCAPE, LANDSCAPE, PORTRAIT, WIDE, PORTRAIT, SQUARE, SQUARE], 330, 100);
  const go = (index: number, key: string, page = 1) => neighbourOf(layout, index, key, GAP, page);

  it('walks through the photos, over the ends of the rows', () => {
    expect(layout.rows.map((r) => r.items.map((i) => i.index))).toEqual([
      [0, 1],
      [2, 3, 4],
      [5, 6],
    ]);
    expect(go(1, 'ArrowRight')).toBe(2);
    expect(go(2, 'ArrowLeft')).toBe(1);
    expect(go(0, 'ArrowLeft')).toBe(0);
    expect(go(6, 'ArrowRight')).toBe(6);
  });

  it('goes up and down to the photo whose middle is nearest', () => {
    expect(go(0, 'ArrowDown')).toBe(2);
    expect(go(1, 'ArrowDown')).toBe(4);
    expect(go(2, 'ArrowUp')).toBe(0);
    expect(go(4, 'ArrowUp')).toBe(1);
    // the last row is short
    expect(go(4, 'ArrowDown')).toBe(6);
  });

  it('stays in the first and the last row', () => {
    expect(go(1, 'ArrowUp')).toBe(1);
    expect(go(5, 'ArrowDown')).toBe(5);
  });

  it('knows the ends and moves by pages', () => {
    expect(go(3, 'Home')).toBe(0);
    expect(go(3, 'End')).toBe(6);
    expect(go(0, 'PageDown', 2)).toBe(5);
    expect(go(6, 'PageUp', 9)).toBeLessThan(2);
    expect(go(3, 'PageDown', 9)).toBeGreaterThan(4);
  });

  it('has nothing to say about other keys or an empty grid', () => {
    expect(go(3, 'x')).toBe(-1);
    expect(neighbourOf(pack([]), 0, 'ArrowDown', GAP, 1)).toBe(-1);
  });
});

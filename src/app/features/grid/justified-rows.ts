/**
 * The rows of the justified grid (A44): photos side by side, each in its own shape, all as high as
 * the row, the row as wide as the grid. Only numbers – no DOM and no table.
 */

/** Of a photo whose size is not known (yet), and of a folder. */
export const FALLBACK_RATIO = 4 / 3;
/** A strip of a few pixels is still something to see and to click; its ends are cut off. */
const MIN_RATIO = 0.3;
const MAX_RATIO = 6;

export interface JustifiedItem<T> {
  readonly item: T;
  /** Its place in the list that was packed. */
  readonly index: number;
  readonly width: number;
}

export interface JustifiedRow<T> {
  readonly height: number;
  readonly items: readonly JustifiedItem<T>[];
}

export interface JustifiedLayout<T> {
  readonly rows: readonly JustifiedRow<T>[];
  /** Index of an item → index of its row. */
  readonly itemToRowIndex: Int32Array;
}

export interface PackOptions<T> {
  /** Width by height, upright. */
  ratioOf(item: T): number;
  /** The rows come as close to it as the photos allow. */
  readonly targetRowHeight: number;
  /** Between two photos of a row. */
  readonly gap: number;
}

export function packPhotoRows<T>(
  items: readonly T[],
  containerWidth: number,
  { ratioOf, targetRowHeight, gap }: PackOptions<T>,
): JustifiedLayout<T> {
  const rows: JustifiedRow<T>[] = [];
  const itemToRowIndex = new Int32Array(items.length);
  const full = Math.floor(containerWidth);
  if (!(full > 0) || !(targetRowHeight > 0)) return { rows, itemToRowIndex };

  let first = 0;
  let ratios: number[] = [];
  let sum = 0;
  /** What the photos of a row share: its width without the gaps. */
  const room = (count: number) => Math.max(count, full - gap * (count - 1));

  const close = (height: number, widths: readonly number[]) => {
    const row: JustifiedItem<T>[] = [];
    for (const width of widths) {
      const index = first + row.length;
      itemToRowIndex[index] = rows.length;
      row.push({ item: items[index], index, width });
    }
    rows.push({ height, items: row });
    first += row.length;
    ratios = [];
    sum = 0;
  };
  const closeFull = () => {
    const width = room(ratios.length);
    close(Math.max(1, Math.round(width / sum)), share(width, ratios, sum));
  };

  for (const item of items) {
    const ratio = shapeOf(ratioOf(item));
    const before = ratios.length;
    if (before > 0 && !fits(ratio)) {
      // the row is full with this photo or without it: whichever is nearer to the wanted height
      const flat = targetRowHeight / (room(before + 1) / (sum + ratio));
      const high = room(before) / sum / targetRowHeight;
      if (high < flat) closeFull();
    }
    const last = !fits(ratio);
    ratios.push(ratio);
    sum += ratio;
    if (last) closeFull();
  }
  // nothing follows to fill the last row: the photos keep the wanted height
  if (ratios.length > 0) {
    close(
      Math.round(targetRowHeight),
      ratios.map((r) => Math.max(1, Math.floor(r * targetRowHeight))),
    );
  }
  return { rows, itemToRowIndex };

  /** There is room left in the row after a photo of this shape. */
  function fits(ratio: number): boolean {
    return (sum + ratio) * targetRowHeight + gap * ratios.length < full;
  }
}

/** Whole pixels that add up to `width`; the first ones get what is left over. */
function share(width: number, ratios: readonly number[], sum: number): number[] {
  const widths = ratios.map((r) => Math.max(1, Math.floor((r / sum) * width)));
  let rest = width - widths.reduce((a, b) => a + b, 0);
  for (let i = 0; rest > 0; i = (i + 1) % widths.length, rest--) widths[i]++;
  for (let i = 0; rest < 0; i = (i + 1) % widths.length) {
    if (widths[i] > 1) {
      widths[i]--;
      rest++;
    }
  }
  return widths;
}

function shapeOf(ratio: number): number {
  if (!(ratio > 0) || !Number.isFinite(ratio)) return FALLBACK_RATIO;
  return Math.min(MAX_RATIO, Math.max(MIN_RATIO, ratio));
}

/**
 * Where a key leads from the item at `index`: the order of the photos to the left and right, the
 * nearest middle up and down, `pageRows` rows at a time. `-1` = not such a key, or no photo.
 */
export function neighbourOf<T>(
  layout: JustifiedLayout<T>,
  index: number,
  key: string,
  gap: number,
  pageRows: number,
): number {
  const count = layout.itemToRowIndex.length;
  if (layout.rows.length === 0) return -1;
  const at = Math.min(Math.max(index, 0), count - 1);
  switch (key) {
    case 'ArrowLeft':
      return Math.max(0, at - 1);
    case 'ArrowRight':
      return Math.min(count - 1, at + 1);
    case 'Home':
      return 0;
    case 'End':
      return count - 1;
    case 'ArrowUp':
      return nearest(layout, at, -1, gap);
    case 'ArrowDown':
      return nearest(layout, at, 1, gap);
    case 'PageUp':
      return nearest(layout, at, -Math.max(1, pageRows), gap);
    case 'PageDown':
      return nearest(layout, at, Math.max(1, pageRows), gap);
    default:
      return -1;
  }
}

function nearest<T>(layout: JustifiedLayout<T>, index: number, by: number, gap: number): number {
  const from = layout.itemToRowIndex[index];
  const to = Math.min(Math.max(from + by, 0), layout.rows.length - 1);
  if (to === from) return index;
  const middle = middles(layout.rows[from], gap)[index - layout.rows[from].items[0].index];
  const row = layout.rows[to];
  let best = 0;
  middles(row, gap).forEach((m, i, all) => {
    if (Math.abs(m - middle) < Math.abs(all[best] - middle)) best = i;
  });
  return row.items[best].index;
}

function middles<T>(row: JustifiedRow<T>, gap: number): number[] {
  let x = 0;
  return row.items.map(({ width }) => {
    const middle = x + width / 2;
    x += width + gap;
    return middle;
  });
}

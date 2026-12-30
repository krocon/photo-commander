/** Distance from one photo of the filmstrip to the next (px). */
export const PITCH = 88;
/** Photos drawn beyond both ends, so that moving on finds them loaded. */
const MARGIN = 3;

/**
 * Which of `count` photos a strip of `width` px draws when `centre` (a fraction while somebody
 * scrolls) is in its middle: `[from, to)`. The strip has no scroll bar: a quarter of a million
 * photos would be wider than a browser can lay out.
 */
export function filmstripWindow(centre: number, count: number, width: number): [number, number] {
  const half = Math.ceil(width / 2 / PITCH) + MARGIN;
  const middle = Math.round(centre);
  const from = Math.min(count, Math.max(0, middle - half));
  return [from, Math.max(from, Math.min(count, middle + half + 1))];
}

/** The left edge of photo `at` in the strip (px); `cell` is its width. */
export function filmstripLeft(at: number, centre: number, width: number, cell: number): number {
  return Math.round((at - centre) * PITCH + (width - cell) / 2);
}

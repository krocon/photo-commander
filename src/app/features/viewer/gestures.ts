/** Pure rules for pointers on the photo (E15). No Angular, no DOM. */

/** Travel (px) up to which a press is still a click or a tap; a finger is less steady. */
export const SLOP = { mouse: 4, touch: 10 } as const;
/** A second click or tap within this time (ms) belongs to the first. */
export const DOUBLE_MS = 300;

/** Least travel of a swipe (px). */
export const SWIPE_MIN = 50;
/** A swipe that starts this close to the edge of the screen (px) is meant for the system. */
export const EDGE = 24;

/** On (`1`, to the left), back (`-1`) or no swipe: too short, too steep, from the edge. */
export function swipe(dx: number, dy: number, startX: number, screenWidth: number): 1 | -1 | null {
  if (startX < EDGE || startX > screenWidth - EDGE) return null;
  if (Math.abs(dx) < SWIPE_MIN || Math.abs(dx) < Math.abs(dy) * 1.5) return null;
  return dx < 0 ? 1 : -1;
}

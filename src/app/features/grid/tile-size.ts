import { SCHEMA } from '../../core/settings/settings.models';

/** Height of the line with the file name below the photo. */
export const NAME_HEIGHT = 24;
/** Space around the photo inside a tile. */
export const TILE_GAP = 6;

const {
  min: MIN,
  max: MAX,
  default: DEFAULT,
} = SCHEMA['grid.tileWidth'] as {
  min: number;
  max: number;
  default: number;
};
export const TILE_WIDTH = { min: MIN, max: MAX, default: DEFAULT } as const;

/** Height of the photo area per width (E9): room for both formats, or landscape 3:2. */
export function tileRatio(fit: 'contain' | 'cover'): number {
  return fit === 'contain' ? 0.8 : 2 / 3;
}

/** Wanted height of a justified row (A44): a landscape photo is then as wide as a tile. */
export function rowHeightFor(tileWidth: number): number {
  return Math.round(tileWidth * tileRatio('cover'));
}

/** One step of `Mod++` / `Mod+-`: about a tenth, on whole tens. */
export function nextTileWidth(width: number, direction: 1 | -1): number {
  const step = Math.max(10, Math.round(width / 100) * 10);
  return Math.min(MAX, Math.max(MIN, Math.round((width + direction * step) / 10) * 10));
}

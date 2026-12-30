import { nextTileWidth, TILE_WIDTH } from './tile-size';

describe('nextTileWidth', () => {
  it('goes in even steps and stays inside the limits', () => {
    expect(nextTileWidth(220, 1)).toBe(240);
    expect(nextTileWidth(220, -1)).toBe(200);
    expect(nextTileWidth(TILE_WIDTH.max, 1)).toBe(TILE_WIDTH.max);
    expect(nextTileWidth(TILE_WIDTH.min, -1)).toBe(TILE_WIDTH.min);
    let width: number = TILE_WIDTH.min;
    for (let i = 0; i < 50; i++) width = nextTileWidth(width, 1);
    expect(width).toBe(TILE_WIDTH.max);
  });
});

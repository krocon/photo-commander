import { filmstripLeft, filmstripWindow, PITCH } from './filmstrip-window';

describe('filmstrip window', () => {
  it('draws what fits and a few more, never the whole folder', () => {
    const [from, to] = filmstripWindow(125_000, 250_000, 1000);
    expect(to - from).toBeLessThan(25);
    expect((from + to - 1) / 2).toBe(125_000);
    // the outermost ones lie beyond the edges
    expect(filmstripLeft(from, 125_000, 1000, 80)).toBeLessThan(-80);
    expect(filmstripLeft(to - 1, 125_000, 1000, 80)).toBeGreaterThan(1000);
  });

  it('ends where the folder ends', () => {
    expect(filmstripWindow(0, 5, 1000)).toEqual([0, 5]);
    expect(filmstripWindow(249_999, 250_000, 1000)[1]).toBe(250_000);
    expect(filmstripWindow(0, 0, 1000)).toEqual([0, 0]);
  });

  it('the current photo is in the middle, also the first one', () => {
    expect(filmstripLeft(0, 0, 1000, 80)).toBe(460);
    expect(filmstripLeft(249_999, 249_999, 1000, 80)).toBe(460);
    expect(filmstripLeft(8, 7, 1000, 80)).toBe(460 + PITCH);
  });
});

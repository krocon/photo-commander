import { swipe } from './gestures';

describe('swipe', () => {
  const at = (dx: number, dy: number, startX = 400) => swipe(dx, dy, startX, 800);

  it('to the left goes on, to the right goes back', () => {
    expect([at(-80, 10), at(80, -10)]).toEqual([1, -1]);
  });

  it('too short, up and down or slanted is none', () => {
    expect([at(-49, 0), at(5, 300), at(-80, 60)]).toEqual([null, null, null]);
  });

  it('from the edge of the screen it belongs to the system', () => {
    expect([at(200, 0, 10), at(-200, 0, 790)]).toEqual([null, null]);
    expect(at(200, 0, 30)).toBe(-1);
  });
});

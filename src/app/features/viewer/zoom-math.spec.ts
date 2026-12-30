import {
  CENTRE,
  clampPan,
  fitZoom,
  place,
  Point,
  Rotation,
  shownSize,
  Size,
  turn,
  turned,
  turnPan,
  wheelFactor,
  zoomAround,
  zoomStep,
} from './zoom-math';

const STAGE: Size = { width: 1000, height: 800 };
const WIDE: Size = { width: 4000, height: 2000 };

describe('zoom maths of the large view', () => {
  it('fits the whole photo, in device pixels, and never above 100 %', () => {
    expect(fitZoom(WIDE, 0, STAGE, 1)).toBe(0.25);
    expect(fitZoom(WIDE, 0, STAGE, 2)).toBe(0.5);
    expect(fitZoom({ width: 2000, height: 4000 }, 0, STAGE, 1)).toBe(0.2);
    expect(fitZoom({ width: 320, height: 200 }, 0, STAGE, 1)).toBe(1);
    // the stage is not measured yet
    expect(fitZoom(WIDE, 0, { width: 0, height: 0 }, 1)).toBe(1);
  });

  it('100 % is one image pixel per device pixel, whatever the display (A32)', () => {
    expect(shownSize(WIDE, 0, 1, 1)).toEqual({ width: 4000, height: 2000 });
    expect(shownSize(WIDE, 0, 1, 2)).toEqual({ width: 2000, height: 1000 });
  });

  it('a photo on its side swaps width and height', () => {
    expect(turned(WIDE, 90)).toEqual({ width: 2000, height: 4000 });
    expect(turned(WIDE, 180)).toBe(WIDE);
    expect(fitZoom(WIDE, 270, STAGE, 1)).toBe(0.2);
    expect([turn(0, -1), turn(270, 1), turn(90, 1)]).toEqual([270, 0, 180]);
  });

  it('steps through round numbers, from fit to 400 %', () => {
    expect(zoomStep(0.29, 0.29, 1)).toBe(0.33);
    expect(zoomStep(0.33, 0.29, -1)).toBe(0.29);
    expect(zoomStep(0.75, 0.29, 1)).toBe(1);
    // almost there counts as there
    expect(zoomStep(0.995, 0.29, 1)).toBe(1.5);
    expect(zoomStep(4, 0.29, 1)).toBe(4);
    expect(zoomStep(1, 1, -1)).toBe(1);
  });

  it('the wheel zooms evenly, a pinch in small steps, neither jumps', () => {
    expect(wheelFactor(-100, 0, false) * wheelFactor(100, 0, false)).toBeCloseTo(1);
    expect(wheelFactor(-100, 0, false)).toBeCloseTo(1.22, 2);
    expect(wheelFactor(-3, 0, true)).toBeCloseTo(1.03, 2);
    expect(wheelFactor(-3, 1, false)).toBeCloseTo(wheelFactor(-48, 0, false));
    expect(wheelFactor(-10_000, 0, false)).toBeLessThan(1.5);
    expect(wheelFactor(-10_000, 0, true)).toBeLessThan(1.7);
  });

  it('zooming around a point leaves what is there where it is', () => {
    const at: Point = { x: 120, y: -80 };
    const pan: Point = { x: 30, y: 10 };
    // where in the photo the point is, in CSS pixels at zoom 1
    const inPhoto = (p: Point, zoom: number) => [(at.x - p.x) / zoom, (at.y - p.y) / zoom];
    const after = zoomAround(pan, at, 2.5);
    expect(inPhoto(after, 2.5)).toEqual(inPhoto(pan, 1));
    expect(zoomAround(CENTRE, CENTRE, 3)).toEqual(CENTRE);
  });

  it('the photo cannot be moved away', () => {
    const shown = { width: 1400, height: 600 };
    // 200 px stick out on both sides, nothing above and below
    expect(clampPan({ x: 999, y: 999 }, shown, STAGE)).toEqual({ x: 200, y: 0 });
    expect(clampPan({ x: -999, y: -5 }, shown, STAGE)).toEqual({ x: -200, y: 0 });
    expect(clampPan({ x: 50, y: 0 }, shown, STAGE)).toEqual({ x: 50, y: 0 });
  });

  it('turning keeps what is in the middle there', () => {
    expect(turnPan({ x: 10, y: 4 }, 1)).toEqual({ x: -4, y: 10 });
    expect(turnPan(turnPan({ x: 10, y: 4 }, 1), -1)).toEqual({ x: 10, y: 4 });
  });

  describe('place', () => {
    const at = (zoom: number, dpr = 1, rotation: Rotation = 0, size = WIDE, pan = CENTRE) =>
      place(size, rotation, zoom, fitZoom(size, rotation, STAGE, dpr), pan, STAGE, dpr);
    const numbers = (transform: string) => (transform.match(/-?[\d.]+/g) ?? []).map(Number);

    it('at fit the box is the photo: nothing is scaled', () => {
      expect(at(0.25)).toEqual({
        width: 1000,
        height: 500,
        transform: 'translate(0px, 150px) rotate(0deg) scale(1, 1)',
      });
    });

    it('at 100 % every image pixel gets exactly one device pixel', () => {
      const odd = { width: 3839, height: 2533 };
      for (const dpr of [1, 1.5, 2]) {
        const p = at(1, dpr, 0, odd, { x: 33.3, y: -7.7 });
        const [x, y, , sx, sy] = numbers(p.transform);
        expect(p.width * sx * dpr).toBeCloseTo(3839, 6);
        expect(p.height * sy * dpr).toBeCloseTo(2533, 6);
        // the top left corner lies on a device pixel
        for (const edge of [x + (p.width * (1 - sx)) / 2, y + (p.height * (1 - sy)) / 2]) {
          expect(Math.abs(edge * dpr - Math.round(edge * dpr))).toBeLessThan(1e-6);
        }
      }
    });

    it('turned it stays in the middle', () => {
      const p = at(0.2, 1, 90);
      expect([p.width, p.height]).toEqual([800, 400]);
      expect(p.transform).toBe('translate(100px, 200px) rotate(90deg) scale(1, 1)');
    });
  });
});

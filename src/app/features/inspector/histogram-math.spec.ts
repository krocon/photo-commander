import { countPixels, curves } from './histogram-math';

const pixels = (...rgba: number[][]) => new Uint8ClampedArray(rgba.flat());

describe('histogram', () => {
  it('counts every channel for itself and leaves out what is transparent', () => {
    const bins = countPixels(
      pixels([0, 128, 255, 255], [0, 127, 255, 255], [10, 10, 10, 0], [10, 128, 10, 1]),
    );
    expect([bins.red[0], bins.red[10]]).toEqual([2, 1]);
    expect([bins.green[127], bins.green[128]]).toEqual([1, 2]);
    expect([bins.blue[255], bins.blue[10]]).toEqual([2, 1]);
    const sum = (b: Uint32Array) => b.reduce((a, n) => a + n, 0);
    expect([sum(bins.red), sum(bins.green), sum(bins.blue)]).toEqual([3, 3, 3]);
  });

  it('gives heights from 0 to 1 on one scale', () => {
    const { red, green, blue } = curves(
      countPixels(
        pixels(...Array(100).fill([100, 100, 200, 255]), ...Array(300).fill([100, 60, 200, 255])),
      ),
    );
    expect(red).toHaveLength(256);
    expect(red[100]).toBe(1);
    expect(blue[200]).toBe(1);
    expect(green[100]).toBeCloseTo(Math.sqrt(100 / 400));
    expect(green[60]).toBeCloseTo(Math.sqrt(300 / 400));
    expect(red[50]).toBe(0);
  });

  it('a clipped sky does not press the rest flat', () => {
    const { red } = curves(
      countPixels(
        pixels(...Array(9000).fill([255, 255, 255, 255]), ...Array(10).fill([90, 90, 90, 255])),
      ),
    );
    expect([red[90], red[255]]).toEqual([1, 1]);
  });

  it('copes with a picture of one colour, and with none', () => {
    expect(curves(countPixels(pixels([255, 255, 255, 255]))).red[255]).toBe(1);
    expect(Math.max(...curves(countPixels(pixels())).red)).toBe(0);
  });
});

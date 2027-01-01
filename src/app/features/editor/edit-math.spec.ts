// @ts-expect-error – node module in a spec (vitest runs in node)
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { EditOp } from '../../core/sidecar/sidecar.models';
import {
  applyOps,
  buildCurveLut,
  RenderQuality,
  sampleCurveLut,
  workingFromRgbTriplets,
  workingToRgbTriplets,
} from './edit-math';

interface GoldenVectorFile {
  version: number;
  input: {
    width: number;
    height: number;
    pixels: [number, number, number][];
  };
  cases: {
    name: string;
    quality: RenderQuality;
    ops: EditOp[];
    expected: {
      width: number;
      height: number;
      pixels: [number, number, number][];
    };
  }[];
}

const GOLDEN: GoldenVectorFile = JSON.parse(readFileSync('tests/edit-vectors.json', 'utf8'));

describe('edit-math golden vector parity with Rust (A54)', () => {
  const base = workingFromRgbTriplets(GOLDEN.input.width, GOLDEN.input.height, GOLDEN.input.pixels);

  it('loads all golden reference cases', () => {
    expect(GOLDEN.version).toBe(1);
    expect(GOLDEN.cases.length).toBeGreaterThanOrEqual(48);
  });

  for (const vec of GOLDEN.cases) {
    it(`matches Rust golden vector "${vec.name}" within <= 1/255`, () => {
      const result = applyOps(base, vec.ops, vec.quality);
      expect(result.width).toBe(vec.expected.width);
      expect(result.height).toBe(vec.expected.height);
      const actual = workingToRgbTriplets(result);
      expect(actual.length).toBe(vec.expected.pixels.length);

      let maxDiff = 0;
      for (let i = 0; i < actual.length; i++) {
        for (let c = 0; c < 3; c++) {
          const diff = Math.abs(actual[i][c] - vec.expected.pixels[i][c]);
          if (diff > maxDiff) maxDiff = diff;
        }
      }
      expect(maxDiff).toBeLessThanOrEqual(1);
    });
  }

  it('Fritsch-Carlson curve LUT stays monotone without overshoot', () => {
    const steep: [number, number][] = [
      [0, 0],
      [0.2, 0.01],
      [0.4, 0.02],
      [0.5, 0.95],
      [0.7, 0.98],
      [1, 1],
    ];
    const lut = buildCurveLut(steep);
    for (let i = 1; i < lut.length; i++) {
      expect(lut[i]).toBeGreaterThanOrEqual(lut[i - 1] - 1e-6);
      expect(lut[i]).toBeGreaterThanOrEqual(0);
      expect(lut[i]).toBeLessThanOrEqual(1);
    }
    for (const [x, y] of steep) {
      expect(Math.abs(sampleCurveLut(lut, x) - y)).toBeLessThan(2e-3);
    }
  });
});

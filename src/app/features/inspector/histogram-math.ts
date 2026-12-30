/** How often every brightness is there, per colour channel. */
export interface Bins {
  readonly red: Uint32Array;
  readonly green: Uint32Array;
  readonly blue: Uint32Array;
}

/** Counts RGBA pixels; the ones that show nothing do not count. */
export function countPixels(rgba: Uint8ClampedArray): Bins {
  const red = new Uint32Array(256);
  const green = new Uint32Array(256);
  const blue = new Uint32Array(256);
  for (let i = 0; i + 3 < rgba.length; i += 4) {
    if (rgba[i + 3] === 0) continue;
    red[rgba[i]]++;
    green[rgba[i + 1]]++;
    blue[rgba[i + 2]]++;
  }
  return { red, green, blue };
}

/** Weights of a bin and its neighbours: takes the comb out of a small, compressed picture. */
const KERNEL = [1, 4, 6, 4, 1];

function smooth(bins: Uint32Array): number[] {
  return Array.from(bins, (_, i) => {
    let sum = 0;
    let weight = 0;
    KERNEL.forEach((k, j) => {
      const at = i + j - 2;
      if (at < 0 || at > 255) return;
      sum += k * bins[at];
      weight += k;
    });
    return sum / weight;
  });
}

/**
 * Heights from 0 to 1, one scale for all channels. The square root keeps small amounts visible
 * beside a large area of one brightness; pure black and white do not set the scale – a clipped
 * sky would press everything else flat.
 */
export function curves(bins: Bins): Record<keyof Bins, number[]> {
  const red = smooth(bins.red);
  const green = smooth(bins.green);
  const blue = smooth(bins.blue);
  const inner = [red, green, blue].flatMap((c) => c.slice(3, -3));
  const top = Math.max(...inner) || Math.max(...red, ...green, ...blue) || 1;
  const scale = (c: number[]) => c.map((n) => Math.min(1, Math.sqrt(n / top)));
  return { red: scale(red), green: scale(green), blue: scale(blue) };
}

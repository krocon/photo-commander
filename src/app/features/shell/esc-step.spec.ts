import { EscState, escStep } from './esc-step';

const NOTHING: EscState = {
  host: 'desktop',
  viewer: false,
  zoomed: false,
  fullscreen: false,
  overlay: false,
  focusMode: false,
  filtered: false,
};

/** Presses Esc until nothing is left. */
function steps(state: Partial<EscState>): string[] {
  const s = { ...NOTHING, ...state };
  const out: string[] = [];
  for (let step = escStep(s); step; step = escStep(s)) {
    out.push(step);
    const done = { fit: 'zoomed', filter: 'filtered' } as Record<string, keyof EscState>;
    Object.assign(s, { [done[step] ?? step]: false });
  }
  return out;
}

describe('escStep', () => {
  it('goes back one step per press: zoom, full screen, large view, filter', () => {
    const all = { viewer: true, zoomed: true, fullscreen: true, filtered: true };
    expect(steps(all)).toEqual(['fit', 'fullscreen', 'viewer', 'filter']);
    // a browser leaves its full screen first (E8)
    expect(steps({ ...all, host: 'web' })).toEqual(['fullscreen', 'fit', 'viewer', 'filter']);
  });

  it('closes a panel that lies over everything first and shows hidden panels again', () => {
    expect(steps({ overlay: true, viewer: true })).toEqual(['overlay', 'viewer']);
    expect(steps({ focusMode: true, filtered: true })).toEqual(['focusMode', 'filter']);
    expect(steps({})).toEqual([]);
  });
});

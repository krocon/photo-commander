import { EscState, escStep } from './esc-step';

const NOTHING: EscState = {
  host: 'desktop',
  viewer: false,
  crop: false,
  zoomed: false,
  fullscreen: false,
  overlay: false,
  focusMode: false,
  hasSelection: false,
  filtered: false,
};

/** Presses Esc until nothing is left. */
function steps(state: Partial<EscState>): string[] {
  const s = { ...NOTHING, ...state };
  const out: string[] = [];
  for (let step = escStep(s); step; step = escStep(s)) {
    out.push(step);
    const done = {
      fit: 'zoomed',
      clearSelection: 'hasSelection',
      filter: 'filtered',
    } as Record<string, keyof EscState>;
    Object.assign(s, { [done[step] ?? step]: false });
  }
  return out;
}

describe('escStep', () => {
  it('goes back one step per press: lineHeal, spotHeal, maskTool, crop, zoom, full screen, large view, selection, filter', () => {
    const all = {
      viewer: true,
      lineHeal: true,
      spotHeal: true,
      maskTool: true,
      crop: true,
      zoomed: true,
      fullscreen: true,
      hasSelection: true,
      filtered: true,
    };
    expect(steps(all)).toEqual([
      'lineHeal',
      'spotHeal',
      'maskTool',
      'crop',
      'fit',
      'fullscreen',
      'viewer',
      'clearSelection',
      'filter',
    ]);
    // a browser leaves its full screen first (E8), except retouch/crop tools cancel first inside the page
    expect(steps({ ...all, host: 'web' })).toEqual([
      'lineHeal',
      'spotHeal',
      'maskTool',
      'crop',
      'fullscreen',
      'fit',
      'viewer',
      'clearSelection',
      'filter',
    ]);
  });

  it('closes a panel that lies over everything first and shows hidden panels again', () => {
    expect(steps({ overlay: true, viewer: true })).toEqual(['overlay', 'viewer']);
    expect(steps({ compare: true, viewer: true, zoomed: true })).toEqual([
      'compare',
      'fit',
      'viewer',
    ]);
    expect(steps({ compare: true, viewer: false, hasSelection: true })).toEqual([
      'compare',
      'clearSelection',
    ]);
    expect(steps({ focusMode: true, hasSelection: true, filtered: true })).toEqual([
      'focusMode',
      'clearSelection',
      'filter',
    ]);
    expect(steps({})).toEqual([]);
  });
});

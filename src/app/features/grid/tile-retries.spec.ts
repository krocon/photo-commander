import { RETRIES, RETRY_MS, TileRetries } from './tile-retries';

describe('TileRetries', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('asks again with a new address after a growing pause, then gives up', () => {
    const r = new TileRetries();
    const again = vi.fn();
    for (let n = 1; n <= RETRIES; n++) {
      expect(r.failed('thumb/a?v=1', again)).toBe(true);
      vi.advanceTimersByTime(RETRY_MS * n - 1);
      expect(again).toHaveBeenCalledTimes(n - 1);
      vi.advanceTimersByTime(1);
      expect(again).toHaveBeenCalledTimes(n);
      expect(r.src('thumb/a?v=1')).toBe(`thumb/a?v=1&retry=${n}`);
    }
    expect(r.failed('thumb/a?v=1', again)).toBe(false);
    expect(r.src('thumb/a?v=1')).toBeNull();
    // the photo was changed: another address
    expect(r.src('thumb/a?v=2')).toBe('thumb/a?v=2');
    r.clear();
    expect(r.src('thumb/a?v=1')).toBe('thumb/a?v=1');
  });
});

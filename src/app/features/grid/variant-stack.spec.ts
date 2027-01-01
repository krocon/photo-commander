import { photo, variantPhoto } from '../../../testing/fixtures';
import { stackVariants } from './variant-stack';

describe('stackVariants (E25)', () => {
  const a = photo('a.jpg');
  const a01 = variantPhoto(a, '01', { variantLabel: 'B&W' });
  const a02 = variantPhoto(a, '02', { variantLabel: 'Warm' });
  const b = photo('b.jpg');
  const c = photo('c.jpg');
  const c01 = variantPhoto(c, '01');

  it('returns the exact same array when no photo has variants', () => {
    const list = [a, b, c];
    const result = stackVariants(list, new Set());
    expect(result.photos).toBe(list);
    expect(result.stacks.size).toBe(0);
    expect(result.bySource.size).toBe(0);
  });

  it('collapses base + variants into a single lead tile with stack metadata', () => {
    const result = stackVariants([a, a01, a02, b, c, c01], new Set());
    expect(result.photos.map((p) => p.id)).toEqual([a.id, b.id, c.id]);
    expect(result.stacks.get(a.id)).toEqual({ total: 3, extra: 2, expanded: false });
    expect(result.stacks.get(b.id)).toBeUndefined();
    expect(result.stacks.get(c.id)).toEqual({ total: 2, extra: 1, expanded: false });
    expect(result.bySource.get(a.sourceId)).toEqual({ total: 3, extra: 2, expanded: false });
  });

  it('expands only the stacks listed in expandedSources while keeping lead badge to collapse', () => {
    const result = stackVariants([a, a01, a02, b, c, c01], new Set([a.sourceId]));
    expect(result.photos.map((p) => p.id)).toEqual([a.id, a01.id, a02.id, b.id, c.id]);
    expect(result.stacks.get(a.id)).toEqual({ total: 3, extra: 2, expanded: true });
    expect(result.stacks.get(a01.id)).toBeUndefined();
    expect(result.stacks.get(c.id)).toEqual({ total: 2, extra: 1, expanded: false });
    expect(result.bySource.get(a.sourceId)).toEqual({ total: 3, extra: 2, expanded: true });
  });

  it('shows a lone filtered variant as a normal tile with no stack badge', () => {
    const result = stackVariants([a01, b], new Set());
    expect(result.photos.map((p) => p.id)).toEqual([a01.id, b.id]);
    expect(result.stacks.size).toBe(0);
  });

  it('stacks multiple filtered variants when their original is filtered out', () => {
    const result = stackVariants([a01, a02, b], new Set());
    expect(result.photos.map((p) => p.id)).toEqual([a01.id, b.id]);
    expect(result.stacks.get(a01.id)).toEqual({ total: 2, extra: 1, expanded: false });

    const expanded = stackVariants([a01, a02, b], new Set([a.sourceId]));
    expect(expanded.photos.map((p) => p.id)).toEqual([a01.id, a02.id, b.id]);
    expect(expanded.stacks.get(a01.id)).toEqual({ total: 2, extra: 1, expanded: true });
  });

  it('prefers the base original as lead even if a variant appears earlier', () => {
    const result = stackVariants([a01, a, a02], new Set());
    expect(result.photos.map((p) => p.id)).toEqual([a.id]);
    expect(result.stacks.get(a.id)).toEqual({ total: 3, extra: 2, expanded: false });
  });
});

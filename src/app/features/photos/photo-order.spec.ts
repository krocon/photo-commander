import { photo } from '../../../testing/fixtures';
import { byName, comparator, mergeSorted, naturalKey } from './photo-order';

const none = () => undefined;
const names = (list: readonly { rel: string }[]) => list.map((p) => p.rel);

describe('the order of the photos', () => {
  it('is natural: numbers by value, without case and accents', () => {
    const shuffled = ['img_10', 'IMG_2', 'Übung', 'uboot', 'img_1', 'a/z', 'a b'];
    expect(shuffled.sort((a, b) => (naturalKey(a) < naturalKey(b) ? -1 : 1))).toEqual([
      'a/z',
      'a b',
      'img_1',
      'IMG_2',
      'img_10',
      'uboot',
      'Übung',
    ]);
    // longer than any number type
    expect(naturalKey('9'.repeat(39)) < naturalKey('1' + '0'.repeat(39))).toBe(true);
  });

  it('is total: equal keys never swap places', () => {
    const list = [photo('a.jpg'), photo('A.jpg'), photo('á.jpg'), photo('a.JPG')];
    const once = names([...list].sort(byName));
    expect(names([...list].reverse().sort(byName))).toEqual(once);
  });

  it('keeps folders together when the names come from subfolders', () => {
    const list = ['b/1.jpg', 'a 2/1.jpg', 'a/2.jpg', 'a/1.jpg', '1.jpg'].map((rel) =>
      photo(rel.split('/').pop()!, { rel, id: rel }),
    );
    expect(names(list.sort(byName))).toEqual([
      '1.jpg',
      'a/1.jpg',
      'a/2.jpg',
      'a 2/1.jpg',
      'b/1.jpg',
    ]);
  });

  it('takes the date modified where no date taken is known (E3), names decide ties', () => {
    const a = photo('a.jpg', { modifiedMs: 300 });
    const b = photo('b.jpg', { modifiedMs: 100 });
    const c = photo('c.jpg', { modifiedMs: 300 });
    const d = photo('d.jpg', { modifiedMs: null });
    const meta = (id: string) =>
      id === b.id ? { id, takenMs: 400, width: 1, height: 1 } : undefined;
    expect(names([c, b, a, d].sort(comparator('taken', false, meta)))).toEqual([
      'd.jpg',
      'a.jpg',
      'c.jpg',
      'b.jpg',
    ]);
    expect(names([c, b, a, d].sort(comparator('modified', true, none)))).toEqual([
      'a.jpg',
      'c.jpg',
      'b.jpg',
      'd.jpg',
    ]);
  });

  it('sorts by rating in both directions with name tie-break', () => {
    const [a, b, c, d] = ['a.jpg', 'b.jpg', 'c.jpg', 'd.jpg'].map((n) => photo(n));
    const ratings: Record<string, number> = { [a.id]: 3, [b.id]: 5, [c.id]: 3 };
    const ratingOf = (id: string) => ratings[id] ?? 0;
    expect(names([c, b, a, d].sort(comparator('rating', false, none, ratingOf)))).toEqual([
      'd.jpg',
      'a.jpg',
      'c.jpg',
      'b.jpg',
    ]);
    expect(names([c, b, a, d].sort(comparator('rating', true, none, ratingOf)))).toEqual([
      'b.jpg',
      'a.jpg',
      'c.jpg',
      'd.jpg',
    ]);
  });

  it('merges what a scan finds later like a new sort would', () => {
    const all = Array.from({ length: 200 }, (_, i) =>
      photo(`p${(i * 7919) % 200}.jpg`, { size: (i * 31) % 17 }),
    );
    for (const compare of [byName, comparator('size', true, none)]) {
      const sorted = all.slice(0, 120).sort(compare);
      const merged = mergeSorted(sorted, all.slice(120), compare);
      expect(names(merged)).toEqual(names([...all].sort(compare)));
    }
    expect(mergeSorted([], [], byName)).toEqual([]);
  });
});

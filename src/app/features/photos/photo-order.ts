import { PhotoEntry, PhotoMeta } from '../../core/photos/photos.models';
import { SettingsValues } from '../../core/settings/settings.models';

export type SortKey = SettingsValues['library.sort'];
export type Compare = (a: PhotoEntry, b: PhotoEntry) => number;

const COMBINING = /[\u0300-\u036f]/g;
const ASCII = /^[\x20-\x7e]*$/;

/**
 * A key whose plain string order is the natural order (`img_2` before `img_10`), without case and
 * accents. `Intl.Collator` needs seconds for 250 000 names (A12), this a fraction of it: every
 * number gets its length in front, a folder sorts before a longer name that starts the same.
 */
export function naturalKey(text: string): string {
  const plain = ASCII.test(text) ? text : text.normalize('NFKD').replace(COMBINING, '');
  return plain
    .toLowerCase()
    .replaceAll('/', '\u0001')
    .replace(/\d+/g, (digits) => {
      const value = digits.replace(/^0+(?=\d)/, '');
      return String.fromCharCode(48 + Math.min(value.length, 40)) + value;
    });
}

const keys = new WeakMap<PhotoEntry, string>();

function keyOf(photo: PhotoEntry): string {
  let key = keys.get(photo);
  if (key === undefined) keys.set(photo, (key = naturalKey(photo.rel)));
  return key;
}

/** By folder and name; the same for every pair of photos, so the order never jumps. */
export function byName(a: PhotoEntry, b: PhotoEntry): number {
  const x = keyOf(a);
  const y = keyOf(b);
  if (x !== y) return x < y ? -1 : 1;
  if (a.rel !== b.rel) return a.rel < b.rel ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * The order of the grid. Without a date taken (not read yet, or none in the file) the date
 * modified counts (E3); equal values are ordered by name in both directions.
 */
export function comparator(
  sort: SortKey,
  desc: boolean,
  meta: (id: string) => PhotoMeta | undefined,
  rating: (id: string) => number = () => 0,
): Compare {
  const sign = desc ? -1 : 1;
  if (sort === 'name') return desc ? (a, b) => byName(b, a) : byName;
  const value: (p: PhotoEntry) => number =
    sort === 'size'
      ? (p) => p.size
      : sort === 'modified'
        ? (p) => p.modifiedMs ?? 0
        : sort === 'rating'
          ? (p) => rating(p.id)
          : (p) => meta(p.id)?.takenMs ?? p.modifiedMs ?? 0;
  return (a, b) => sign * (value(a) - value(b)) || byName(a, b);
}

/**
 * `sorted` plus `added`, in order: a small part of a long scan costs a few comparisons per photo
 * instead of a new sort. Returns a new array.
 */
export function mergeSorted(
  sorted: readonly PhotoEntry[],
  added: readonly PhotoEntry[],
  compare: Compare,
): PhotoEntry[] {
  const part = [...added].sort(compare);
  const out: PhotoEntry[] = [];
  let from = 0;
  for (const photo of part) {
    let low = from;
    let high = sorted.length;
    while (low < high) {
      const mid = (low + high) >>> 1;
      if (compare(sorted[mid], photo) <= 0) low = mid + 1;
      else high = mid;
    }
    for (; from < low; from++) out.push(sorted[from]);
    out.push(photo);
  }
  for (; from < sorted.length; from++) out.push(sorted[from]);
  return out;
}

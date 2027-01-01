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

/** Numeric rank of a variant (`null` = base original = `-1`, `"01"` = `1`, `"100"` = `100`). */
export function variantRank(variant: string | null): number {
  if (variant === null) return -1;
  const n = Number(variant);
  return Number.isFinite(n) ? n : Number.MAX_SAFE_INTEGER;
}

/** Order within one `sourceId` group: base original first, then variants ascending (`01`, `02`, …, `100`). */
export function compareVariant(a: PhotoEntry, b: PhotoEntry): number {
  const diff = variantRank(a.variant) - variantRank(b.variant);
  if (diff !== 0) return diff;
  if (a.variant !== b.variant) return (a.variant ?? '') < (b.variant ?? '') ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** By folder and name; variants always stay directly behind their base original (E25). */
export function byName(a: PhotoEntry, b: PhotoEntry): number {
  if (a.sourceId === b.sourceId) return compareVariant(a, b);
  const x = keyOf(a);
  const y = keyOf(b);
  if (x !== y) return x < y ? -1 : 1;
  if (a.rel !== b.rel) return a.rel < b.rel ? -1 : 1;
  if (a.sourceId !== b.sourceId) return a.sourceId < b.sourceId ? -1 : 1;
  return compareVariant(a, b);
}

/**
 * Picks the representative item per `sourceId` (the base photo if present, else the lowest-numbered
 * visible variant) so a filtered-out original lets a matching variant sort by its own key.
 */
export function buildRepresentatives(photos: readonly PhotoEntry[]): Map<string, PhotoEntry> {
  const reps = new Map<string, PhotoEntry>();
  for (const p of photos) {
    const cur = reps.get(p.sourceId);
    if (!cur || compareVariant(p, cur) < 0) reps.set(p.sourceId, p);
  }
  return reps;
}

/**
 * The order of the grid. Without a date taken (not read yet, or none in the file) the date
 * modified counts (E3); equal values are ordered by name in both directions.
 * Variants stay grouped directly after their base original in ascending numeric variant order (E25).
 */
export function comparator(
  sort: SortKey,
  desc: boolean,
  meta: (id: string) => PhotoMeta | undefined,
  rating: (id: string) => number = () => 0,
  representative?: (sourceId: string) => PhotoEntry | undefined,
): Compare {
  const sign = desc ? -1 : 1;
  if (sort === 'name') {
    return (a, b) => (a.sourceId === b.sourceId ? compareVariant(a, b) : sign * byName(a, b));
  }
  const repOf = (p: PhotoEntry) => representative?.(p.sourceId) ?? p;
  const value: (p: PhotoEntry) => number =
    sort === 'size'
      ? (p) => p.size
      : sort === 'modified'
        ? (p) => p.modifiedMs ?? 0
        : sort === 'rating'
          ? (p) => rating(representative ? repOf(p).id : p.sourceId)
          : (p) => meta(p.sourceId)?.takenMs ?? meta(p.id)?.takenMs ?? p.modifiedMs ?? 0;
  return (a, b) => {
    if (a.sourceId === b.sourceId) return compareVariant(a, b);
    const ra = repOf(a);
    const rb = repOf(b);
    return sign * (value(ra) - value(rb)) || byName(ra, rb);
  };
}

/** Sorts a photo list keeping variants grouped after their representative (base or first visible variant). */
export function sortPhotos(
  photos: readonly PhotoEntry[],
  sort: SortKey,
  desc: boolean,
  meta: (id: string) => PhotoMeta | undefined,
  rating: (id: string) => number = () => 0,
): PhotoEntry[] {
  let hasVariant = false;
  for (const p of photos) {
    if (p.variant !== null) {
      hasVariant = true;
      break;
    }
  }
  const reps = hasVariant ? buildRepresentatives(photos) : undefined;
  const cmp = comparator(sort, desc, meta, rating, reps ? (sid) => reps.get(sid) : undefined);
  return [...photos].sort(cmp);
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

import { PhotoEntry } from '../../core/photos/photos.models';
import { ColorLabel, EMPTY_TAGS, PhotoTags, Rating } from '../../core/sidecar/sidecar.models';

export type FormatFilter = 'all' | 'jpeg' | 'raw' | 'other';
export const FORMAT_FILTERS: readonly FormatFilter[] = ['all', 'jpeg', 'raw', 'other'];

export type RejectedFilter = 'all' | 'hide' | 'only';
export const REJECTED_FILTERS: readonly RejectedFilter[] = ['all', 'hide', 'only'];

/** `null` = any rating, `0` = unrated only, `1..5` = at least N stars. */
export type RatingFilter = null | Rating;

export interface TagFilter {
  readonly minRating: RatingFilter;
  readonly colors: ReadonlySet<ColorLabel>;
  readonly rejected: RejectedFilter;
}

export const EMPTY_TAG_FILTER: TagFilter = {
  minRating: null,
  colors: new Set<ColorLabel>(),
  rejected: 'all',
};

export function isTagFilterActive(filter: TagFilter): boolean {
  return filter.minRating !== null || filter.colors.size > 0 || filter.rejected !== 'all';
}

export function matchesTagFilter(tags: PhotoTags, filter: TagFilter): boolean {
  if (filter.minRating !== null) {
    if (filter.minRating === 0) {
      if (tags.rating !== 0) return false;
    } else if (tags.rating < filter.minRating) {
      return false;
    }
  }
  if (filter.colors.size > 0) {
    if (!tags.color || !filter.colors.has(tags.color)) return false;
  }
  if (filter.rejected === 'hide' && tags.rejected) return false;
  if (filter.rejected === 'only' && !tags.rejected) return false;
  return true;
}

/** One spelling for upper and lower case and for both forms of umlauts (macOS writes NFD). */
export function searchable(text: string): string {
  return text.normalize('NFC').toLowerCase();
}

const texts = new WeakMap<PhotoEntry, string>();

/** The words of a search; all of them must be there. */
export function searchWords(query: string): string[] {
  return searchable(query).split(/\s+/).filter(Boolean);
}

export function hasWords(text: string, words: readonly string[]): boolean {
  return words.every((w) => text.includes(w));
}

export function hasFormat(photo: PhotoEntry, format: FormatFilter): boolean {
  if (format === 'all') return true;
  if (format === 'other') return photo.format !== 'jpeg' && photo.format !== 'raw';
  return photo.format === format;
}

/** The photos matching words, format and tags; the same array when nothing is filtered. */
export function filterPhotos(
  photos: readonly PhotoEntry[],
  words: readonly string[],
  format: FormatFilter,
  tagFilter?: TagFilter,
  tagsOf?: (id: string) => PhotoTags,
): readonly PhotoEntry[] {
  const hasTags = tagFilter !== undefined && isTagFilterActive(tagFilter);
  if (words.length === 0 && format === 'all' && !hasTags) return photos;
  return photos.filter((p) => {
    if (!hasFormat(p, format)) return false;
    if (hasTags && !matchesTagFilter(tagsOf ? tagsOf(p.id) : EMPTY_TAGS, tagFilter)) return false;
    if (words.length === 0) return true;
    let text = texts.get(p);
    if (text === undefined) texts.set(p, (text = searchable(p.rel)));
    return hasWords(text, words);
  });
}

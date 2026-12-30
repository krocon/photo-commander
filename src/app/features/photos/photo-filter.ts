import { PhotoEntry } from '../../core/photos/photos.models';

export type FormatFilter = 'all' | 'jpeg' | 'raw' | 'other';
export const FORMAT_FILTERS: readonly FormatFilter[] = ['all', 'jpeg', 'raw', 'other'];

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

/** The photos whose name or folder has all words; the same array when nothing is filtered. */
export function filterPhotos(
  photos: readonly PhotoEntry[],
  words: readonly string[],
  format: FormatFilter,
): readonly PhotoEntry[] {
  if (words.length === 0 && format === 'all') return photos;
  return photos.filter((p) => {
    if (!hasFormat(p, format)) return false;
    let text = texts.get(p);
    if (text === undefined) texts.set(p, (text = searchable(p.rel)));
    return hasWords(text, words);
  });
}

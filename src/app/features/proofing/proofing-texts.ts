import { num } from '../../core/i18n/format';
import { translatable } from '../../core/i18n/i18n';
import { PROOFING_TEXTS_DE } from './proofing-texts.de';

const EN = {
  title: 'Client Proofing',
  galleryLabel: 'Gallery',
  loading: 'Loading gallery…',
  emptyGalleries: 'No proofing galleries available.',
  emptyPhotos: 'No photos match this filter.',
  favoritesCounter: (count: number) =>
    count === 1 ? '1 favorite selected' : `${num(count)} favorites selected`,
  filterAll: 'All photos',
  filterFavorites: 'Favorites only',
  toggleTheme: 'Switch light / dark theme',
  toggleLanguage: 'Switch language',
  favoriteAdd: 'Mark as favorite',
  favoriteRemove: 'Remove favorite',
  openPreview: (name: string) => `Open preview of ${name}`,
  closePreview: 'Close preview',
  prevPhoto: 'Previous photo',
  nextPhoto: 'Next photo',
  ratingLabel: 'Rating',
  ratingStar: (n: number) => (n === 1 ? '1 star' : `${num(n)} stars`),
  ratingClear: 'Clear rating',
  commentLabel: 'Comment for the photographer',
  commentPlaceholder: 'Optional note (e.g. crop, retouch, print size)…',
  commentCounter: (used: number, max: number) => `${num(used)} / ${num(max)}`,
  saveNote: 'Save note',
  saving: 'Saving…',
  saved: 'Saved',
  loadError: 'Could not load the proofing gallery.',
  saveError: 'Could not save your selection. Please try again.',
  watermarkedBadge: 'Preview only',
  hasCommentLabel: 'Has comment',
} as const;

export type ProofingTextsEn = typeof EN;
export const PROOFING_TEXTS = translatable('proofing', EN, { de: PROOFING_TEXTS_DE });

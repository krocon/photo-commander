import { translatable } from '../i18n/i18n';
import type { ColorLabel, Rating } from './sidecar.models';
import { SIDECAR_TEXTS_DE } from './sidecar-texts.de';

const EN = {
  tagging: 'Rating and labels',
  rating: 'Rating',
  colorLabel: 'Colour label',
  rejected: 'Rejected',
  unrated: 'Unrated',
  noColor: 'No colour',
  clearRating: 'Clear rating',
  colors: {
    red: 'Red',
    yellow: 'Yellow',
    green: 'Green',
    blue: 'Blue',
  } satisfies Record<ColorLabel, string>,
  stars: (n: Rating) => (n === 0 ? 'Unrated' : n === 1 ? '1 star' : `${n} stars`),
  rateStar: (n: number) => (n === 1 ? 'Rate 1 star' : `Rate ${n} stars`),
  toggleColor: (color: string) => `Colour: ${color}`,
  toggleRejected: 'Mark as rejected',
  ratingFilterAll: 'All ratings',
  ratingFilterUnrated: 'Unrated',
  ratingFilterMin: (n: number) => (n === 5 ? '5 ★' : `≥ ${n} ★`),
  ratingFilterLabel: (value: string) => `Rating: ${value}`,
  ratingShortMin: (n: number) => (n === 5 ? '5★' : `≥${n}★`),
  ratingShortUnrated: '0★',
  colorFilterGroup: 'Filter by colour',
  colorFilter: (color: string) => `Filter: ${color}`,
  rejectedFilterLabel: (value: string) => `Rejected: ${value}`,
  rejectedFilters: {
    all: 'All',
    hide: 'Hide rejected',
    only: 'Only rejected',
  },
  rejectedShort: {
    hide: 'No ✕',
    only: '✕',
  },
} as const;

export type SidecarTextsEn = typeof EN;
export const SIDECAR_TEXTS = translatable('sidecar', EN, { de: SIDECAR_TEXTS_DE });
